'use strict';
// Compiled CRM only. No external sockets, .env, existing DB, mail or provider.
require('./qa-loopback-only.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/package.json'));
const { PrismaClient } = backend('@prisma/client');
const { ConfigService } = backend('@nestjs/config');
const { createCluster, verifyDatabase } = require('./g8-morosidad-qa-isolation.cjs');
const { AuditService } = backend('./dist/audit/audit.service');
const { BillingService } = backend('./dist/billing/billing.service');
const { G2IntegrationService } = backend('./dist/g2-integration/g2-integration.service');
const { receiveWebpayEvent } = backend('./dist/g2-integration/webpay-events');
const { FacturacionClIssuer } = backend('./dist/tax-document-issuance/facturacion-cl.issuer');
const { FacturacionClPaymentConfig } = backend('./dist/tax-document-issuance/facturacion-cl-payment.config');
const { FacturacionClConfigService } = backend('./dist/tax-document-issuance/facturacion-cl-config.service');

let cluster, db, peer, issuer;
async function main() {
  cluster = await createCluster();
  const config = { datasources: { db: { url: cluster.capability.url } } };
  db = new PrismaClient(config);
  peer = new PrismaClient(config);
  await verifyDatabase(db, cluster.capability);
  await verifyDatabase(peer, cluster.capability);
  assert.equal(cluster.sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'").trim(), '0');
  for (const file of ['global/init-global.sql', 'g8/migrations/006_webpay_reconciliation.sql']) {
    cluster.sql(fs.readFileSync(path.join(__dirname, '../db', file), 'utf8'));
  }
  const { idEmpresa } = await db.empresa.create({ data: { nombre: 'SC278 QA' } });
  const { idUsuario } = await db.usuario.create({ data: { idEmpresa, nombreCompleto: 'QA', activo: true,
    email: 'qa@example.invalid', passwordHash: 'DISABLED' } });
  const user = { idUsuario, idEmpresa, roles: ['Comercial'] };
  const { idPlan } = await db.plan.create({ data: { idEmpresa, nombreComercial: 'QA', tipoPlan: 'Internet', tipoCliente: 'Residencial', precioMensual: 19990 } });
  const { idCliente } = await db.cliente.create({ data: { idEmpresa, nombreCompleto: 'QA LOCAL', rut: '66666666-6', estado: 'Activo' } });
  const { idContrato } = await db.contrato.create({ data: { idEmpresa, idCliente, idPlan, estado: 'Activo',
    fechaInicio: new Date('2026-01-01'), diaVencimiento: 10, direccionInstalacion: 'QA', comunaInstalacion: 'QA', ciudadInstalacion: 'QA' } });
  const env = new ConfigService({ FACTURACION_CL_INTEGRATION_ENABLED: 'true', FACTURACION_CL_PRODUCTION_ENABLED: 'false',
    FACTURACION_CL_COMPANIES: JSON.stringify([{ idEmpresa, alias: 'QA', environment: 'sandbox', enabled: true }]),
    FACTURACION_CL_PROFILES: JSON.stringify([{ idEmpresa, approved: true, issuerRut: '66666666-6', defaultDocumentType: 'BOLETA',
      receipt: { tipoDte: 39, encoding: 'utf8', serviceIndicator: 3 } }]),
    FACTURACION_CL_QA_SANDBOX_CREDENTIALS: JSON.stringify({ usuario: 'FAKE', rut: '66666666-6', clave: 'FAKE' }) });
  const audit = new AuditService(db);
  const pilot = mode => { process.env.G8_WEBPAY_PILOT = JSON.stringify({ [idEmpresa]: mode }); };
  const policy = rule => { process.env.G8_WEBPAY_RULES = JSON.stringify({ [idEmpresa]: rule }); };
  policy('RECEIPT_ON_FULL_PAYMENT');
  pilot('simulate');
  let sends = 0, uncertain = false, pdfReady = false, fakeFolio = '998';
  const localFetch = global.fetch;
  global.fetch = async url => {
    if (url.endsWith('/login')) return { ok: true, status: 200, json: async () => ({ token: 'FAKE_LOCAL_TOKEN' }) };
    assert.equal(new URL(url).pathname, '/wsds/procesar');
    sends++;
    if (uncertain) throw new Error('SIMULATED_PROVIDER_TIMEOUT');
    return { ok: true, status: 200, json: async () => ({ WSPLANO: { Resultado: 'True', Detalle: {
      Documento: { Resultado: 'True', Folio: fakeFolio, TipoDte: '39' } } } }) };
  };
  issuer = new FacturacionClIssuer(db, new FacturacionClPaymentConfig(env, new FacturacionClConfigService(env)), {}, audit);
  issuer.artifacts.getLink = async () => 'https://www.facturacion.cl/plano/descargar.php?FAKE';
  issuer.artifacts.downloadPdf = async () => {
    if (!pdfReady) throw new Error('SIMULATED_PDF_DELAY');
    return Buffer.from('%PDF-FAKE');
  };
  await issuer.onModuleInit();
  issuer.onModuleDestroy(); // Explicitly exercise the local outbox without starting the worker.
  const billing = new BillingService(db, audit, env, issuer);
  const portal = new G2IntegrationService(db, {}, billing, audit);
  let sequence = 0;
  async function invoice() {
    const period = sequence++;
    return (await db.factura.create({ data: { idContrato, periodoMes: period % 12 + 1, periodoAnio: 2026 + Math.floor(period / 12),
      monto: 19990, tipoDocumento: 'boleta', fechaLimitePago: new Date('2026-12-10'), estado: 'Pendiente' } })).idFactura;
  }
  async function pay(idFactura, idCuota, monto = idCuota ? 9995 : 19990) {
    const dto = { idFactura, monto, pasarela: 'webpay', fechaPago: '2026-12-01T15:00:00Z',
      codigoAutorizacion: 'QA', codigoTransaccion: 'QA-' + idFactura + '-' + (idCuota || 0) };
    const register = () => idCuota ? billing.registerPayment({ ...dto, idCuota }, user) : billing.registerIntegrationPayment(dto, idEmpresa);
    const { payment } = await register();
    assert.equal((await register()).duplicate, true);
    assert.equal(await db.taxPaymentJob.count({ where: { idFactura } }), 0);
    return { id_empresa: idEmpresa, id_pago: payment.idPago, id_factura: idFactura, tipo: 'CONFIRMACION',
      id_evento: 'c-' + payment.idPago, monto: dto.monto, codigo_autorizacion: 'QA', codigo_transaccion: dto.codigoTransaccion,
      fecha_pago: dto.fechaPago, estado_webpay: 'AUTHORIZED', codigo_respuesta: 0 };
  }
  const send = (event, client = db) => receiveWebpayEvent(client, issuer, event.id_pago, event);
  const reversal = (event, amount, id) => ({ ...event, tipo: 'REVERSA', id_evento: 'r-' + id, monto: amount,
    estado_webpay: amount === event.monto ? 'REVERSED' : 'PARTIALLY_NULLIFIED', fecha_reversa: '2026-12-02T15:00:00Z' });
  const manualInvoice = await invoice();
  const manualPayment = await billing.registerPayment({ idFactura:manualInvoice, monto:19990, pasarela:'webpay',
    fechaPago:'2026-12-01T15:00:00Z', codigoAutorizacion:'QA', codigoTransaccion:'operator' }, user);
  const first = await pay(await invoice());
  assert.equal((await send({ ...first, id_factura:manualInvoice, id_pago:manualPayment.payment.idPago,
    codigo_transaccion:'operator', id_evento:'manual' })).data.decision,'REVIEW_ORIGIN');
  const pending = await portal.paymentTaxDocument(first.id_pago, idEmpresa);
  assert.equal(pending.data.estado, 'PENDIENTE');
  assert.equal(pending.data.motivo, null);
  assert.equal((await issuer.paymentState(first.id_pago,user)).webpay.decision, 'WAITING_CONFIRMATION');
  await assert.rejects(issuer.assertPaymentAccess(first.id_pago,{...user,idEmpresa:idEmpresa+1,roles:['Administrador']}),
    err => err.getStatus() === 404);
  console.log('PASS pending confirmation and manual gateway label');
  const conflict = err => err.getStatus() === 409;
  await assert.rejects(send({ ...first, monto: 1 }), conflict);
  await assert.rejects(send({ ...first, codigo_autorizacion: 'bad' }), conflict);
  const replies = await Promise.all([send(first), send(first, peer)]);
  assert.deepEqual(replies.map(r => r.data.duplicado).sort(), [false, true]);
  assert.equal(replies[0].data.decision, 'RECEIPT_CANDIDATE');
  await assert.rejects(send({ ...first, monto: 2 }), conflict);
  await assert.rejects(send({ ...first, id_evento: 'other' }), conflict);
  assert.equal(await db.taxPaymentJob.count(), 0);
  console.log('PASS concurrent confirmation, conflicting replay and simulation without dispatch');

  const idFactura = await invoice();
  const agreement = await db.convenioPago.create({ data: { idEmpresa, idCliente, idContrato, idFactura, montoComprometido: 19990,
    cantidadCuotas: 2, condiciones: 'QA', fechaInicio: new Date('2026-11-01'), estado: 'APROBADO', idUsuarioResponsable: idUsuario,
    cuotas: { create: [1,2].map(numero => ({ numero, monto: 9995, fechaVencimiento: new Date('2026-12-10') })) } },
    include: { cuotas: { orderBy: { numero: 'asc' } } } });
  const manual = async (idFactura, folio) => db.documentoTributarioExterno.create({ data: { idEmpresa, idCliente, idContrato,
    idFactura, tipoDocumento: 'BOLETA', folioONumero: folio, folioNormalizado: folio, emisorProveedor: 'QA', emisorNormalizado: 'QA',
    fechaEmision: new Date('2026-11-10'), montoTotal: 19990, idUsuarioRegistro: idUsuario } });
  const prior = await manual(idFactura, '987');
  for (const quota of agreement.cuotas) {
    const e = await pay(idFactura, quota.idCuota);
    assert.equal((await send(e)).data.decision, 'LINK_EXISTING');
    assert.equal((await portal.paymentTaxDocument(e.id_pago, idEmpresa)).data.folio, '987');
    assert.equal((await issuer.paymentState(e.id_pago, user)).webpay.manual.folioONumero, '987');
    await assert.rejects(portal.paymentTaxDocument(e.id_pago, idEmpresa + 1), err => err.getStatus() === 404);
  }
  assert.equal(await db.operacionImputacionCuota.count({ where: { idFactura } }), 2);
  await db.documentoTributarioExterno.update({ where: { idDocumento: prior.idDocumento }, data: { estado: 'ANULADO' } });
  const quotaPayment = await db.pago.findFirst({ where: { idFactura } });
  assert.equal((await portal.paymentTaxDocument(quotaPayment.idPago, idEmpresa)).data.folio, null);
  console.log('PASS two installments, one existing receipt, company isolation, cancelled document');

  pilot('sandbox');
  assert.equal((await send(first)).data.ambiente, 'simulate');
  const early = await pay(await invoice());
  await send(reversal(early, 5000, 1));
  assert.equal((await send(early)).data.decision, 'REVIEW_REVERSAL');
  assert.equal((await send(reversal(early, 5000, 1))).data.duplicado, true);
  await send(reversal(early, 14990, 2));
  await assert.rejects(send(reversal(early, 1, 3)), conflict);
  assert.equal(await db.taxPaymentJob.count(), 0);
  console.log('PASS out-of-order partial reversals, cumulative limit, no new debt or job');

  for (const [rule,expected] of [[undefined,'REVIEW_POLICY'],['PERIODIC','REVIEW_PERIOD'],['VOUCHER','REVIEW_VOUCHER']]) {
    policy(rule);
    const event = await pay(await invoice());
    assert.equal((await send(event)).data.decision,expected);
    assert.equal((await issuer.paymentState(event.id_pago,user)).webpay.decision,expected);
    assert.equal(await db.pago.count({where:{idFactura:event.id_factura}}),1);
  }
  const beforeChange = await pay(await invoice());
  policy('RECEIPT_ON_FULL_PAYMENT');
  assert.equal((await send(beforeChange)).data.decision,'REVIEW_POLICY');
  assert.equal(await db.taxPaymentJob.count(),0);
  assert.equal(sends,0);
  console.log('PASS no policy, periodic, unverified voucher and changed rule preserve payments without issuing');

  for (const scenario of ['reversal', 'manual', 'policy', 'normal']) {
    const e = await pay(await invoice());
    assert.equal((await send(e)).data.decision, 'RECEIPT_CANDIDATE');
    const job = await db.taxPaymentJob.findUniqueOrThrow({ where: { idPago: e.id_pago } });
    assert.equal(job.estado, 'PENDIENTE', job.ultimoError);
    assert.equal(job.ambiente, 'sandbox');
    assert.equal(job.email, null);
    const intent = await issuer.intents.prepare(issuer.intentInput(job));
    const claim = require('node:crypto').randomUUID();
    assert.equal(await issuer.store.claim(intent, claim), true);
    if (scenario === 'reversal') await send(reversal(e, 19990, 4));
    if (scenario === 'manual') await manual(e.id_factura, '988');
    if (scenario === 'policy') policy('PERIODIC');
    assert.equal(await issuer.store.beginDispatch(intent, claim), scenario === 'normal');
    policy('RECEIPT_ON_FULL_PAYMENT');
    if (scenario === 'normal') {
      await issuer.store.finish(intent, claim, { estado: 'GENERADO', folio: '999' });
      assert.equal((await portal.paymentTaxDocument(e.id_pago, idEmpresa)).data.folio, null);
      await send(reversal(e, 19990, 5));
      const state = await issuer.paymentState(e.id_pago, user);
      assert.equal(state.webpay.decision, 'REVIEW_REVERSAL');
      assert.equal(state.intention.folio, '999');
    }
    console.log('PASS sandbox gate ' + scenario);
  }

  const good = await pay(await invoice());
  await send(good);
  assert.equal((await issuer.processPayment(good.id_pago)).state, 'GENERADO');
  const before = await issuer.paymentState(good.id_pago, user);
  assert.equal(before.intention.artefactoEstado, 'FALLIDO');
  assert.equal(before.intention.folio, '998');
  pdfReady = true;
  const after = await issuer.recoverArtifacts(good.id_pago, user);
  assert.equal(after.intention.artefactoEstado, 'DISPONIBLE');
  assert.equal(after.intention.emailEstado, 'SIMULADO');
  assert.equal((await portal.paymentTaxDocument(good.id_pago, idEmpresa)).data.folio, null);
  assert.equal(sends, 1);
  const partial = reversal(good, 4000, 6);
  await send(partial);
  assert.equal((await send(partial)).data.duplicado,true);
  const reviewed = await issuer.paymentState(good.id_pago,user);
  assert.equal(reviewed.webpay.decision,'REVIEW_REVERSAL');
  assert.equal(reviewed.intention.folio,'998');
  assert.equal(sends,1);
  console.log('PASS simulated provider, same folio after PDF recovery and partial reversal, no real email');

  uncertain = true;
  const delayed = await pay(await invoice());
  await send(delayed);
  for (let i=0; i<2; i++) assert.equal((await issuer.processPayment(delayed.id_pago)).state, 'RESULTADO_INDETERMINADO');
  assert.equal(sends, 2);
  assert.equal(await db.pago.count({where:{idFactura: delayed.id_factura}}), 1);
  console.log('PASS simulated provider timeout, no second emission or payment');

  // A historical transfer plus Webpay complete one invoice. A second receipt must never be inferred.
  const mixed = await invoice();
  await db.pago.create({ data: { idFactura:mixed, idCliente, monto:9995, pasarela:'Transferencia',
    fechaPago:new Date('2026-11-25'), codigoTransaccion:'QA-TRANSFER' } });
  const remainder = await pay(mixed, undefined, 9995);
  assert.equal((await send(remainder)).data.decision, 'REVIEW_HISTORY');
  assert.equal((await send(remainder,peer)).data.duplicado,true);
  assert.equal(await db.pago.count({where:{idFactura:mixed}}),2);
  assert.equal(await db.taxPaymentJob.count({where:{idFactura:mixed}}),0);
  assert.equal(sends,2);
  console.log('PASS historical transfer and Webpay share a balance, no duplicate receipt');

  // Non-Webpay channels and a non-enrolled company continue through the legacy issuer.
  let calls = 0;
  const legacy = new BillingService(db, audit, env, { enqueuePayment: async () => { calls++; }, processPayment: async () => { calls++; } });
  await legacy.registerPayment({ idFactura: await invoice(), monto:19990, pasarela:'Transferencia' }, user);
  process.env.G8_WEBPAY_PILOT = JSON.stringify({ [idEmpresa + 1]: 'simulate' });
  await legacy.registerIntegrationPayment({ idFactura:await invoice(), monto:19990, pasarela:'webpay', fechaPago:first.fecha_pago,
    codigoTransaccion:'other',codigoAutorizacion:'QA' }, idEmpresa);
  assert.equal(calls,4);
  console.log('PASS unrelated payment channel and company keep legacy behavior');

  if (process.env.SC278_PORTAL_DIR) {
    uncertain = false;
    fakeFolio = '997';
    pilot('sandbox');
    await require('./sc278-portal-qa.cjs')({ db, cluster, billing, audit, issuer, invoice, manual, localFetch,
      user, idCliente, idEmpresa, idContrato, pilot, providerCalls: () => sends });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  issuer?.onModuleDestroy();
  try { await Promise.all([db?.$disconnect(), peer?.$disconnect()]); } finally { cluster?.stop(); }
});
