import { Prisma } from '@prisma/client';

type Scope = { idEmpresa: number; idFactura: number; idCliente: number; idContrato: number };
type Coverage = {
  state: 'UNKNOWN' | 'NONE' | 'UNCERTAIN' | 'DOCUMENTED';
  idDocumento?: number;
  idIntencion?: string;
};

// A folio alone, an old job or two different records are not proof that a
// particular document covers the entire invoice. Never select by row order.
export async function webpayCoverage(tx: Prisma.TransactionClient, scope: Scope,
  invoice: { folioExterno: string | null; monto: Prisma.Decimal | null; tipoDocumento: string | null }): Promise<Coverage> {
  const { idEmpresa, idFactura, idCliente, idContrato } = scope;
  const docs = await tx.documentoTributarioExterno.findMany({ where: { idFactura } });
  const intents = await tx.taxEmissionIntent.findMany({ where: { idFactura },
    select: { idIntencion: true, idEmpresa: true, ambiente: true, estado: true, folio: true, tipoDte: true,
      idPago: true, pago: { select: { idFactura: true, idCliente: true, monto: true } } } });
  const jobs = await tx.taxPaymentJob.findMany({ where: { idFactura }, select: { idPago: true } });
  const type = invoice.tipoDocumento?.trim().toUpperCase();
  const total = invoice.monto;
  if (docs.length === 1 && !intents.length && !jobs.length && total) {
    const d = docs[0];
    if (d.estado === 'REGISTRADO' && d.idEmpresa === idEmpresa && d.idCliente === idCliente &&
        d.idContrato === idContrato && d.idCargoAdicional == null && d.montoTotal.eq(total) &&
        d.tipoDocumento === type && ['BOLETA', 'FACTURA'].includes(type) && d.folioONumero.trim() &&
        (!invoice.folioExterno || invoice.folioExterno === d.folioONumero)) {
      return { state: 'DOCUMENTED', idDocumento: d.idDocumento };
    }
  }
  if (!docs.length && intents.length === 1 && total) {
    const i = intents[0];
    if (i.ambiente === 'production' && i.estado === 'GENERADO' && i.folio && i.idEmpresa === idEmpresa &&
        i.pago?.idFactura === idFactura && i.pago.idCliente === idCliente && i.pago.monto.eq(total) &&
        (type === 'BOLETA' ? [39,41].includes(i.tipoDte) : type === 'FACTURA' && [33,34].includes(i.tipoDte)) &&
        jobs.every(j => j.idPago === i.idPago) && (!invoice.folioExterno || invoice.folioExterno === i.folio)) {
      return { state: 'DOCUMENTED', idIntencion: i.idIntencion };
    }
  }
  if (intents.length || jobs.length) return { state: 'UNCERTAIN' };
  return { state: docs.length || invoice.folioExterno || !total ? 'UNKNOWN' : 'NONE' };
}

type EventRow = { decision: string; id_documento: number | null; id_intencion: string | null; tipo: string };
export async function readWebpayLink(tx: Prisma.TransactionClient, scope: Scope, idPago: number,
  invoice: Parameters<typeof webpayCoverage>[2]) {
  const events = await tx.$queryRaw<EventRow[]>`SELECT decision,id_documento,id_intencion,tipo FROM g8_webpay.evento
    WHERE id_empresa=${scope.idEmpresa} AND id_cliente=${scope.idCliente} AND id_factura=${scope.idFactura} AND id_pago=${idPago}`;
  if (events.some(e => e.tipo === 'REVERSA')) return { decision: 'REVIEW_REVERSAL' };
  const event = events.find(e => e.tipo === 'CONFIRMACION');
  if (!event) {
    const log = await tx.logAuditoria.findFirst({ where: { entidadAfectada: 'pago', idEntidadAfectada: idPago,
      accion: { in: ['REGISTRAR_PAGO', 'REGISTRAR_PAGO_G2'] } }, orderBy: { idLog: 'asc' }, select: { valorNuevo: true } });
    const audit = log?.valorNuevo as Prisma.JsonObject | null;
    return audit?.webpayPilot && audit.idEmpresa === scope.idEmpresa ? { decision: 'WAITING_CONFIRMATION' } : undefined;
  }
  if (event.decision !== 'LINK_EXISTING') return { decision: event.decision };
  // Recheck current ownership, coverage and cancellation on every download.
  const coverage = await webpayCoverage(tx, scope, invoice);
  if (coverage.state === 'DOCUMENTED') {
    if (coverage.idDocumento && event.id_documento === coverage.idDocumento) {
      const manual = await tx.documentoTributarioExterno.findFirst({ where: { ...scope,
        idDocumento: coverage.idDocumento, estado: 'REGISTRADO' },
        select: { tipoDocumento: true, folioONumero: true, fechaEmision: true } });
      if (manual) return { decision: event.decision, manual };
    }
    if (coverage.idIntencion && event.id_intencion === coverage.idIntencion) {
      return { decision: event.decision, idIntencion: coverage.idIntencion };
    }
  }
  return { decision: 'REVIEW_HISTORY' };
}
