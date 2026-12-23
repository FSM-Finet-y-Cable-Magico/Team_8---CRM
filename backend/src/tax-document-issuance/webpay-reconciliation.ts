import type { RegisterPaymentDto } from '../billing/dto/register-payment.dto';
import type { G2ConfirmedPaymentDto } from '../g2-integration/g2-integration.dto';

// SC-278 · Preview only. These are trusted server-side observations, not a new HTTP DTO.
type PortalPayment =
  | { route: 'G2'; body: G2ConfirmedPaymentDto }
  | { route: 'BILLING'; sessionCompany: number; body: RegisterPaymentDto };

type WebpayConfirmation = {
  status: string;
  responseCode: number | null;
  order: string;
  authorization: string;
  date: string;
  amount: number;
};

export interface WebpayPreview {
  source: PortalPayment;
  verifiedPortal: boolean;
  confirmation: WebpayConfirmation;
  // Same invoice and client that Billing used to register this payment. Amounts in CLP.
  invoice: { idEmpresa: number; idFactura: number; idCliente: number; total: number; tipoDocumento: string | null };
  payment: {
    idPago: number; idCliente: number; idFactura: number; codigoTransaccion: string; codigoAutorizacion: string;
    monto: number; fechaPago: Date; pasarela: string;
  };
  // Includes existing automatic and manual documents, other channels and legacy records.
  coverage: 'UNKNOWN' | 'NONE' | 'IN_FLIGHT' | 'UNCERTAIN' | 'DOCUMENTED';
  approvedRule: { idEmpresa: number; mode: 'VOUCHER' | 'RECEIPT_ON_FULL_PAYMENT' | 'PERIODIC' } | null;
  voucherVerified: boolean;
  fiscalDataReady: boolean;
}

function normalize(source: PortalPayment) {
  if (source.route === 'G2') {
    const p = source.body;
    return {
      company: p.id_empresa, invoice: p.id_factura, gateway: p.pasarela,
      order: p.codigo_transaccion, authorization: p.codigo_autorizacion,
      amount: p.monto, date: p.fecha_pago, agreement: false,
    };
  }
  const p = source.body;
  return {
    company: source.sessionCompany, invoice: p.idFactura, gateway: p.pasarela,
    order: p.codigoTransaccion, authorization: p.codigoAutorizacion,
    amount: p.monto, date: p.fechaPago,
    agreement: p.idConvenio != null || p.idCuota != null,
  };
}

function isClp(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Preview one already recorded payment. No writes, dispatch, or retry decisions.
 * Only full single-payment sales are eligible for the first simulated pilot.
 */
export function previewWebpayTax(input: WebpayPreview) {
  const { invoice, payment, confirmation, approvedRule, coverage } = input;
  const p = normalize(input.source);
  if (p.gateway.trim().toLowerCase() !== 'webpay') return 'OUT_OF_SCOPE';
  if (!input.verifiedPortal) return 'REVIEW_ORIGIN';

  if (!Number.isSafeInteger(invoice.idEmpresa) || invoice.idEmpresa < 1 ||
      !Number.isSafeInteger(invoice.idFactura) || invoice.idFactura < 1 ||
      !Number.isSafeInteger(invoice.idCliente) || invoice.idCliente < 1 ||
      payment.idCliente !== invoice.idCliente ||
      !Number.isSafeInteger(payment.idPago) || payment.idPago < 1 ||
      p.company !== invoice.idEmpresa || p.invoice !== invoice.idFactura ||
      payment.idFactura !== invoice.idFactura ||
      payment.pasarela.trim().toLowerCase() !== 'webpay' ||
      !p.order?.trim() || p.order.trim() !== confirmation.order ||
      payment.codigoTransaccion !== confirmation.order) return 'REVIEW_MISMATCH';

  if (['REVERSED', 'NULLIFIED', 'PARTIALLY_NULLIFIED'].includes(confirmation.status)) {
    return 'REVIEW_REVERSAL';
  }
  if (confirmation.status !== 'AUTHORIZED' || confirmation.responseCode !== 0) return 'NOT_APPROVED';

  if (!p.authorization?.trim() || p.authorization.trim() !== confirmation.authorization ||
      payment.codigoAutorizacion !== confirmation.authorization ||
      !p.date || Date.parse(p.date) !== Date.parse(confirmation.date) ||
      payment.fechaPago.getTime() !== Date.parse(confirmation.date) ||
      !isClp(p.amount) || p.amount !== confirmation.amount || p.amount !== payment.monto) {
    return 'REVIEW_MISMATCH';
  }

  if (isClp(invoice.total) && payment.monto > invoice.total) return 'REVIEW_MISMATCH';
  if (coverage === 'DOCUMENTED') return 'LINK_EXISTING';
  if (coverage === 'IN_FLIGHT' || coverage === 'UNCERTAIN') return 'RECONCILE_PROVIDER';
  if (coverage !== 'NONE') return 'REVIEW_HISTORY';
  if (!approvedRule || approvedRule.idEmpresa !== invoice.idEmpresa) return 'REVIEW_POLICY';
  if (approvedRule.mode === 'PERIODIC') return 'REVIEW_PERIOD';
  if (invoice.tipoDocumento?.trim().toUpperCase() !== 'BOLETA') return 'REVIEW_DOCUMENT_TYPE';
  if (!isClp(invoice.total)) return 'REVIEW_MISMATCH';
  if (p.agreement || payment.monto < invoice.total) return 'REVIEW_INSTALLMENTS';
  if (approvedRule.mode === 'VOUCHER') return input.voucherVerified ? 'LINK_VOUCHER' : 'REVIEW_VOUCHER';
  if (approvedRule.mode !== 'RECEIPT_ON_FULL_PAYMENT') return 'REVIEW_POLICY';
  return input.fiscalDataReady ? 'RECEIPT_CANDIDATE' : 'REVIEW_FISCAL_DATA';
}
