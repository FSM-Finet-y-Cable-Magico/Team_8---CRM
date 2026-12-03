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

  async list(limit = 100, search = '', dateFrom?: string, dateTo?: string, offset = 0) {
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
      delete where.accion;
      where.OR = [
        { accion: { contains: search, mode: 'insensitive' } },
        { entidadAfectada: { contains: search, mode: 'insensitive' } },
        ...(/^\d+$/.test(search) && Number.isSafeInteger(Number(search)) ? [{ idEntidadAfectada: Number(search) }] : []),
        { usuario: { is: { nombreCompleto: { contains: search, mode: 'insensitive' } } } },
        { usuario: { is: { email: { contains: search, mode: 'insensitive' } } } },
      ];
    }
    const rows = await this.prisma.logAuditoria.findMany({
      where,
      orderBy: [{ fechaHora: 'desc' }, { idLog: 'desc' }],
      take: Math.min(limit, 5000),
      skip: offset,
      include: {
        usuario: {
          select: {
            nombreCompleto: true,
            email: true,
          },
        },
      },
    });

    return rows.map((row) => ({
      ...row,
      idLog: row.idLog.toString(),
    }));
  }
}
