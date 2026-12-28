import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth.types';
import { isAdministrator } from '../common/roles';
import { serviceTypeFromPlan } from '../common/service-type';
import { PrismaService } from '../prisma/prisma.service';
import { rutLookupVariants, validateRut } from '../rut/rut.util';
import { canActivateService } from '../services/service-activation.policy';
import { hash, PortfolioRow } from './current-portfolio-file';
import { historicalText as normalized } from './historical-book-file';
import { financeSummary, reviewFinance, saveFinance } from './portfolio-finance';

const ORIGIN = 'Cartera vigente';
const version = 'CARTERA_VIGENTE_V4';
const group = <T>(items: T[], key: (item: T) => string) => {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const value = key(item);
    if (!map.has(value)) map.set(value, []);
    map.get(value)!.push(item);
  }
  return map;
};

// Preview and commit share the same checks. A deterministic key derived from RUT, address, region, commune and plan matches a previous import.
async function review(db: Prisma.TransactionClient, rows: PortfolioRow[], idEmpresa: number, committing = false) {
  const ruts = [...new Set(rows.flatMap(row => rutLookupVariants(row.rut)))];
  const references = rows.map(row => row.contract).filter(Boolean);
  const [company, plans, customers, prospects, keys, contracts] = await Promise.all([
    db.empresa.findUnique({ where: { idEmpresa }, select: { nombre: true } }),
    db.plan.findMany({ where: { idEmpresa }, select: { idPlan: true, tipoPlan: true, nombreComercial: true, precioMensual: true } }),
    db.cliente.findMany({ where: { rut: { in: ruts } }, select: {
      idCliente: true, idEmpresa: true, importadoMasivo: true, origenContacto: true, nombreCompleto: true, rut: true, estado: true,
      contratos: { where: { idEmpresa }, select: { idContrato: true, idPlan: true, direccionInstalacion: true, estado: true } },
      direcciones: { select: { idDireccion: true, direccionCompleta: true, comuna: true } },
      servicios: { where: { idEmpresa }, select: { idDireccion: true, idContrato: true, tipoServicio: true, estadoOperativo: true } },
    } }),
    db.prospecto.findMany({ where: { rut: { in: ruts } }, select: { rut: true } }),
    db.servicioContratado.findMany({
      where: { idEmpresa, ...(rows.length === 1 ? { datosTecnicos: { path: ['claveCarteraOrigen'], equals: rows[0].key } }
        : { contrato: { is: { proveedorContrato: ORIGIN } } }) },
      select: { idServicio: true, idCliente: true, idContrato: true, datosTecnicos: true },
    }),
    references.length ? db.contrato.findMany({ where: { idEmpresa, numeroContratoExterno: { in: references } },
      select: { numeroContratoExterno: true, idContrato: true } }) : [],
  ]);
  if (!company) throw new BadRequestException('Empresa inexistente');
  const byRut = group(customers, c => validateRut(c.rut ?? '').normalized ?? '');
  const byPlan = group(plans, p => normalized(p.nombreComercial));
  const byKey = group(keys, s => String((s.datosTecnicos as Prisma.JsonObject | null)?.claveCarteraOrigen ?? ''));
  const prospectsByRut = new Set(prospects.map(p => validateRut(p.rut ?? '').normalized));
  const usedNumbers = new Set(contracts.map(c => c.numeroContratoExterno));
  const ids = rows.flatMap(row => row.history.length ? byKey.get(row.key)?.map(s => s.idServicio) ?? [] : []);
  const notes = ids.length ? await db.observacionOperativa.findMany({
    where: { idEmpresa, tipoEntidad: ORIGIN, idEntidad: { in: ids } }, select: { idEntidad: true, observacion: true },
  }) : [];
  const known = new Set(notes.map(n => hash([n.idEntidad, n.observacion])));
  const candidates = rows.map(row => {
    const issues = [...row.errors];
    const matches = byRut.get(row.rut) ?? [];
    const customer = matches[0];
    if (normalized(company.nombre) !== normalized(row.company)) issues.push('Empresa distinta de la seleccionada');
    if (matches.length > 1 || (customer && normalized(customer.nombreCompleto) !== normalized(row.name))) issues.push('Revisar la identidad del titular');
    if (customer && customer.idEmpresa !== idEmpresa && !customer.contratos.length && !customer.servicios.length) issues.push('El titular no tiene vínculo confirmado con esta empresa');
    if (!customer && prospectsByRut.has(row.rut)) issues.push('Existe un prospecto sin vincular');
    const existing = byKey.get(row.key) ?? [];
    const service = existing[0];
    const address = customer?.direcciones.find(d => normalized(d.direccionCompleta) === normalized(row.address) && normalized(d.comuna) === normalized(row.commune));
    const namedPlans = byPlan.get(normalized(row.plan)) ?? [];
    const options = namedPlans.filter(p => Number(p.precioMensual) === row.price);
    const plan = options[0];
    const type = plan && serviceTypeFromPlan(plan.tipoPlan);
    if (service) {
      if (existing.length !== 1 || customer?.idCliente !== service.idCliente || !customer.contratos.some(c => c.idContrato === service.idContrato)
        || (service.datosTecnicos as Prisma.JsonObject).huellaOrigen !== row.fingerprint) {
        issues.push('Ya existe una importación de este servicio con otros datos. Revisa la ficha antes de modificarla');
      }
    } else {
      if (!namedPlans.length) {
        issues.push(`El plan «${row.plan}» no figura en el catálogo de ${company.nombre}`);
      } else if (!options.length) {
        const expected = namedPlans.length === 1
          ? ` ($${Number(namedPlans[0].precioMensual).toLocaleString('es-CL')})` : '';
        issues.push(`El precio de «${row.plan}» no coincide con el catálogo${expected}`);
      } else if (options.length > 1) {
        issues.push(`Hay varios planes «${row.plan}» con el mismo precio en el catálogo`);
      } else if (!type) {
        issues.push(`Revisa el tipo de servicio de «${row.plan}» en el catálogo`);
      }
      if (row.contract && usedNumbers.has(row.contract)) issues.push('El contrato de origen ya figura en el CRM');
      if (customer && !['Activo', 'Suspendido', 'Moroso'].includes(customer.estado)) issues.push('Revisa el estado actual del titular');
      if (customer?.servicios.some(s => s.estadoOperativo !== 'Baja' && s.tipoServicio === type && (!s.idDireccion || s.idDireccion === address?.idDireccion))
        || customer?.contratos.some(c => c.idPlan === plan?.idPlan && !['Baja', 'Anulado'].includes(c.estado)
          && (!c.direccionInstalacion || normalized(c.direccionInstalacion) === normalized(row.address)))) {
        issues.push('Posible servicio existente en ese domicilio. Verifica la ficha');
      }
    }
    const events = row.history.map(event => `Servicio ${row.plan}, ${row.address}. ${event}`)
      .filter(event => !service || !known.has(hash([service.idServicio, event])));
    // Legacy imports can be enriched once, keeping the original service fingerprint intact.
    const prior = (service?.datosTecnicos as Prisma.JsonObject | undefined)?.huellaFinanciera;
    if (prior && row.documents.length && prior !== hash(row.documents)) issues.push('Los movimientos difieren de la carga anterior. Revisa el contrato');
    const documents = prior ? [] : row.documents;
    const updateOrigin = Boolean(customer && customer.idEmpresa === idEmpresa && customer.importadoMasivo &&
      (customer.origenContacto === 'Importacion historica' || ((!customer.origenContacto || customer.origenContacto === 'Ninguno') && row.origin !== 'Ninguno')));
    return { row, customer, address, service, plan, type, events, issues, documents, updateOrigin };
  });
  if (committing && candidates[0]?.customer && candidates[0].documents.some(d => d.agreement)) {
    await db.$queryRaw`SELECT id_cliente FROM cliente WHERE id_cliente = ${candidates[0].customer.idCliente} FOR UPDATE`;
  }
  await reviewFinance(db, idEmpresa, candidates);
  return candidates.map(c => {
    const append = c.events.length || c.documents.length || c.updateOrigin;
    const action = c.issues.length ? 'REVISAR' : c.service ? append ? 'AGREGAR_HISTORIAL' : 'YA_IMPORTADA' : 'INCORPORAR_SERVICIO';
    return { ...c, action };
  });
}

@Injectable()
export class CurrentPortfolioService {
  constructor(private readonly prisma: PrismaService) {}

  async preview(rows: PortfolioRow[], user: AuthUser, idEmpresa: number) {
    if (!isAdministrator(user.roles)) throw new ForbiddenException('Solo Administración puede cargar la cartera');
    if (!Number.isSafeInteger(idEmpresa) || idEmpresa < 1) throw new BadRequestException('Selecciona una empresa');
    const checked = await review(this.prisma, rows, idEmpresa);
    const details = checked.map(({ row, action, issues, events }) => ({
      rowNumber: row.rowNumber, action, issues, warnings: row.warnings, historyCount: events.length,
    }));
    const rejectedRows = details.filter(x => x.action === 'REVISAR').length;
    const skippedRows = details.filter(x => x.action === 'YA_IMPORTADA').length;
    return {
      formatVersion: version, sheetName: 'Vigentes', idEmpresa, persisted: false, totalRows: rows.length,
      finance: financeSummary(checked.flatMap(c => c.issues.length ? [] : c.documents)),
      readyRows: rows.length - rejectedRows - skippedRows, rejectedRows, skippedRows, rows: details,
      warningRows: details.filter(x => x.warnings.length).length,
      reviewId: hash([version, user.idUsuario, idEmpresa, rows, details, checked.map(c => [c.plan?.idPlan, c.customer?.idCliente, c.service?.idServicio, c.updateOrigin, c.documents.length])]),
      policy: 'Se registran los servicios y movimientos informados. Los convenios quedan pendientes de aprobación. No se emiten documentos ni se realizan cobros.',
    };
  }

  async import(rows: PortfolioRow[], user: AuthUser, idEmpresa: number, reviewId?: string) {
    const preview = await this.preview(rows, user, idEmpresa);
    if (!reviewId || reviewId !== preview.reviewId) throw new BadRequestException('Vuelve a revisar el archivo y la empresa antes de confirmar');
    const result = { status: 'completada', totalRows: rows.length, importedRows: 0, skippedRows: preview.skippedRows,
      rejectedRows: preview.rejectedRows, createdCustomers: 0, importedServices: 0, addedHistory: 0, finance: financeSummary([]),
      errors: preview.rows.filter(x => x.action === 'REVISAR').map(x => ({ rowNumber: x.rowNumber, reason: x.issues.join('. ') })) };
    // A new holder with several services stays active if any active row succeeds.
    // The state of an existing holder is never overwritten by a spreadsheet.
    const ordered = [...rows.entries()].sort((a, b) => Number(a[1].status === 'Suspendido') - Number(b[1].status === 'Suspendido'));
    for (const [i, row] of ordered) {
      const expected = preview.rows[i].action;
      if (expected === 'REVISAR' || expected === 'YA_IMPORTADA') continue;
      try {
        const outcome = await this.prisma.$transaction(async tx => {
          // Share the historical importer's RUT lock and serialize repeated service keys even for different RUTs.
          const locks = [`historical-client:${row.rut}`, `portfolio:${idEmpresa}:${row.key}`];
          if (row.contract) locks.push(`origin-contract:${idEmpresa}:${row.contract}`);
          for (const lock of locks) await tx.$queryRaw`SELECT 1::int FROM (SELECT pg_advisory_xact_lock(hashtext(${lock}))) AS import_lock`;
          const [current] = await review(tx, [row], idEmpresa, true);
          if (current.action === 'YA_IMPORTADA') return null;
          if (current.action !== expected) throw new BadRequestException(current.issues.join('. ') || 'Cambió el servicio. Vuelve a revisar');
          const { customer, address, plan, type, events, documents } = current;
          let idContrato = current.service?.idContrato;
          const financeData = documents.length ? { huellaFinanciera: hash(documents) } : {};
          let idServicio = current.service?.idServicio;
          let idCliente = customer?.idCliente;
          if (!idServicio) {
            if (!type || !canActivateService({ intent: 'HISTORICAL_IMPORT', targetStatus: row.status, historicalImport: true })) {
              throw new BadRequestException('Estado de servicio no permitido');
            }
            if (!idCliente) {
              const created = await tx.cliente.create({ data: { idEmpresa, rut: row.rut, nombreCompleto: row.name,
                telefono: row.phone || null, email: row.email || null, estado: row.status, importadoMasivo: true, origenContacto: row.origin } });
              idCliente = created.idCliente;
            }
            const location = address ?? await tx.direccionServicio.create({ data: { idCliente, direccionCompleta: row.address,
              comuna: row.commune, esPrincipal: !customer?.direcciones.length } });
            // Existing commercial relationship only. No signature, issue date, folio or digital document.
            const link = await tx.contrato.create({ data: {
              idEmpresa, idCliente, idPlan: plan.idPlan, fechaInicio: new Date(row.start), diaVencimiento: row.day, estado: row.status,
              proveedorContrato: ORIGIN, numeroContratoExterno: row.contract || null, direccionInstalacion: row.address,
              comunaInstalacion: row.commune, observacionContrato: 'Servicio preexistente. Firma de alta no aplicable.',
            } });
            idContrato = link.idContrato;
            const created = await tx.servicioContratado.create({ data: {
              idEmpresa, idCliente, idDireccion: location.idDireccion, idContrato: link.idContrato, tipoServicio: type,
              estadoOperativo: row.status, observaciones: row.reason || null,
              datosTecnicos: { origen: 'Importacion historica', claveCarteraOrigen: row.key, huellaOrigen: row.fingerprint,
                ...financeData, regionInstalacion: row.region, precioPactadoCLP: row.price, firmaAlta: 'No aplica' },
            } });
            idServicio = created.idServicio;
          }
          if (!idCliente) throw new BadRequestException('Falta el vínculo con el titular');
          if (current.updateOrigin) {
            await tx.cliente.updateMany({ where: { idCliente, idEmpresa, importadoMasivo: true, origenContacto: customer.origenContacto },
              data: { origenContacto: row.origin } });
          }
          if (documents.length) {
            if (!idContrato) throw new BadRequestException('Falta el contrato de los documentos');
            await saveFinance(tx, documents, { idEmpresa, idCliente, idContrato, idServicio, idUsuario: user.idUsuario });
            if (current.service) await tx.servicioContratado.update({ where: { idServicio },
              data: { datosTecnicos: { ...(current.service.datosTecnicos as Prisma.JsonObject), ...financeData } } });
          }
          const finance = financeSummary(documents);
          const entries = [...events];
          if (!current.service) entries.unshift([`Servicio vigente desde ${row.start}. ${row.plan}, ${row.price} CLP. ${row.status}.`,
            row.address, row.region, row.commune, row.contract && `Contrato de origen ${row.contract}`, row.phone, row.email, row.reason, row.notes].filter(Boolean).join(' · '));
          if (entries.length) await tx.observacionOperativa.createMany({ data: entries.map(observacion => ({
            idEmpresa, idCliente, idUsuario: user.idUsuario, tipoEntidad: ORIGIN, idEntidad: idServicio, observacion, visibilidad: 'Interna',
          })) });
          await tx.logAuditoria.create({ data: { idUsuario: user.idUsuario, accion: 'IMPORTAR_CARTERA_VIGENTE',
            entidadAfectada: 'servicio_contratado', idEntidadAfectada: idServicio,
            valorNuevo: { idEmpresa, idCliente, lote: reviewId, fila: row.rowNumber, accion: current.action,
              huella: row.fingerprint, antecedentes: events.length, finance, ...financeData, movimientosExternos: false } } });
          return { newCustomer: !customer, newService: !current.service, events: events.length, finance };
        }, { maxWait: 10000, timeout: 20000 });
        if (!outcome) { result.skippedRows++; continue; }
        result.importedRows++;
        result.createdCustomers += Number(outcome.newCustomer);
        result.importedServices += Number(outcome.newService);
        result.addedHistory += outcome.events;
        result.finance.documents += outcome.finance.documents;
        result.finance.payments += outcome.finance.payments;
        result.finance.agreements += outcome.finance.agreements;
      } catch (error) {
        result.rejectedRows++;
        result.errors.push({ rowNumber: row.rowNumber, reason: error instanceof BadRequestException ? error.message : 'Se revirtió la fila. Revisa los datos antes de reintentar' });
      }
    }
    if (!result.importedRows && !result.skippedRows) result.status = 'fallida';
    return result;
  }
}
