import { Pago, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { RegisterPaymentDto } from './dto/register-payment.dto';

type ExistingPayment = Pick<Pago, 'idPago' | 'idFactura' | 'idCliente' | 'monto' | 'fechaPago' | 'pasarela' | 'codigoAutorizacion' | 'comprobantePdfUrl'>;

/** Versioned, canonical request identity; a retry never selects a new destination. */
export function paymentRequestHash(dto: RegisterPaymentDto, idEmpresa: number) {
  const canonical = {
    idEmpresa,
    idFactura: dto.idFactura,
    idCuota: dto.idCuota ?? null,
    idConvenio: dto.idConvenio ?? null,
    monto: new Prisma.Decimal(dto.monto).toFixed(2),
    pasarela: dto.pasarela.trim(),
    codigoAutorizacion: dto.codigoAutorizacion?.trim() || null,
    // An omitted date means the server supplies it, not that each retry is a new payment.
    fechaPago: dto.fechaPago ? new Date(dto.fechaPago).toISOString() : null,
    comprobantePdfUrl: dto.comprobantePdfUrl?.trim() || null,
  };
  return `v1:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

export async function matchesPaymentRequest(tx: Prisma.TransactionClient, existing: ExistingPayment,
  dto: RegisterPaymentDto, idEmpresa: number, idCliente: number) {
  const samePayment = existing.idFactura === dto.idFactura
    && existing.idCliente === idCliente
    && new Prisma.Decimal(existing.monto).eq(dto.monto)
    && (!dto.fechaPago || existing.fechaPago.getTime() === new Date(dto.fechaPago).getTime())
    && existing.pasarela === dto.pasarela.trim()
    && (existing.codigoAutorizacion || null) === (dto.codigoAutorizacion?.trim() || null);
  if (!samePayment) return false;

  const audit = await tx.logAuditoria.findFirst({
    where: { entidadAfectada: 'pago', idEntidadAfectada: existing.idPago, accion: { in: ['REGISTRAR_PAGO', 'REGISTRAR_PAGO_G2'] } },
    orderBy: { idLog: 'asc' }, select: { valorNuevo: true },
  });
  const values = audit?.valorNuevo;
  if (values && typeof values === 'object' && !Array.isArray(values) && 'pagoRequestHash' in values) {
    return values.pagoRequestHash === paymentRequestHash(dto, idEmpresa);
  }

  // Preserve historical invoice-only G2 retries. An old allocation cannot prove
  // whether the caller selected a quota or a whole agreement: return conflict,
  // without inferring a destination or touching historical payments.
  if (dto.idCuota !== undefined || dto.idConvenio !== undefined) return false;
  const allocation = await tx.operacionImputacionCuota.findFirst({ where: { idPago: existing.idPago }, select: { idOperacion: true } });
  return allocation === null;
}
