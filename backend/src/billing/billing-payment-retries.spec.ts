import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { BillingService } from './billing.service';
import { RegisterPaymentDto } from './dto/register-payment.dto';
import { paymentRequestHash } from './payment-idempotency';

const actor = { idUsuario: 7, idEmpresa: 1, email: 'portal@example.invalid', nombreCompleto: 'Portal QA', roles: ['Comercial'] };
const request: RegisterPaymentDto = { idFactura: 80, idConvenio: 18, monto: 10000, pasarela: 'Webpay',
  codigoTransaccion: 'F80-CiQ0-qa', codigoAutorizacion: 'AUTH', fechaPago: '2026-12-03T15:00:00.000Z' };

function setup(idEmpresa = 1, invoiceAmount = 10000, quotaAmounts = [3500, 3500]) {
  const customer = { idCliente: 10, idEmpresa, estado: 'Activo' };
  const agreement = { idConvenio: 18, idFactura: 80, idContrato: 30, idCliente: 10, idEmpresa, estado: 'APROBADO', idServicio: null,
    cuotas: quotaAmounts.map((_, i) => ({ idCuota: 81 + i })) };
  const quotas = quotaAmounts.map((amount, i) => ({ idCuota: 81 + i, idConvenio: 18, numero: i + 1, monto: new Prisma.Decimal(amount),
    estado: 'PENDIENTE', fechaPago: null as Date | null, convenio: agreement }));
  const invoice = { idFactura: 80, idContrato: 30, monto: new Prisma.Decimal(invoiceAmount), estado: 'Pendiente',
    fechaLimitePago: new Date('2026-12-10'), prorrogasPago: [],
    pagos: [] as Array<{ idPago: number; monto: number }>,
    contrato: { idContrato: 30, idCliente: 10, idEmpresa, estado: 'Activo', cliente: customer, servicios: [] } };
  const stored: { payment?: Record<string, unknown>; audit?: { valorNuevo: Prisma.JsonValue } } = {};
  const operations: Array<{ tipo: string; detalles: Array<{ idCuota: number; monto: Prisma.Decimal }> }> = [];
  const tx = {
    factura: { findUnique: jest.fn(async () => invoice), findMany: jest.fn(async () => []),
      update: jest.fn(async ({ data }) => Object.assign(invoice, data)) },
    pago: { findUnique: jest.fn(async () => stored.payment ?? null), create: jest.fn(async ({ data }) => {
      stored.payment = { idPago: 101, ...data }; invoice.pagos.push({ idPago: 101, monto: data.monto }); return stored.payment;
    }) },
    convenioPago: { findUnique: jest.fn(async () => agreement) },
    cuotaConvenioPago: { findUnique: jest.fn(async ({ where }) => quotas.find(q => q.idCuota === where.idCuota)),
      update: jest.fn(async ({ where, data }) => Object.assign(quotas.find(q => q.idCuota === where.idCuota)!, data)) },
    operacionImputacionCuota: { findMany: jest.fn(async () => operations), findFirst: jest.fn(async () => operations[0] ?? null),
      create: jest.fn(async ({ data }) => { operations.push({ tipo: data.tipo, detalles: [data.detalles.create] }); return data; }) },
    logAuditoria: { findFirst: jest.fn(async () => stored.audit ?? null) },
    contrato: { findFirst: jest.fn(async () => null) },
  };
  const audit = { record: jest.fn(async data => {
    if (data.accion === 'REGISTRAR_PAGO' || data.accion === 'REGISTRAR_PAGO_G2') stored.audit = { valorNuevo: data.valorNuevo };
    return { idLog: 1n };
  }) };
  const prisma = { $transaction: jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)) };
  const issuer = { enqueuePayment: jest.fn(), processPayment: jest.fn(async () => ({ state: 'PENDIENTE' })) };
  const service = new BillingService(prisma as never, audit as never, new ConfigService(), issuer as never);
  const user = { ...actor, idEmpresa };
  return { service, tx, prisma, invoice, quotas, operations, stored, audit, user, issuer };
}

describe('SC-87 pagos y reintentos de Portal', () => {
  it.each([1, 2])('un pago de 10000 en empresa %i liquida 7000 de convenio y deja 3000 en factura', async company => {
    const ctx = setup(company);
    expect(await ctx.service.registerPayment(request, ctx.user)).toMatchObject({ duplicate: false, paidInFull: true, saldoPendiente: 0 });
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
    expect(ctx.invoice.pagos).toEqual([{ idPago: 101, monto: 10000 }]);
    expect(ctx.operations.flatMap(op => op.detalles).reduce((sum, line) => sum.plus(line.monto), new Prisma.Decimal(0)).toNumber()).toBe(7000);
    expect(ctx.quotas.map(q => q.estado)).toEqual(['PAGADA', 'PAGADA']);
    expect(ctx.audit.record.mock.calls.every(([data]) => data.idUsuario === actor.idUsuario)).toBe(true);
    expect(ctx.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  });

  it.each(['convenio', 'cuota'] as const)('repetir el mismo pago de %s reconoce el original aunque quede pagado', async kind => {
    const ctx = setup(1, 7000);
    const dto = kind === 'convenio' ? { ...request, monto: 7000 } : { ...request, idConvenio: undefined, idCuota: 81, monto: 3500 };
    const first = await ctx.service.registerPayment(dto, ctx.user);
    const second = await ctx.service.registerPayment({ ...dto }, ctx.user);
    expect(second).toMatchObject({ duplicate: true, payment: first.payment });
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
    expect(ctx.tx.cuotaConvenioPago.update).toHaveBeenCalledTimes(kind === 'convenio' ? 2 : 1);
    expect(ctx.issuer.enqueuePayment).toHaveBeenCalledTimes(1);
  });

  it('reintenta sin fecha explícita usando la fecha original del servidor', async () => {
    const ctx = setup(); const dto = { ...request, fechaPago: undefined };
    const first = await ctx.service.registerPayment(dto, ctx.user);
    expect(await ctx.service.registerPayment(dto, ctx.user)).toMatchObject({ duplicate: true, payment: first.payment });
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    { monto: 9999 }, { idConvenio: 19 }, { idConvenio: undefined, idCuota: 81 }, { idConvenio: undefined },
    { idFactura: 81 }, { codigoAutorizacion: 'OTHER' }, { fechaPago: '2026-12-03T16:00:00.000Z' }, { pasarela: 'Otra' },
  ])('reutilizar el código con datos distintos devuelve 409: %j', async changes => {
    const ctx = setup(); await ctx.service.registerPayment(request, ctx.user);
    await expect(ctx.service.registerPayment({ ...request, ...changes }, ctx.user)).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
  });

  it('no confunde convenio completo con su única cuota por el mismo monto', async () => {
    const ctx = setup(1, 3500, [3500]);
    await ctx.service.registerPayment({ ...request, monto: 3500 }, ctx.user);
    await expect(ctx.service.registerPayment({ ...request, monto: 3500, idConvenio: undefined, idCuota: 81 }, ctx.user)).rejects.toBeInstanceOf(ConflictException);
  });

  it('no permite consultar el pago repetido desde otra empresa', async () => {
    const ctx = setup(); await ctx.service.registerPayment(request, ctx.user);
    await expect(ctx.service.registerPayment(request, { ...ctx.user, idEmpresa: 2 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each(['P2002', 'P2034'])('tras una carrera %s vuelve a leer el pago confirmado por el ganador', async code => {
    const ctx = setup(); await ctx.service.registerPayment(request, ctx.user);
    ctx.prisma.$transaction.mockRejectedValueOnce({ code });
    expect(await ctx.service.registerPayment(request, ctx.user)).toMatchObject({ duplicate: true });
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
  });

  it.each(['P2002', 'P2034'])('no reintenta indefinidamente la transacción en conflicto %s', async code => {
    const ctx = setup(); ctx.prisma.$transaction.mockRejectedValue({ code });
    await expect(ctx.service.registerPayment(request, ctx.user)).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('mantiene el sobrepago de factura y cuota bloqueado antes de escribir', async () => {
    const ctx = setup();
    await expect(ctx.service.registerPayment({ ...request, monto: 10001 }, ctx.user)).rejects.toThrow('saldo pendiente');
    await expect(ctx.service.registerPayment({ ...request, idConvenio: undefined, idCuota: 81, monto: 3501 }, ctx.user)).rejects.toThrow('saldo pendiente de la cuota');
    expect(ctx.tx.pago.create).not.toHaveBeenCalled();
  });

  it('un convenio que debe más que la factura queda en revisión, sin pagarla dejando cuotas pendientes', async () => {
    const ctx = setup(1, 10000, [6000, 6000]);
    await expect(ctx.service.registerPayment(request, ctx.user)).rejects.toThrow('requiere revisión');
    expect(ctx.tx.pago.create).not.toHaveBeenCalled();
  });

  it('valida la historia de todas las cuotas antes de registrar dinero', async () => {
    const ctx = setup(); ctx.quotas[1].estado = 'PAGADA';
    await expect(ctx.service.registerPayment({ ...request, monto: 3500 }, ctx.user)).rejects.toThrow('revisión de sus pagos');
    expect(ctx.tx.pago.create).not.toHaveBeenCalled();
  });

  it('conserva las aplicaciones y reversas anteriores y cobra solo lo pendiente', async () => {
    const ctx = setup();
    ctx.invoice.pagos.push({ idPago: 90, monto: 1500 });
    ctx.operations.push({ tipo: 'APLICAR', detalles: [{ idCuota: 81, monto: new Prisma.Decimal(2000) }] },
      { tipo: 'REVERSAR', detalles: [{ idCuota: 81, monto: new Prisma.Decimal(500) }] });
    await ctx.service.registerPayment({ ...request, monto: 8500 }, ctx.user);
    expect(ctx.operations.slice(2).flatMap(op => op.detalles).map(line => line.monto.toNumber())).toEqual([2000, 3500]);
    expect(ctx.quotas.map(q => q.estado)).toEqual(['PAGADA', 'PAGADA']);
  });

  it('un pago histórico con cuota y sin huella devuelve conflicto sin inferir otro destino', async () => {
    const ctx = setup(); await ctx.service.registerPayment(request, ctx.user); delete ctx.stored.audit;
    await expect(ctx.service.registerPayment(request, ctx.user)).rejects.toBeInstanceOf(ConflictException);
    await expect(ctx.service.registerPayment({ ...request, idConvenio: undefined }, ctx.user)).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
  });

  it('mantiene el retry histórico de factura sin cuota ni convenio', async () => {
    const ctx = setup(); const dto = { ...request, idConvenio: undefined };
    await ctx.service.registerIntegrationPayment(dto, 1); delete ctx.stored.audit;
    expect(await ctx.service.registerIntegrationPayment(dto, 1)).toMatchObject({ duplicate: true });
    expect(ctx.tx.pago.create).toHaveBeenCalledTimes(1);
  });

  it('no confirma una referencia si la auditoría no devuelve su registro persistido', async () => {
    const ctx = setup(); ctx.audit.record.mockResolvedValue(undefined as never);
    await expect(ctx.service.registerPayment({ ...request, idConvenio: undefined }, ctx.user)).rejects.toThrow('auditoría del pago');
    expect(ctx.issuer.enqueuePayment).not.toHaveBeenCalled();
    expect(ctx.issuer.processPayment).not.toHaveBeenCalled();
  });

  it('una huella distingue empresa y destino pero normaliza fechas y espacios', () => {
    expect(paymentRequestHash(request, 1)).toBe(paymentRequestHash({ ...request, pasarela: ' Webpay ', fechaPago: '2026-12-03T12:00:00-03:00' }, 1));
    expect(paymentRequestHash(request, 1)).not.toBe(paymentRequestHash(request, 2));
    expect(paymentRequestHash(request, 1)).not.toBe(paymentRequestHash({ ...request, idConvenio: undefined, idCuota: 81 }, 1));
  });
});
