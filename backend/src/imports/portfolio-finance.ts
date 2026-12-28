import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { invoiceBalance } from '../billing/invoice-balance';
import { annualWindow, ANNUAL_LIMIT } from '../commercial/annual-allowance';
import type { PortfolioRow } from './current-portfolio-file';
import { identity, normalize, PortfolioDocument } from './portfolio-finance-file';

export function financeSummary(documents: PortfolioDocument[]) {
  return { documents: documents.length, payments: documents.reduce((n, d) => n + d.payments.length, 0),
    agreements: documents.filter(d => d.agreement).length };
}

type Candidate = { row: PortfolioRow; issues: string[]; documents: PortfolioDocument[]; customer?: { idCliente: number }; service?: { idContrato: number | null } };

// Bulk preview. On commit the same checks run again inside the service transaction.
export async function reviewFinance(db: Prisma.TransactionClient, idEmpresa: number, candidates: Candidate[]) {
  const financial = candidates.filter(c => c.documents.length);
  if (!financial.length) return;
  const docs = financial.flatMap(c => c.documents);
  const references = docs.flatMap(d => d.payments.map(p => p.reference));
  const contracts = financial.flatMap(c => c.service?.idContrato ? [c.service.idContrato] : []);
  const customers = financial.flatMap(c => c.customer && c.documents.some(d => d.agreement) ? [c.customer.idCliente] : []);
  const { start, end } = annualWindow();
  const [external, paid, billed, agreements] = await Promise.all([
    db.documentoTributarioExterno.findMany({ where: { idEmpresa, folioNormalizado: { in: docs.map(d => normalize(d.folio)) } },
      select: { tipoDocumento: true, emisorNormalizado: true, folioNormalizado: true } }),
    references.length ? db.pago.findMany({ where: { codigoTransaccion: { in: references } }, select: { codigoTransaccion: true } }) : [],
    contracts.length ? db.factura.findMany({ where: { idContrato: { in: contracts } }, select: { idContrato: true, periodoMes: true, periodoAnio: true, folioExterno: true } }) : [],
    customers.length ? db.convenioPago.findMany({ where: { idCliente: { in: customers }, fechaRegistro: { gte: start, lt: end } }, select: { idCliente: true } }) : [],
  ]);
  const ids = new Set(external.map(d => identity(d.tipoDocumento, d.emisorNormalizado, d.folioNormalizado)));
  const codes = new Set(paid.map(p => p.codigoTransaccion));
  const periods = new Set(billed.map(b => [b.idContrato, b.periodoAnio, b.periodoMes].join('/')));
  const folios = new Set(billed.filter(b => b.folioExterno).map(b => [b.idContrato, normalize(b.folioExterno!)].join('/')));
  const usage = new Map<number, number>();
  for (const a of agreements) usage.set(a.idCliente, (usage.get(a.idCliente) ?? 0) + 1);
  const requested = new Map<string, number>();
  for (const c of financial) requested.set(c.row.rut, (requested.get(c.row.rut) ?? 0) + financeSummary(c.documents).agreements);
  for (const { row, customer, service, documents, issues } of financial) {
    if (documents.some(d => d.agreement) && (customer ? usage.get(customer.idCliente) ?? 0 : 0) + requested.get(row.rut)! > ANNUAL_LIMIT) {
      issues.push('Se supera el límite anual de convenios del cliente');
    }
    for (const d of documents) {
      const [year, month] = d.period.split('-').map(Number);
      if (ids.has(identity(d.type, d.issuer, d.folio)) || periods.has([service?.idContrato, year, month].join('/'))
        || folios.has([service?.idContrato, normalize(d.folio)].join('/'))) issues.push('Documento o período ya registrado. Revisa el folio ' + d.folio);
      if (d.payments.some(p => codes.has(p.reference))) issues.push('Ya existe una referencia de pago del folio ' + d.folio);
    }
  }
}

type Link = { idCliente: number; idContrato: number; idEmpresa: number; idServicio: number; idUsuario: number };

// These are already-issued external documents. No issuance, collection or digital signature is initiated.
export async function saveFinance(tx: Prisma.TransactionClient, docs: PortfolioDocument[], link: Link) {
  const { idCliente, idContrato, idEmpresa, idServicio, idUsuario } = link;
  for (const d of docs) {
    const [periodoAnio, periodoMes] = d.period.split('-').map(Number);
    const fechaEmision = new Date(d.issue);
    const fechaLimitePago = new Date(d.due);
    const pagos = d.payments.map(p => ({ idCliente, monto: p.amount, pasarela: p.method, codigoTransaccion: p.reference,
      fechaPago: new Date(p.date + 'T12:00:00Z') }));
    const balance = invoiceBalance({ monto: d.amount, estado: 'Pendiente', fechaLimitePago, pagos });
    const { idFactura } = await tx.factura.create({ data: {
      idContrato, periodoAnio, periodoMes, monto: d.amount, fechaEmision, fechaLimitePago,
      estado: balance.saldo === 0 ? 'Pagada' : 'Pendiente', tipoDocumento: d.type, folioExterno: d.folio,
      ...(pagos.length ? { pagos: { create: pagos } } : {}),
    } });
    await tx.documentoTributarioExterno.create({ data: {
      idEmpresa, idCliente, idContrato, idFactura, idUsuarioRegistro: idUsuario, fechaEmision,
      tipoDocumento: d.type, folioONumero: d.folio, folioNormalizado: normalize(d.folio),
      emisorProveedor: d.issuer, emisorNormalizado: normalize(d.issuer), montoTotal: d.amount,
      fuente: 'EXTERNO_MANUAL', estado: 'REGISTRADO', referenciaExterna: 'Cartera vigente',
    } });
    if (!d.agreement) continue;
    const cuotas = d.agreement.installments.map(part => ({ numero: part.number, fechaVencimiento: new Date(part.due), monto: part.amount }));
    const montoComprometido = cuotas.reduce((total, c) => total + c.monto, 0);
    if (montoComprometido > (balance.saldoExigible ?? 0)) throw new BadRequestException('El convenio supera el saldo pendiente');
    await tx.convenioPago.create({ data: {
      idEmpresa, idCliente, idContrato, idFactura, idServicio, idUsuarioResponsable: idUsuario,
      montoComprometido, cantidadCuotas: cuotas.length, condiciones: d.agreement.terms,
      fechaInicio: new Date(d.agreement.start), estado: 'PENDIENTE', cuotas: { create: cuotas },
    } });
  }
}
