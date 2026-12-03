'use strict';
// Real PostgreSQL in a new, verified loopback cluster. No .env, existing database,
// Webpay, mail, tax provider or VPS is used by this acceptance run.
require('./qa-loopback-only.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { PrismaClient, Prisma } = require('@prisma/client');
const { ConfigService } = require('@nestjs/config');
const { createCluster, verifyDatabase } = require('./g8-morosidad-qa-isolation.cjs');
const { AuditService } = require('../backend/dist/audit/audit.service');
const { BillingService } = require('../backend/dist/billing/billing.service');
const { InstallmentAllocationService } = require('../backend/dist/commercial/installment-allocation.service');
const { invoiceBalance } = require('../backend/dist/billing/invoice-balance');

const repo = path.resolve(__dirname, '..');
const report = { status: 'RUNNING', database: 'FRESH_LOOPBACK_ONLY', providers: 'NOT_CALLED', cases: [] };
const reportPath = path.join(repo, 'tmp', 'sc87-payments-postgresql.json');
let cluster, db, peer;
async function check(name, work) {
  await work(); report.cases.push({ name, status: 'PASS' }); console.log('PASS ' + name);
}
async function main() {
  cluster = await createCluster();
  db = new PrismaClient({ datasources: { db: { url: cluster.capability.url } } });
  const identity = await verifyDatabase(db, cluster.capability);
  assert.equal(cluster.sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'").trim(), '0');
  cluster.sql(fs.readFileSync(path.join(repo, 'db/global/init-global.sql'), 'utf8'));
  peer = new PrismaClient({ datasources: { db: { url: cluster.capability.url } } });
  await verifyDatabase(peer, cluster.capability);
  report.runId = cluster.capability.runId; report.postgresql = cluster.version; report.database = identity.db;
  const audit = new AuditService(db);
  const service = new BillingService(db, audit, new ConfigService());
  const allocations = new InstallmentAllocationService(db, audit);
  function overlappingPayments() {
    // Two independent DB connections read the same unpaid invoice before either
    // can insert. Retries pass the barrier and must see the winner's commit.
    let reads = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    const wrap = client => ({ $transaction: (work, options) => client.$transaction(tx => work(new Proxy(tx, {
      get(target, key) {
        if (key !== 'factura') return target[key];
        return { ...target.factura, findUnique: async args => {
          const invoice = await target.factura.findUnique(args);
          if (++reads <= 2) { if (reads === 2) release(); await gate; }
          return invoice;
        } };
      },
    })), options) });
    return [db, peer].map(client => new BillingService(wrap(client), audit, new ConfigService()));
  }
  let serial = 0;
  async function company(name) {
    const row = await db.empresa.create({ data: { nombre: name } });
    const user = await db.usuario.create({ data: { idEmpresa: row.idEmpresa, nombreCompleto: 'Portal QA ' + name,
      email: name.toLowerCase().replace(/\s/g, '-') + '@example.invalid', activo: true,
      passwordHash: 'QA_DISABLED_' + randomBytes(24).toString('hex') } });
    const plan = await db.plan.create({ data: { idEmpresa: row.idEmpresa, nombreComercial: 'QA Internet', tipoPlan: 'Internet', tipoCliente: 'Residencial', precioMensual: 10000 } });
    return { row, plan, user: { idUsuario: user.idUsuario, idEmpresa: row.idEmpresa, nombreCompleto: user.nombreCompleto, email: user.email, roles: ['Comercial'] } };
  }
  async function fixture(company, amount = 10000, quotaAmounts = [3500, 3500]) {
    const customer = await db.cliente.create({ data: { idEmpresa: company.row.idEmpresa, nombreCompleto: 'SC87 QA ' + ++serial, estado: 'Activo' } });
    const contract = await db.contrato.create({ data: { idEmpresa: company.row.idEmpresa, idCliente: customer.idCliente, idPlan: company.plan.idPlan,
      estado: 'Activo', fechaInicio: new Date('2026-01-01'), diaVencimiento: 10 } });
    const invoice = await db.factura.create({ data: { idContrato: contract.idContrato, periodoMes: 12, periodoAnio: 2026,
      monto: amount, fechaLimitePago: new Date('2026-12-10'), estado: 'Pendiente' } });
    const agreement = await db.convenioPago.create({ data: { idEmpresa: company.row.idEmpresa, idCliente: customer.idCliente,
      idContrato: contract.idContrato, idFactura: invoice.idFactura, montoComprometido: quotaAmounts.reduce((a, b) => a + b, 0),
      cantidadCuotas: quotaAmounts.length, condiciones: 'QA local SC87', fechaInicio: new Date('2026-12-01'), estado: 'APROBADO', idUsuarioResponsable: company.user.idUsuario,
      cuotas: { create: quotaAmounts.map((monto, i) => ({ numero: i + 1, monto, fechaVencimiento: new Date(`2026-12-${String(10 + i).padStart(2, '0')}`) })) } }, include: { cuotas: { orderBy: { numero: 'asc' } } } });
    const dto = { idFactura: invoice.idFactura, idConvenio: agreement.idConvenio, monto: amount,
      pasarela: 'Webpay QA', fechaPago: '2026-12-03T15:00:00.000Z', codigoAutorizacion: 'QA_ONLY', codigoTransaccion: `SC87-${serial}-full` };
    return { company, customer, contract, invoice, agreement, dto };
  }
  async function state(f) {
    const invoice = await db.factura.findUniqueOrThrow({ where: { idFactura: f.invoice.idFactura }, include: { pagos: true, prorrogasPago: true } });
    const quotas = await db.cuotaConvenioPago.findMany({ where: { idConvenio: f.agreement.idConvenio }, orderBy: { numero: 'asc' } });
    const ops = await db.operacionImputacionCuota.findMany({ where: { idFactura: invoice.idFactura }, include: { detalles: true } });
    const net = ops.reduce((sum, op) => op.detalles.reduce((s, line) => s.plus(line.monto.mul(op.tipo === 'APLICAR' ? 1 : -1)), sum), new Prisma.Decimal(0));
    return { invoice, balance: invoiceBalance(invoice), quotas, ops, net: net.toNumber() };
  }
  async function unchanged(f, work) {
    const snapshot = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
    const before = snapshot(await state(f));
    await work(); assert.equal(snapshot(await state(f)), before);
  }
  const companies = [await company('Finet QA SC87'), await company('Cable Magico QA SC87')];
  for (const company of companies) {
    const label = company.row.nombre;
    await check(label + ': pago completo con excedente, auditoría y retry sin duplicar', async () => {
      const f = await fixture(company);
      const first = await service.registerPayment(f.dto, company.user);
      const again = await service.registerPayment(f.dto, company.user);
      assert.equal(again.duplicate, true); assert.equal(again.payment.idPago, first.payment.idPago);
      const s = await state(f);
      assert.equal(s.invoice.pagos.length, 1); assert.equal(s.invoice.pagos[0].monto.toNumber(), 10000);
      assert.equal(s.net, 7000); assert.equal(s.balance.saldo, 0); assert.equal(s.invoice.estado, 'Pagada');
      assert.deepEqual(s.quotas.map(q => q.estado), ['PAGADA', 'PAGADA']);
      assert.ok(s.ops.every(op => op.idPago === first.payment.idPago && op.idUsuario === company.user.idUsuario));
      const entry = await db.logAuditoria.findFirstOrThrow({ where: { accion: 'REGISTRAR_PAGO', idEntidadAfectada: first.payment.idPago } });
      assert.equal(entry.idUsuario, company.user.idUsuario); assert.match(entry.valorNuevo.pagoRequestHash, /^v1:[a-f0-9]{64}$/);
      for (const changes of [{ monto: 9999 }, { idConvenio: f.agreement.idConvenio + 1000 }, { idConvenio: undefined, idCuota: f.agreement.cuotas[0].idCuota }, { idConvenio: undefined }]) {
        await assert.rejects(service.registerPayment({ ...f.dto, ...changes }, company.user), e => e.getStatus() === 409);
      }
      assert.equal((await state(f)).invoice.pagos.length, 1);
    });
    await check(label + ': cuota individual, saldo restante e idempotencia', async () => {
      const f = await fixture(company, 7000);
      const dto = { ...f.dto, idConvenio: undefined, idCuota: f.agreement.cuotas[0].idCuota, monto: 3500 };
      await service.registerPayment(dto, company.user);
      assert.equal((await service.registerPayment(dto, company.user)).duplicate, true);
      const s = await state(f);
      assert.equal(s.balance.saldo, 3500); assert.equal(s.invoice.pagos.length, 1);
      assert.deepEqual(s.quotas.map(q => q.estado), ['PAGADA', 'PENDIENTE']);
    });
    await check(label + ': dos confirmaciones simultáneas del mismo pago', async () => {
      const f = await fixture(company);
      const [first, second] = overlappingPayments();
      const results = await Promise.all([first.registerPayment(f.dto, company.user), second.registerPayment(f.dto, company.user)]);
      assert.equal(new Set(results.map(r => r.payment.idPago)).size, 1);
      assert.equal(results.filter(r => r.duplicate).length, 1);
      const s = await state(f); assert.equal(s.invoice.pagos.length, 1); assert.equal(s.ops.length, 2); assert.equal(s.net, 7000);
    });
    await check(label + ': dos cobros distintos concurrentes no sobrepagan', async () => {
      const f = await fixture(company, 7000);
      const dto = { ...f.dto, idConvenio: undefined, idCuota: f.agreement.cuotas[0].idCuota, monto: 3500 };
      const [first, second] = overlappingPayments();
      const results = await Promise.allSettled([first.registerPayment(dto, company.user), second.registerPayment({ ...dto, codigoTransaccion: dto.codigoTransaccion + '-other' }, company.user)]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      const s = await state(f); assert.equal(s.invoice.pagos.length, 1); assert.equal(s.net, 3500); assert.equal(s.balance.saldo, 3500);
    });
    await check(label + ': cuotas parcialmente pagadas y reversas conservadas', async () => {
      const f = await fixture(company);
      await service.registerPayment({ ...f.dto, idConvenio: undefined, idCuota: f.agreement.cuotas[0].idCuota, monto: 2000, codigoTransaccion: f.dto.codigoTransaccion + '-partial' }, company.user);
      const original = await db.imputacionCuota.findFirstOrThrow({ where: { idCuota: f.agreement.cuotas[0].idCuota } });
      await allocations.reverse(f.agreement.idConvenio, original.idImputacion, { clave: 'reverse-sc87-' + serial, motivo: 'QA reversa parcial', monto: '500' }, { ...company.user, roles: ['Administrador'] });
      await service.registerPayment({ ...f.dto, monto: 8000 }, company.user);
      const s = await state(f); assert.equal(s.invoice.pagos.length, 2); assert.equal(s.net, 7000); assert.equal(s.balance.saldo, 0);
      assert.equal(s.ops.filter(op => op.tipo === 'REVERSAR').length, 1); assert.deepEqual(s.quotas.map(q => q.estado), ['PAGADA', 'PAGADA']);
    });
    await check(label + ': fallo de auditoría revierte pago, imputaciones y estados', async () => {
      const f = await fixture(company);
      const failingAudit = { record: (input, tx) => {
        if (input.accion === 'REGISTRAR_PAGO') throw new Error('SC87_QA_AUDIT_FAILURE');
        return audit.record(input, tx);
      } };
      const failing = new BillingService(db, failingAudit, new ConfigService());
      await unchanged(f, () => assert.rejects(failing.registerPayment(f.dto, company.user), /SC87_QA_AUDIT_FAILURE/));
      const logs = await db.logAuditoria.findMany({ where: { accion: 'REGISTRAR_PAGO_CUOTA', idEntidadAfectada: { in: f.agreement.cuotas.map(q => q.idCuota) } } });
      assert.equal(logs.length, 0);
    });
    await check(label + ': sobrepagos y convenio incompatible no escriben dinero', async () => {
      const f = await fixture(company);
      await unchanged(f, () => assert.rejects(service.registerPayment({ ...f.dto, monto: 10001 }, company.user), e => e.getStatus() === 400));
      await unchanged(f, () => assert.rejects(service.registerPayment({ ...f.dto, idConvenio: undefined, idCuota: f.agreement.cuotas[0].idCuota, monto: 3501 }, company.user), e => e.getStatus() === 400));
      const mismatch = await fixture(company, 10000, [6000, 6000]);
      await unchanged(mismatch, () => assert.rejects(service.registerPayment(mismatch.dto, company.user), e => e.getStatus() === 409));
    });
    await check(label + ': dos convenios solo imputan al seleccionado', async () => {
      const f = await fixture(company);
      const second = await db.convenioPago.create({ data: { idEmpresa: company.row.idEmpresa, idCliente: f.customer.idCliente, idContrato: f.contract.idContrato,
        idFactura: f.invoice.idFactura, montoComprometido: 3000, cantidadCuotas: 1, condiciones: 'QA segundo convenio', fechaInicio: new Date('2026-12-01'),
        estado: 'APROBADO', idUsuarioResponsable: company.user.idUsuario, cuotas: { create: [{ numero: 1, monto: 3000, fechaVencimiento: new Date('2026-12-12') }] } } });
      await service.registerPayment({ ...f.dto, idConvenio: undefined, idCuota: f.agreement.cuotas[0].idCuota, monto: 3500 }, company.user);
      assert.equal(await db.operacionImputacionCuota.count({ where: { idConvenio: second.idConvenio } }), 0);
      assert.equal((await db.cuotaConvenioPago.findFirstOrThrow({ where: { idConvenio: second.idConvenio } })).estado, 'PENDIENTE');
    });
    await check(label + ': factura normal G2 y prórroga conservan su flujo', async () => {
      const f = await fixture(company);
      await db.convenioPago.update({ where: { idConvenio: f.agreement.idConvenio }, data: { estado: 'CANCELADO' } });
      await db.prorrogaPago.create({ data: { idEmpresa: company.row.idEmpresa, idCliente: f.customer.idCliente, idContrato: f.contract.idContrato,
        idFactura: f.invoice.idFactura, fechaOriginal: f.invoice.fechaLimitePago, nuevaFecha: new Date('2027-01-10'), motivo: 'QA extensión', estado: 'APROBADA', idUsuarioResponsable: company.user.idUsuario } });
      assert.equal((await state(f)).balance.fechaVencimientoEfectiva, '2027-01-10');
      const dto = { ...f.dto, idConvenio: undefined };
      const first = await service.registerIntegrationPayment(dto, company.row.idEmpresa);
      const retry = await service.registerIntegrationPayment(dto, company.row.idEmpresa);
      assert.equal(retry.duplicate, true); assert.equal(retry.payment.idPago, first.payment.idPago);
      const s = await state(f); assert.equal(s.invoice.pagos.length, 1); assert.equal(s.ops.length, 0); assert.equal(s.balance.saldo, 0);
    });
  }
  await check('aislamiento: ni pago ni reintento aceptan la empresa equivocada', async () => {
    const f = await fixture(companies[0]);
    await unchanged(f, () => assert.rejects(service.registerPayment(f.dto, companies[1].user), e => e.getStatus() === 400));
    await service.registerPayment(f.dto, companies[0].user);
    await unchanged(f, () => assert.rejects(service.registerPayment(f.dto, companies[1].user), e => e.getStatus() === 400));
  });
  report.status = 'PASS';
}
main().catch(error => {
  report.status = 'FAIL'; report.error = error.message; console.error(error.stack);
  process.exitCode = 1;
}).finally(async () => {
  try { await Promise.all([db?.$disconnect(), peer?.$disconnect()]); } finally {
    if (cluster) cluster.stop();
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log('SC87_QA_' + report.status);
  }
});
