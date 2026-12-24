import { previewWebpayTax, WebpayPreview } from './webpay-reconciliation';

function example(amount = 19990, idPago = 10): WebpayPreview {
  const date = '2026-11-30T23:45:00-03:00';
  const order = 'QA-' + idPago;
  return {
    source: { route: 'G2', body: {
      id_empresa: 1, id_factura: 4, monto: amount, fecha_pago: date,
      codigo_autorizacion: 'ABC', codigo_transaccion: order, pasarela: 'webpay',
    } },
    verifiedPortal: true,
    confirmation: { status: 'AUTHORIZED', responseCode: 0, order, authorization: 'ABC',
      date: '2026-12-01T02:45:00Z', amount },
    invoice: { idEmpresa: 1, idFactura: 4, idCliente: 40, total: 19990, tipoDocumento: 'boleta' },
    payment: { idPago, idFactura: 4, idCliente: 40, monto: amount, fechaPago: new Date(date),
      codigoTransaccion: order, codigoAutorizacion: 'ABC', pasarela: 'webpay' },
    coverage: 'NONE', approvedRule: { idEmpresa: 1, mode: 'RECEIPT_ON_FULL_PAYMENT' },
    fiscalDataReady: true, voucherVerified: false,
  };
}

function agreement(amount: number, idPago: number, destination: { idCuota: number } | { idConvenio: number }) {
  const input = example(amount, idPago);
  const p = input.payment;
  input.source = { route: 'BILLING', sessionCompany: 1, body: {
    idFactura: p.idFactura, monto: amount, pasarela: p.pasarela, fechaPago: p.fechaPago.toISOString(),
    codigoAutorizacion: p.codigoAutorizacion, codigoTransaccion: p.codigoTransaccion, ...destination,
  } };
  return input;
}

describe('SC-278 · simulación tributaria sin despacho', () => {
  it('acepta una mensualidad completa con fechas equivalentes y regla aprobada', () => {
    expect(previewWebpayTax(example())).toBe('RECEIPT_CANDIDATE');
  });

  it('deja fuera los demás medios de pago', () => {
    const input = example();
    input.source.body.pasarela = 'transferencia';
    expect(previewWebpayTax(input)).toBe('OUT_OF_SCOPE');
  });

  it('no confía en el nombre de pasarela de un pago manual', () => {
    const input = agreement(19990, 10, { idConvenio: 2 });
    input.verifiedPortal = false;
    expect(previewWebpayTax(input)).toBe('REVIEW_ORIGIN');
  });

  it.each(['FAILED', 'INITIALIZED', 'UNKNOWN'])('no propone emitir para estado %s', status => {
    const input = example();
    input.confirmation.status = status;
    expect(previewWebpayTax(input)).toBe('NOT_APPROVED');
  });

  it('requiere código cero incluso para AUTHORIZED', () => {
    const input = example();
    input.confirmation.responseCode = -1;
    expect(previewWebpayTax(input)).toBe('NOT_APPROVED');
  });

  it.each(['REVERSED', 'NULLIFIED', 'PARTIALLY_NULLIFIED'])('deriva %s con y sin documento', status => {
    const input = example();
    input.confirmation.status = status;
    expect(previewWebpayTax(input)).toBe('REVIEW_REVERSAL');
    input.coverage = 'DOCUMENTED';
    expect(previewWebpayTax(input)).toBe('REVIEW_REVERSAL');
  });

  it.each([
    { idCliente: 7 }, { idFactura: 8 }, { monto: 9995 }, { codigoTransaccion: 'OTRA' },
    { codigoAutorizacion: 'OTRO' }, { fechaPago: new Date(0) }, { pasarela: 'caja' },
  ])('detecta diferencias con el registro local %j', change => {
    const input = example();
    Object.assign(input.payment, change);
    expect(previewWebpayTax(input)).toBe('REVIEW_MISMATCH');
  });

  it.each([example(), agreement(9995, 11, { idCuota: 3 })])('verifica la empresa de ambas rutas', input => {
    input.invoice.idEmpresa = 2;
    expect(previewWebpayTax(input)).toBe('REVIEW_MISMATCH');
  });

  it('rechaza una cuota con un código de autorización ausente', () => {
    const input = agreement(9995, 11, { idCuota: 3 });
    if (input.source.route === 'BILLING') delete input.source.body.codigoAutorizacion;
    expect(previewWebpayTax(input)).toBe('REVIEW_MISMATCH');
  });

  it.each([0, -1, 123.5, 20000])('no propone emitir para importe %s', amount => {
    expect(previewWebpayTax(example(amount))).toBe('REVIEW_MISMATCH');
  });

  it('dos cuotas distintas de la misma venta remiten al respaldo previo, sin otra emisión', () => {
    const parts = [agreement(9995, 10, { idCuota: 3 }), agreement(9995, 11, { idCuota: 4 })];
    for (const part of parts) {
      expect(previewWebpayTax(part)).toBe('REVIEW_INSTALLMENTS');
      part.coverage = 'DOCUMENTED';
      expect(previewWebpayTax(part)).toBe('LINK_EXISTING');
    }
    expect(previewWebpayTax(example(9995))).toBe('REVIEW_INSTALLMENTS');
    expect(previewWebpayTax(agreement(19990, 12, { idConvenio: 2 }))).toBe('REVIEW_INSTALLMENTS');
  });

  it.each(['UNCERTAIN', 'IN_FLIGHT'] as const)('no sugiere reemitir cuando hay un intento %s', coverage => {
    expect(previewWebpayTax({ ...example(), coverage })).toBe('RECONCILE_PROVIDER');
  });

  it('exige historial conocido y regla propia del emisor', () => {
    const input = example();
    expect(previewWebpayTax({ ...input, coverage: 'UNKNOWN' })).toBe('REVIEW_HISTORY');
    expect(previewWebpayTax({ ...input, approvedRule: null })).toBe('REVIEW_POLICY');
    input.approvedRule = { idEmpresa: 2, mode: 'RECEIPT_ON_FULL_PAYMENT' };
    expect(previewWebpayTax(input)).toBe('REVIEW_POLICY');
    input.approvedRule = { idEmpresa: 1, mode: 'PERIODIC' };
    expect(previewWebpayTax(input)).toBe('REVIEW_PERIOD');
  });

  it('no usa el PDF del Portal como evidencia tributaria del operador', () => {
    const input = example();
    input.approvedRule = { idEmpresa: 1, mode: 'VOUCHER' };
    expect(previewWebpayTax(input)).toBe('REVIEW_VOUCHER');
    input.voucherVerified = true;
    expect(previewWebpayTax(input)).toBe('LINK_VOUCHER');
  });

  it('separa facturas de boletas y exige información fiscal completa', () => {
    const input = example();
    expect(previewWebpayTax({ ...input, fiscalDataReady: false })).toBe('REVIEW_FISCAL_DATA');
    input.invoice.tipoDocumento = 'factura';
    expect(previewWebpayTax(input)).toBe('REVIEW_DOCUMENT_TYPE');
  });
});
