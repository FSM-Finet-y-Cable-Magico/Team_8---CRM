import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type AuditInput = {
  idUsuario?: number | null;
  accion: string;
  entidadAfectada?: string;
  idEntidadAfectada?: number | null;
  valorAnterior?: Prisma.InputJsonValue | null;
  valorNuevo?: Prisma.InputJsonValue | null;
  ipOrigen?: string | null;
};

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: AuditInput, transaction?: Prisma.TransactionClient) {
    // Financial operations require audit persistence in the same transaction.
    if (transaction) return transaction.logAuditoria.create({ data: {
      idUsuario: input.idUsuario ?? null, accion: input.accion, entidadAfectada: input.entidadAfectada,
      idEntidadAfectada: input.idEntidadAfectada ?? null, valorAnterior: input.valorAnterior ?? Prisma.JsonNull,
      valorNuevo: input.valorNuevo ?? Prisma.JsonNull, ipOrigen: input.ipOrigen ?? null,
    } });
    try {
      await this.prisma.logAuditoria.create({
        data: {
          idUsuario: input.idUsuario ?? null,
          accion: input.accion,
          entidadAfectada: input.entidadAfectada,
          idEntidadAfectada: input.idEntidadAfectada ?? null,
          valorAnterior: input.valorAnterior ?? Prisma.JsonNull,
          valorNuevo: input.valorNuevo ?? Prisma.JsonNull,
          ipOrigen: input.ipOrigen ?? null,
        },
      });
    } catch {
      // La auditoria no debe romper la operacion principal, pero si queda visible en logs.
      // No registrar el error crudo: el driver puede incluir URL, SQL o datos sensibles.
      this.logger.error('No se pudo registrar auditoria');
    }
  }

  private filters(search = '', dateFrom?: string, dateTo?: string): Prisma.LogAuditoriaWhereInput {
    const period = {
      ...(dateFrom ? { gte: new Date(`${dateFrom}T00:00:00.000Z`) } : {}),
      ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999Z`) } : {}),
    };
    const where: Prisma.LogAuditoriaWhereInput = {
      // Keep existing logs intact. The audit view includes state changes and access attempts.
      NOT: [
        { accion: { startsWith: 'CONSULTAR_' } },
        { accion: { startsWith: 'DESCARGAR_' } },
        { accion: { startsWith: 'EXPORTAR_' } },
        { accion: { startsWith: 'IMPORT_PREVIEW_' } },
        { accion: { startsWith: 'INTENTO_' } },
        { accion: { startsWith: 'RECHAZAR_' } },
        { accion: { startsWith: 'ENVIO_FIRMA_REQUIERE_' } },
        { accion: { startsWith: 'DECISION_COMERCIAL_REQUERIDA' } },
      ],
      ...(dateFrom || dateTo ? { fechaHora: period } : {}),
    };
    if (search) {
      where.OR = [
        { accion: { contains: search, mode: 'insensitive' } },
        { entidadAfectada: { contains: search, mode: 'insensitive' } },
        ...(/^\d+$/.test(search) && Number.isSafeInteger(Number(search)) ? [{ idEntidadAfectada: Number(search) }] : []),
        { usuario: { is: { nombreCompleto: { contains: search, mode: 'insensitive' } } } },
        { usuario: { is: { email: { contains: search, mode: 'insensitive' } } } },
      ];
    }
    return where;
  }

  count(search = '', dateFrom?: string, dateTo?: string) {
    return this.prisma.logAuditoria.count({ where: this.filters(search, dateFrom, dateTo) });
  }

  async list(limit = 100, search = '', dateFrom?: string, dateTo?: string, offset = 0) {
    const rows = await this.prisma.logAuditoria.findMany({
      where: this.filters(search, dateFrom, dateTo),
      orderBy: [{ fechaHora: 'desc' }, { idLog: 'desc' }],
      take: Math.min(limit, 5000),
      skip: offset,
      include: {
        usuario: {
          select: {
            nombreCompleto: true,
            email: true,
            idEmpresa: true,
          },
        },
      },
    });

    const names = await this.recordNames(rows.map(row => ({ entity: row.entidadAfectada, id: row.idEntidadAfectada })));
    return rows.map((row) => {
      const savedName = [row.valorNuevo, row.valorAnterior].map(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const snapshot = value as Record<string, unknown>;
        const candidate = ['nombreCompleto', 'nombreZona', 'nombreComercial', 'identificadorUnico', 'numeroSerie', 'codigoSeguimiento']
          .map(key => snapshot[key]).find(item => typeof item === 'string' && item.trim());
        return typeof candidate === 'string' ? candidate.trim() : null;
      }).find(Boolean);
      return {
        ...row,
        idLog: row.idLog.toString(),
        nombreRegistro: row.idEntidadAfectada == null ? null : names.get(`${row.entidadAfectada}:${row.idEntidadAfectada}`) ?? savedName ?? null,
      };
    });
  }

  private async recordNames(refs: Array<{ entity: string | null; id: number | null }>) {
    const names = new Map<string, string>();
    const ids = (entity: string) => [...new Set(refs.filter(ref => ref.entity === entity && ref.id != null).map(ref => ref.id!))];
    const queries: Promise<unknown>[] = [];
    const linkedCustomers: Array<{ entity: string; id: number; customerId: number }> = [];
    const collect = <T extends { id: number; name: string | null }>(entity: string, query: Promise<T[]>) => {
      queries.push(query.then(rows => rows.forEach(row => {
        if (row.name) names.set(`${entity}:${row.id}`, row.name);
      })));
    };
    if (ids('prospecto').length) collect('prospecto', this.prisma.prospecto.findMany({ where: { idProspecto: { in: ids('prospecto') } }, select: { idProspecto: true, nombreCompleto: true } }).then(rows => rows.map(row => ({ id: row.idProspecto, name: row.nombreCompleto }))));
    if (ids('cliente').length) collect('cliente', this.prisma.cliente.findMany({ where: { idCliente: { in: ids('cliente') } }, select: { idCliente: true, nombreCompleto: true } }).then(rows => rows.map(row => ({ id: row.idCliente, name: row.nombreCompleto }))));
    if (ids('usuario').length) collect('usuario', this.prisma.usuario.findMany({ where: { idUsuario: { in: ids('usuario') } }, select: { idUsuario: true, nombreCompleto: true } }).then(rows => rows.map(row => ({ id: row.idUsuario, name: row.nombreCompleto }))));
    if (ids('zona_pago').length) collect('zona_pago', this.prisma.zonaPago.findMany({ where: { idZonaPago: { in: ids('zona_pago') } }, select: { idZonaPago: true, nombreZona: true } }).then(rows => rows.map(row => ({ id: row.idZonaPago, name: row.nombreZona }))));
    if (ids('plan').length) collect('plan', this.prisma.plan.findMany({ where: { idPlan: { in: ids('plan') } }, select: { idPlan: true, nombreComercial: true } }).then(rows => rows.map(row => ({ id: row.idPlan, name: row.nombreComercial }))));
    if (ids('unidad_equipo').length) collect('unidad_equipo', this.prisma.unidadEquipo.findMany({ where: { idUnidad: { in: ids('unidad_equipo') } }, select: { idUnidad: true, numeroSerie: true } }).then(rows => rows.map(row => ({ id: row.idUnidad, name: row.numeroSerie }))));
    if (ids('caja_nap').length) collect('caja_nap', this.prisma.cajaNap.findMany({ where: { idCajaNap: { in: ids('caja_nap') } }, select: { idCajaNap: true, identificadorUnico: true } }).then(rows => rows.map(row => ({ id: row.idCajaNap, name: row.identificadorUnico }))));
    if (ids('ticket').length) collect('ticket', this.prisma.ticket.findMany({ where: { idTicket: { in: ids('ticket') } }, select: { idTicket: true, idCliente: true, codigoSeguimiento: true } }).then(rows => rows.map(row => {
      if (row.idCliente) linkedCustomers.push({ entity: 'ticket', id: row.idTicket, customerId: row.idCliente });
      return { id: row.idTicket, name: row.codigoSeguimiento };
    })));
    if (ids('contrato').length) collect('contrato', this.prisma.contrato.findMany({ where: { idContrato: { in: ids('contrato') } }, select: { idContrato: true, cliente: { select: { nombreCompleto: true } }, prospecto: { select: { nombreCompleto: true } } } }).then(rows => rows.map(row => ({ id: row.idContrato, name: row.cliente?.nombreCompleto ?? row.prospecto?.nombreCompleto ?? null }))));
    if (ids('servicio_contratado').length) collect('servicio_contratado', this.prisma.servicioContratado.findMany({ where: { idServicio: { in: ids('servicio_contratado') } }, select: { idServicio: true, cliente: { select: { nombreCompleto: true } } } }).then(rows => rows.map(row => ({ id: row.idServicio, name: row.cliente?.nombreCompleto ?? null }))));
    if (ids('orden_trabajo').length) collect('orden_trabajo', this.prisma.ordenTrabajo.findMany({ where: { idOt: { in: ids('orden_trabajo') } }, select: { idOt: true, idCliente: true, codigoSeguimiento: true } }).then(rows => rows.map(row => {
      if (row.idCliente) linkedCustomers.push({ entity: 'orden_trabajo', id: row.idOt, customerId: row.idCliente });
      return { id: row.idOt, name: row.codigoSeguimiento };
    })));
    await Promise.all(queries);
    if (linkedCustomers.length) {
      const customers = await this.prisma.cliente.findMany({ where: { idCliente: { in: [...new Set(linkedCustomers.map(link => link.customerId))] } }, select: { idCliente: true, nombreCompleto: true } });
      const byId = new Map(customers.map(row => [row.idCliente, row.nombreCompleto]));
      linkedCustomers.forEach(link => {
        const customer = byId.get(link.customerId);
        if (customer) names.set(`${link.entity}:${link.id}`, customer);
      });
    }
    return names;
  }
}
