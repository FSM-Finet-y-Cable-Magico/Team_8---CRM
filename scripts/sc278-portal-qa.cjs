'use strict';
// Only called from sc278-webpay-postgresql-qa.cjs after verifying the ephemeral DB.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/package.json'));
const { Test } = backend('@nestjs/testing');
const { ConfigService } = backend('@nestjs/config');
const { ValidationPipe } = backend('@nestjs/common');
const { G2IntegrationController } = backend('./dist/g2-integration/g2-integration.controller');
const { G2IntegrationService } = backend('./dist/g2-integration/g2-integration.service');
const { BillingReadService } = backend('./dist/billing/billing-read.service');
const { WebpayEventsController } = backend('./dist/g2-integration/webpay-events.controller');
const { PrismaService } = backend('./dist/prisma/prisma.service');
const { TAX_DOCUMENT_ISSUER } = backend('./dist/tax-document-issuance/tax-document-issuer.types');
const { IntegrationApiKeyGuard } = backend('./dist/integration-auth/integration-api-key.guard');

module.exports = async function run({ db, cluster, billing, audit, issuer, invoice, manual, user,
  idCliente, idEmpresa, idContrato, pilot, providerCalls, localFetch }) {
  const g2 = name => import(pathToFileURL(path.resolve(process.env.SC278_PORTAL_DIR, 'dist/src', name + '.js')).href);
  const { G8IntegracionService } = await g2('common/g8/g8-integracion.service');
  const { AvisoPagoService } = await g2('pagos/aviso-pago.service');
  const { ComprobantePagoService } = await g2('common/comprobantes/comprobante-pago.service');
  const { DocumentoTributarioService } = await g2('portal/documento-tributario.service');
  const { PrismaService: PortalDb } = await g2('prisma/prisma.service');
  const key = randomUUID();
  const config = new ConfigService({ G8_INTEGRATION_API_KEYS: JSON.stringify([{ group:'G2', keyId:'qa',
    active:true, companies:[idEmpresa], sha256:createHash('sha256').update(key).digest('hex') }]) });
  const service = new G2IntegrationService(db, new BillingReadService(db), billing, audit);
  const mod = await Test.createTestingModule({ controllers:[WebpayEventsController, G2IntegrationController],
    providers:[IntegrationApiKeyGuard, {provide:ConfigService,useValue:config}, {provide:PrismaService,useValue:db},
      {provide:G2IntegrationService,useValue:service}, {provide:TAX_DOCUMENT_ISSUER,useValue:issuer}] }).compile();
  const app = mod.createNestApplication();
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist:true, transform:true, forbidNonWhitelisted:true }));
  let offline = false;
  app.use((req, res, next) => offline && req.path.endsWith('/events') ? res.sendStatus(503) : next());
  const provider = global.fetch;
  const saved = process.env.DATABASE_URL;
  let client;
  try {
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    global.fetch = (url, ...args) => new URL(url).origin === base
      ? localFetch(url, ...args) : provider(url, ...args);
    process.env.DATABASE_URL = cluster.capability.url;
    client = new PortalDb();
    const portal = new G8IntegracionService(new ConfigService({ INTEGRACION_G8_API_URL:base, INTEGRACION_G8_API_KEY:key }));
    const notices = new AvisoPagoService(client, portal);
    const receipts = new ComprobantePagoService(client);
    const docs = new DocumentoTributarioService(client, portal);
    const session = {id_cliente:idCliente, id_empresa:idEmpresa};
    const before = providerCalls();
    const input = (idFactura, monto = 19990) => ({ idFactura, idEmpresa, requestId:randomUUID(), monto,
      fechaPago:'2026-12-10T14:35:06.123Z', codigoAutorizacion:'123456', codigoTransaccion:randomUUID(), pasarela:'webpay' });
    const payment = input(await invoice());
    const { idPago, duplicado } = await portal.registrarPago(payment);
    assert.equal(duplicado, false);
    const denied = err => err.getStatus() === 404;
    await assert.rejects(issuer.receiptPdf(idPago,user), denied);
    const pdf = await receipts.delCliente(idCliente, idPago);
    assert.ok(pdf.archivo.length > 100);
    assert.deepEqual(await issuer.receiptPdf(idPago, user), pdf.archivo);
    assert.equal((await issuer.paymentState(idPago,user)).receipt, true);
    const meta = await service.paymentReceipt(idPago,idEmpresa);
    assert.equal(meta.disponible, true);
    assert.equal(meta.redirect_url, undefined);
    assert.deepEqual(await portal.registrarPago(payment), {idPago, duplicado:true});
    await assert.rejects(issuer.receiptPdf(idPago,{...user,roles:['Terreno']}),err=>err.getStatus()===403);
    await assert.rejects(issuer.receiptPdf(idPago,{...user,idEmpresa:idEmpresa+1}),denied);
    await assert.rejects(docs.consultar({...session,id_cliente:idCliente+1},idPago),denied);
    await assert.rejects(docs.consultar({...session,id_empresa:idEmpresa+1},idPago),denied);
    console.log('PASS Portal PDF identical in CRM, repeated payment, customer and company isolation');
    offline = true;
    await notices.confirmar(payment, idPago);
    const logs = () => db.logAuditoria.findMany({where:{idEntidadAfectada:idPago,entidadAfectada:'pago',
      accion:{startsWith:'AVISO_PAGO_'}},orderBy:{idLog:'asc'}});
    assert.deepEqual((await logs()).map(l=>l.accion), ['AVISO_PAGO_PENDIENTE']);
    assert.equal((await issuer.paymentState(idPago,user)).webpay.decision,'WAITING_CONFIRMATION');
    offline = false;
    await notices.reintentar();
    await notices.confirmar(payment, idPago);
    assert.deepEqual((await logs()).map(l=>l.valorNuevo.resultado),[undefined,'RECIBIDO']);
    assert.equal((await issuer.paymentState(idPago,user)).webpay.decision,'RECEIPT_CANDIDATE');
    assert.equal((await issuer.processPayment(idPago)).state,'GENERADO');
    const state = await issuer.paymentState(idPago,user);
    assert.equal(state.intention.folio,'997');
    assert.equal((await docs.consultar(session,idPago)).folio,null);
    assert.equal(await db.pago.count({where:{idFactura:payment.idFactura}}),1);
    assert.equal(providerCalls(),before+1);
    console.log('PASS Portal 503, retry, one payment, one simulated DTE, sandbox folio hidden');
    pilot('simulate');
    const makeAgreement = idFactura => db.convenioPago.create({data:{idEmpresa,idCliente,idContrato,idFactura,montoComprometido:19990,
      cantidadCuotas:2,condiciones:'QA',fechaInicio:new Date('2026-11-01'),estado:'APROBADO',idUsuarioResponsable:user.idUsuario,
      cuotas:{create:[1,2].map(numero=>({numero,monto:9995,fechaVencimiento:new Date('2026-12-10')}))}},
      include:{cuotas:{orderBy:{numero:'asc'}}}});
    const idFactura = await invoice();
    const agreement = await makeAgreement(idFactura);
    await manual(idFactura,'975');
    for (const cuota of agreement.cuotas) {
      const p = input(idFactura,9995);
      const {payment: row} = await billing.registerPayment({...p,idCuota:cuota.idCuota},user);
      await notices.confirmar(p,row.idPago);
      assert.equal((await docs.consultar(session,row.idPago)).folio,'975');
      assert.deepEqual((await receipts.delCliente(idCliente,row.idPago)).archivo,await issuer.receiptPdf(row.idPago,user));
    }
    assert.equal(providerCalls(),before+1);
    console.log('PASS two CRM installments, Portal notices, separate receipts, shared existing folio');
    const full = input(await invoice());
    const {idConvenio} = await makeAgreement(full.idFactura);
    const {payment: settled} = await billing.registerPayment({...full,idConvenio},user);
    await notices.confirmar(full,settled.idPago);
    const info = await issuer.paymentState(settled.idPago,user);
    assert.equal(info.webpay.decision,'REVIEW_INSTALLMENTS');
    assert.equal(info.job,null);
    assert.equal(await db.pago.count({where:{idFactura:full.idFactura}}),1);
    assert.equal(providerCalls(),before+1);
    console.log('PASS full agreement, one payment and no automatic issuance pending policy');
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
    global.fetch = provider;
    try { await client?.$disconnect(); } finally { await app.close(); }
  }
};
