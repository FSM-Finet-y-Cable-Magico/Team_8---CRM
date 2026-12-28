import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { validateRut } from '../rut/rut.util';
import { IsDateString, IsIn, IsInt, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { createHash } from 'node:crypto';
import { TaxDocumentIssuer } from '../tax-document-issuance/tax-document-issuer.types';
import { pilotRules, webpayMode } from '../tax-document-issuance/webpay-pilot';
import { webpayCoverage } from '../tax-document-issuance/webpay-coverage';
import { previewWebpayTax } from '../tax-document-issuance/webpay-reconciliation';

const timestamp = /T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export class WebpayEventDto {
  @Matches(/^[\w:.-]{1,100}$/) id_evento!: string;
  @IsIn(['CONFIRMACION', 'REVERSA']) tipo!: 'CONFIRMACION' | 'REVERSA';
  @IsInt() @Min(1) @Max(2147483647) id_empresa!: number;
  @IsInt() @Min(1) @Max(2147483647) id_pago!: number;
  @IsInt() @Min(1) @Max(2147483647) id_factura!: number;
  @IsString() @Matches(/^\S+$/) @MaxLength(100) codigo_transaccion!: string;
  @IsString() @Matches(/^\S+$/) @MaxLength(100) codigo_autorizacion!: string;
  @IsInt() @Min(1) @Max(99999999) monto!: number;
  @IsDateString({ strict: true }) @Matches(timestamp) fecha_pago!: string;
  @ValidateIf(e => e.tipo === 'REVERSA' || e.fecha_reversa !== undefined)
  @IsDateString({ strict: true }) @Matches(timestamp) fecha_reversa?: string;
  @IsIn(['AUTHORIZED', 'REVERSED', 'NULLIFIED', 'PARTIALLY_NULLIFIED']) estado_webpay!: string;
  @IsInt() @IsIn([0]) codigo_respuesta!: number;
}

const conflict = () => new ConflictException('El aviso no coincide con el pago o con un evento anterior.');
function fingerprint(e: WebpayEventDto) {
  return createHash('sha256').update(JSON.stringify([e.tipo, e.id_empresa, e.id_pago, e.id_factura,
    e.codigo_transaccion, e.codigo_autorizacion, e.monto, Date.parse(e.fecha_pago),
    e.fecha_reversa ? Date.parse(e.fecha_reversa) : null, e.estado_webpay, e.codigo_respuesta])).digest('hex');
}

export async function receiveWebpayEvent(db: PrismaClient, issuer: TaxDocumentIssuer, idPago: number, e: WebpayEventDto) {
  const idEmpresa = e.id_empresa, idFactura = e.id_factura;
  const mode = webpayMode(idEmpresa);
  if (!mode) throw new NotFoundException('Piloto no habilitado');
  const reversal = e.tipo === 'REVERSA';
  if (e.id_pago !== idPago || reversal !== Boolean(e.fecha_reversa) ||
      reversal === (e.estado_webpay === 'AUTHORIZED') ||
      (e.fecha_reversa && Date.parse(e.fecha_reversa) < Date.parse(e.fecha_pago))) {
    throw new BadRequestException('Identificador, estado o fecha de evento inválidos');
  }
  const hash = fingerprint(e);
  const result = (decision: string, duplicado: boolean, ambiente: string) => ({ success: true, data: {
    id_evento: e.id_evento, id_pago: idPago, duplicado, decision, ambiente,
  } });
  return db.$transaction(async tx => {
    // Serialize both identifiers before reading prior events, even across CRM replicas.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(81277, hashtext(${idEmpresa + ':' + e.id_evento}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(81278, ${idFactura}::int)`;
    const payment = await tx.pago.findUnique({ where: { idPago }, include: {
      factura: { include: { contrato: { include: { cliente: true } }, _count: { select: { pagos: true } } } },
    } });
    const invoice = payment?.factura, contract = invoice?.contrato, customer = contract?.cliente;
    if (!payment || !invoice || !customer || !contract || contract.idEmpresa !== idEmpresa ||
        invoice.idContrato !== contract.idContrato || payment.idCliente !== customer.idCliente ||
        customer.idCliente !== contract.idCliente) throw new NotFoundException('Pago no encontrado');
    const idCliente = customer.idCliente;
    const existing = await tx.$queryRaw<{ huella: string; decision: string; ambiente: string }[]>`
      SELECT huella,decision,ambiente FROM g8_webpay.evento WHERE id_empresa=${idEmpresa} AND id_evento=${e.id_evento}`;
    if (existing.length) {
      if (existing[0].huella !== hash) throw conflict();
      return result(existing[0].decision, true, existing[0].ambiente);
    }
    if (invoice.idFactura !== idFactura || payment.pasarela.trim().toLowerCase() !== 'webpay' ||
        payment.codigoTransaccion !== e.codigo_transaccion || payment.codigoAutorizacion !== e.codigo_autorizacion ||
        payment.fechaPago.getTime() !== Date.parse(e.fecha_pago) || !payment.monto.isInteger()) throw conflict();

    const log = await tx.logAuditoria.findFirst({ where: { entidadAfectada: 'pago', idEntidadAfectada: idPago,
      accion: { in: ['REGISTRAR_PAGO_G2', 'REGISTRAR_PAGO'] } }, orderBy: { idLog: 'asc' } });
    const audit = log?.valorNuevo as Prisma.JsonObject | null;
    const target = audit?.destinoPago as Prisma.JsonObject | null;
    // Do not retroactively enroll old payments or infer a confirmed origin from the gateway label.
    if (!audit || !target || !['simulate','sandbox'].includes(String(audit.webpayPilot)) || audit.fechaInformada !== true ||
        audit.idEmpresa !== idEmpresa || audit.idFactura !== idFactura || audit.idCliente !== idCliente ||
        audit.monto !== payment.monto.toNumber()) throw conflict();

    const enrolled = String(audit.webpayPilot);
    if (!reversal && enrolled !== mode) throw conflict();
    const history = await tx.$queryRaw<{ tipo: string; monto: number }[]>`
      SELECT tipo,monto FROM g8_webpay.evento WHERE id_pago=${idPago}`;
    const reversed = history.filter(row => row.tipo === 'REVERSA').reduce((sum, row) => sum + row.monto, 0);
    if (reversal) {
      if (reversed + e.monto > payment.monto.toNumber() ||
          (e.estado_webpay !== 'PARTIALLY_NULLIFIED' && reversed + e.monto !== payment.monto.toNumber())) throw conflict();
    } else if (history.some(row => row.tipo === 'CONFIRMACION') || !payment.monto.eq(e.monto)) throw conflict();

    const scope = { idEmpresa, idCliente, idFactura, idContrato: contract.idContrato };
    const coverage = await webpayCoverage(tx, scope, invoice);
    const amount = payment.monto.toNumber(), date = payment.fechaPago.toISOString();
    const order = payment.codigoTransaccion, authorization = payment.codigoAutorizacion;
    const ready = issuer.getReadiness(idEmpresa);
    const sandboxReady = ready.environment === 'sandbox' && ready.canIssue;
    const portalRoute = log?.accion === 'REGISTRAR_PAGO_G2' ||
      typeof target.idCuota === 'number' || typeof target.idConvenio === 'number';
    const rule = pilotRules()[idEmpresa];
    const decision = reversal || reversed ? 'REVIEW_REVERSAL' : previewWebpayTax({
      source: log?.accion === 'REGISTRAR_PAGO_G2'
        ? { route: 'G2', body: { id_empresa: idEmpresa, id_factura: idFactura, monto: amount, fecha_pago: date,
            pasarela: payment.pasarela, codigo_transaccion: order, codigo_autorizacion: authorization } }
        : { route: 'BILLING', sessionCompany: idEmpresa, body: { idFactura, monto: amount, fechaPago: date,
            pasarela: payment.pasarela, codigoTransaccion: order, codigoAutorizacion: authorization,
            idCuota: typeof target.idCuota === 'number' ? target.idCuota : undefined,
            idConvenio: typeof target.idConvenio === 'number' ? target.idConvenio : undefined } },
      verifiedPortal: portalRoute, voucherVerified: false,
      confirmation: { status: e.estado_webpay, responseCode: e.codigo_respuesta, date: e.fecha_pago,
        order: e.codigo_transaccion, authorization: e.codigo_autorizacion, amount: e.monto },
      payment: { idPago, idCliente, idFactura, codigoTransaccion: order, codigoAutorizacion: authorization,
        monto: amount, fechaPago: payment.fechaPago, pasarela: payment.pasarela },
      invoice: { idEmpresa, idCliente, idFactura, total: Number(invoice.monto), tipoDocumento: invoice.tipoDocumento },
      coverage: coverage.state === 'NONE' && invoice._count.pagos !== 1 ? 'UNKNOWN' : coverage.state,
      // A change of policy cannot retroactively authorize a previously registered payment.
      approvedRule: rule && audit.webpayRule === rule ? { idEmpresa, mode: rule } : null,
      fiscalDataReady: Boolean(customer.rut && validateRut(customer.rut).valid && customer.nombreCompleto?.trim()
        && (mode === 'simulate' || sandboxReady)),
    });
    if (decision === 'REVIEW_MISMATCH' || decision === 'NOT_APPROVED') throw conflict();
    await tx.$executeRaw`INSERT INTO g8_webpay.evento
      (id_empresa,id_evento,id_pago,id_factura,id_cliente,huella,tipo,monto,fecha,estado_webpay,ambiente,decision,id_documento,id_intencion)
      VALUES (${idEmpresa},${e.id_evento},${idPago},${idFactura},${idCliente},${hash},${e.tipo},${e.monto},
        ${new Date(e.fecha_reversa ?? e.fecha_pago)},${e.estado_webpay},${enrolled},${decision},
        ${coverage.idDocumento ?? null},${coverage.idIntencion ?? null}::uuid)`;
    if (decision === 'RECEIPT_CANDIDATE' && mode === 'sandbox') {
      if (!issuer.enqueuePayment || !sandboxReady) throw new ServiceUnavailableException('Emisor de pruebas no disponible');
      await issuer.enqueuePayment(tx, { idEmpresa, idFactura, idPago, idCliente, monto: payment.monto.toFixed(2),
        periodoMes: invoice.periodoMes, periodoAnio: invoice.periodoAnio, fechaLimitePago: invoice.fechaLimitePago,
        tipoDocumento: invoice.tipoDocumento, folioExterno: invoice.folioExterno, webpaySandbox: true,
        receiver: { rut: customer.rut ?? '', name: customer.nombreCompleto, giro: '', address: contract.direccionInstalacion ?? '',
          comuna: contract.comunaInstalacion ?? '', city: contract.ciudadInstalacion ?? '', email: null } });
    }
    return result(decision, false, enrolled);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
