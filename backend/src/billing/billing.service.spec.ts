import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from './billing.service';

const commercial: AuthUser = {
  idUsuario: 7,
  idEmpresa: 1,
  email: 'cobranzas@example.test',
  nombreCompleto: 'Cobranzas Test',
  roles: ['Comercial'],
};

const paymentDto = { idFactura: 80, monto: 20_000, pasarela: 'Caja local' };

describe('BillingService nombres de zonas', () => {
  it.each(['create', 'update'] as const)('explica el nombre duplicado al %s una zona de precio', async operation => {
    const duplicate = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002', clientVersion: '5.22.0', meta: { target: 'uq_zona_pago_empresa_nombre' },
    });
    const prisma = { zonaPago: {
      findUnique: jest.fn().mockResolvedValue({ idZonaPago: 10, idEmpresa: 1, nombreZona: 'Centro' }),
      create: jest.fn().mockRejectedValue(duplicate), update: jest.fn().mockRejectedValue(duplicate),
    } };
    const audit = { record: jest.fn() };
    const service = new BillingService(prisma as unknown as PrismaService, audit as unknown as AuditService, new ConfigService());
    const request = operation === 'create'
      ? service.createZone({ idEmpresa: 1, nombreZona: 'Centro', diaVencimientoSugerido: 5 }, commercial)
      : service.updateZone(10, { nombreZona: 'Centro' }, commercial);
    await expect(request).rejects.toMatchObject({
      status: 409, message: 'Ya existe una zona o cobertura con ese nombre en esta empresa. Usa otro nombre.',
    });
    expect(audit.record).not.toHaveBeenCalled();
  });
});

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    idFactura: 80,
    idContrato: 30,
    monto: new Prisma.Decimal(20_000),
    estado: 'Pendiente',
    fechaLimitePago: new Date('2026-09-10T00:00:00.000Z'),
    pagos: [],
    prorrogasPago: [],
    contrato: {
      idContrato: 30,
      idCliente: 10,
      idEmpresa: 1,
      estado: 'Suspendido',
      cliente: { idCliente: 10, idEmpresa: 1, estado: 'Suspendido', importadoMasivo: false },
      servicios: [{
        idServicio: 55,
        idEmpresa: 1,
        estadoOperativo: 'Suspendido',
        datosTecnicos: null,
        fechaCreacion: new Date('2026-09-20T00:00:00.000Z'),
        ordenes: [{ idOt: 20 }],
      }],
    },
    ...overrides,
  };
}

function harness(currentInvoice: ReturnType<typeof invoice> | null, otherInvoices: unknown[] = []) {
  const tx = {
    factura: {
      findUnique: jest.fn().mockResolvedValue(currentInvoice),
      findMany: jest.fn().mockResolvedValue(otherInvoices),
      update: jest.fn().mockResolvedValue({ ...currentInvoice, estado: 'Pagada' }),
    },
    pago: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ idPago: 101, monto: new Prisma.Decimal(20_000) }),
    },
    contrato: { update: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    cliente: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    servicioContratado: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    integracionInstalacionG3: { findMany: jest.fn().mockResolvedValue([]) },
    servicioRetiroSolicitud: { findMany: jest.fn().mockResolvedValue([]) },
    cuotaConvenioPago: { findUnique: jest.fn(), update: jest.fn() },
    convenioPago: { findUnique: jest.fn() },
    operacionImputacionCuota: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    logAuditoria: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const prisma = {
    $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  const audit = { record: jest.fn().mockResolvedValue({ idLog: 1n }) };
  const service = new BillingService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    { get: jest.fn() } as unknown as ConfigService,
  );
  return { service, prisma, tx, audit };
}

describe('Pago manual de cuotas', () => {
  function setup() {
    const ctx = harness(invoice());
    ctx.tx.cuotaConvenioPago.findUnique.mockResolvedValue({idCuota:81,idConvenio:18,numero:1,monto:new Prisma.Decimal(10000),estado:'PENDIENTE',fechaPago:null,
      convenio:{idFactura:80,idContrato:30,idCliente:10,idEmpresa:1,idServicio:null,estado:'APROBADO'}});
    return ctx;
  }
  it('confirma pago, imputación y estado de cuota en una sola transacción', async () => {
    const {service,tx,prisma}=setup();
    await service.registerPayment({...paymentDto,idCuota:81,monto:10000},commercial);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.pago.create).toHaveBeenCalledTimes(1);
    expect(tx.operacionImputacionCuota.create).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({idPago:101,idConvenio:18,idFactura:80,detalles:{create:{idCuota:81,monto:new Prisma.Decimal(10000)}}})}));
    expect(tx.cuotaConvenioPago.update).toHaveBeenCalledWith({where:{idCuota:81},data:{estado:'PAGADA',fechaPago:expect.any(Date)}});
    expect(tx.factura.update).not.toHaveBeenCalled();
  });
  it('un pago completo de convenio liquida dos cuotas sin duplicar dinero',async()=>{
    const {service,tx}=setup();
    const agreement={idConvenio:18,idFactura:80,idContrato:30,idCliente:10,idEmpresa:1,idServicio:null,estado:'APROBADO',cuotas:[{idCuota:81},{idCuota:82}]};
    tx.convenioPago.findUnique.mockResolvedValue(agreement);
    tx.cuotaConvenioPago.findUnique.mockImplementation(async({where})=>({idCuota:where.idCuota,idConvenio:18,numero:where.idCuota-80,monto:new Prisma.Decimal(10000),estado:'PENDIENTE',fechaPago:null,convenio:agreement}));
    await service.registerPayment({...paymentDto,idConvenio:18},commercial);
    expect(tx.pago.create).toHaveBeenCalledTimes(1);
    expect(tx.operacionImputacionCuota.create).toHaveBeenCalledTimes(2);
    const lines=tx.operacionImputacionCuota.create.mock.calls.map(([request])=>request.data);
    expect(new Set(lines.map(line=>line.idPago))).toEqual(new Set([101]));
    expect(new Set(lines.map(line=>line.clave)).size).toBe(2);
    expect(lines.reduce((sum,line)=>sum.plus(line.detalles.create.monto),new Prisma.Decimal(0)).toString()).toBe('20000');
    expect(tx.cuotaConvenioPago.update).toHaveBeenCalledTimes(2);
    expect(tx.factura.update).toHaveBeenCalledWith(expect.objectContaining({data:{estado:'Pagada'}}));
  });
  it('una selección ambigua de cuota y convenio nunca registra dinero',async()=>{
    const {service,tx}=setup();
    await expect(service.registerPayment({...paymentDto,idConvenio:18,idCuota:81},commercial)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.pago.create).not.toHaveBeenCalled();
  });
  it('conserva el saldo parcial y reconoce las reversas previas de la cuota', async () => {
    const {service,tx}=setup();
    tx.operacionImputacionCuota.findMany.mockResolvedValue([
      {tipo:'APLICAR',detalles:[{idCuota:81,monto:new Prisma.Decimal(6000)}]},
      {tipo:'REVERSAR',detalles:[{idCuota:81,monto:new Prisma.Decimal(2000)}]},
    ] as never);
    await service.registerPayment({...paymentDto,idCuota:81,monto:6000},commercial);
    expect(tx.cuotaConvenioPago.update).toHaveBeenCalledWith({where:{idCuota:81},data:{estado:'PAGADA',fechaPago:expect.any(Date)}});
  });
  it.each([{idEmpresa:2},{idCliente:99},{idFactura:99},{idContrato:99},{estado:'PENDIENTE'}])('rechaza una cuota ajena o no vigente antes de guardar', async changes => {
    const {service,tx}=setup();
    const quota=await tx.cuotaConvenioPago.findUnique();
    tx.cuotaConvenioPago.findUnique.mockResolvedValue({...quota,convenio:{...quota.convenio,...changes}});
    await expect(service.registerPayment({...paymentDto,idCuota:81,monto:10000},commercial)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.pago.create).not.toHaveBeenCalled();
  });
  it('rechaza sobrepago de cuota aunque la factura tenga saldo suficiente', async () => {
    const {service,tx}=setup();
    await expect(service.registerPayment({...paymentDto,idCuota:81,monto:10001},commercial)).rejects.toThrow('saldo pendiente de la cuota');
    expect(tx.pago.create).not.toHaveBeenCalled();
  });
  it('falla la transacción si no se confirma la auditoría de la cuota',async()=>{
    const {service,tx,audit}=setup();audit.record.mockResolvedValue(undefined as never);
    await expect(service.registerPayment({...paymentDto,idCuota:81,monto:10000},commercial)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.operacionImputacionCuota.create).not.toHaveBeenCalled();
  });
});

describe('P0-04 reactivacion por evidencia G3 persistida', () => {
  const closure = (overrides: Record<string, unknown> = {}) => ({
    idEmpresa: 1, idContrato: 30, idServicio: 55, estadoIntegracion: 'COMPLETADA',
    estadoOtG3: 'COMPLETADA', fechaCierreProcesado: new Date('2026-10-01T12:00:00Z'), ...overrides,
  });
  const setup = (rows = [closure()]) => {
    const current = invoice(); current.contrato.servicios[0].ordenes = [];
    const ctx = harness(current);
    // Apply the actual query filters to stored rows, including negative correlations.
    ctx.tx.integracionInstalacionG3.findMany.mockImplementation(async ({ where }) => rows.filter(row =>
      row.idEmpresa === where.idEmpresa && row.idContrato === where.idContrato
      && where.idServicio.in.includes(row.idServicio) && row.estadoIntegracion === where.estadoIntegracion
      && row.estadoOtG3 === where.estadoOtG3 && row.fechaCierreProcesado !== where.fechaCierreProcesado.not,
    ).map(row => ({ idServicio: row.idServicio })));
    return { ...ctx, current };
  };

  it('reactiva sin OT local solo los servicios con cierre correlacionado, en una consulta tx', async () => {
    const { service, tx, prisma, current, audit } = setup();
    current.contrato.servicios.push({ ...current.contrato.servicios[0], idServicio: 56 });
    const result = await service.registerPayment(paymentDto, commercial);
    expect(result.reactivatedServiceIds).toEqual([55]);
    expect(tx.integracionInstalacionG3.findMany).toHaveBeenCalledTimes(1);
    expect(tx.integracionInstalacionG3.findMany).toHaveBeenCalledWith({ where: {
      idEmpresa: 1, idContrato: 30, idServicio: { in: [55, 56] }, estadoIntegracion: 'COMPLETADA',
      estadoOtG3: 'COMPLETADA', fechaCierreProcesado: { not: null },
    }, select: { idServicio: true } });
    expect(prisma).not.toHaveProperty('integracionInstalacionG3');
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    expect(tx.servicioContratado.updateMany).toHaveBeenCalledWith({
      where: { idServicio: { in: [55] }, idContrato: 30, idEmpresa: 1, estadoOperativo: 'Suspendido' }, data: { estadoOperativo: 'Activo' },
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'REACTIVAR_SERVICIO_POR_PAGO' }), tx);
  });

  describe('pago durante un retiro por morosidad (consolidación 13-11-2026)', () => {
    it('registra el pago y la factura, pero no reactiva el servicio con retiro activo ni cambia contrato o cliente', async () => {
      const { service, tx, audit, current } = setup();
      current.contrato.estado = 'Moroso';
      tx.servicioRetiroSolicitud.findMany.mockResolvedValue([{ idServicio: 55 }] as never);
      const result = await service.registerPayment(paymentDto, commercial);
      expect(tx.pago.create).toHaveBeenCalledTimes(1);
      expect(tx.factura.update).toHaveBeenCalledWith(expect.objectContaining({ data: { estado: 'Pagada' } }));
      expect(result.reactivatedServiceIds).toEqual([]);
      expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
      expect(tx.contrato.update).not.toHaveBeenCalled();
      expect(tx.cliente.updateMany).not.toHaveBeenCalled();
      expect(tx.servicioRetiroSolicitud.findMany).toHaveBeenCalledWith({ where: {
        idEmpresa: 1, idServicio: { in: [55] }, motivo: { equals: 'MOROSIDAD', mode: 'insensitive' }, estado: { notIn: ['CANCELADA', 'CERRADA'] },
      }, select: { idServicio: true } });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'REGISTRAR_PAGO',
        valorNuevo: expect.objectContaining({ serviciosReactivados: [], serviciosSinReactivarPorRetiro: [55] }) }), tx);
      expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ accion: 'REACTIVAR_SERVICIO_POR_PAGO' }), tx);
    });

    it('solo excluye el servicio en retiro: otro servicio suspendido del contrato se reactiva como antes', async () => {
      const { service, tx, current } = setup([closure(), closure({ idServicio: 56 })]);
      current.contrato.servicios.push({ ...current.contrato.servicios[0], idServicio: 56 });
      tx.servicioRetiroSolicitud.findMany.mockResolvedValue([{ idServicio: 55 }] as never);
      const result = await service.registerPayment(paymentDto, commercial);
      expect(result.reactivatedServiceIds).toEqual([56]);
      expect(tx.servicioContratado.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ idServicio: { in: [56] } }) }));
    });

    it('sin retiro activo (cancelado o cerrado) la reactivación por pago no cambia', async () => {
      const { service, tx, audit } = setup();
      const result = await service.registerPayment(paymentDto, commercial);
      expect(result.reactivatedServiceIds).toEqual([55]);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'REGISTRAR_PAGO',
        valorNuevo: expect.not.objectContaining({ serviciosSinReactivarPorRetiro: expect.anything() }) }), tx);
    });
  });

  it('metadata G3 sin tracking no demuestra instalacion', async () => {
    const { service, tx, current } = setup([]);
    Object.assign(current.contrato.servicios[0], { datosTecnicos: { fuenteInstalacion: 'G3', idOtG3: 'QA' } });
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([]);
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
    expect(tx.contrato.update).not.toHaveBeenCalled();
  });

  it.each([
    ['otra empresa', { idEmpresa: 2 }], ['otro contrato', { idContrato: 31 }],
    ['otro servicio', { idServicio: 56 }], ['sin servicio', { idServicio: null }],
    ['integracion en seguimiento', { estadoIntegracion: 'EN_SEGUIMIENTO' }],
    ['OT no completada', { estadoOtG3: 'EN_PROGRESO' }],
    ['sin fecha procesada', { fechaCierreProcesado: null }],
  ])('rechaza evidencia de %s', async (_name, overrides) => {
    const { service, tx } = setup([closure(overrides)]);
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([]);
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
    expect(tx.contrato.update).not.toHaveBeenCalled();
  });

  it.each(['Pendiente Instalacion', 'Pendiente', 'Baja', 'Activo'])('no activa servicio %s aunque exista cierre G3', async estadoOperativo => {
    const { service, tx, current } = setup();
    current.contrato.servicios[0].estadoOperativo = estadoOperativo;
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([]);
    expect(tx.integracionInstalacionG3.findMany).not.toHaveBeenCalled();
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
  });

  it.each(['Firmado', 'Activo', 'Baja'])('la politica impide reactivar con contrato %s incluso con cierre G3 valido', async estado => {
    const { service, tx, current } = setup(); current.contrato.estado = estado;
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([]);
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
    expect(tx.contrato.update).not.toHaveBeenCalled();
  });

  it.each([1, 2])('cliente compartido con empresa principal %s conserva aislamiento y estado global', async primary => {
    const { service, tx, current } = setup([closure(), closure({ idEmpresa: 2, idServicio: 56 })]);
    current.contrato.cliente.idEmpresa = primary;
    current.contrato.servicios.push({ ...current.contrato.servicios[0], idEmpresa: 2, idServicio: 56 });
    tx.contrato.findFirst.mockResolvedValue({ idContrato: 99 } as never);
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([55]);
    expect(tx.integracionInstalacionG3.findMany.mock.calls[0][0].where.idServicio.in).toEqual([55]);
    expect(tx.servicioContratado.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { idServicio: { in: [55] }, idContrato: 30, idEmpresa: 1, estadoOperativo: 'Suspendido' },
    }));
    expect(tx.cliente.updateMany).not.toHaveBeenCalled();
  });

  it('pago parcial no consulta G3 ni reactiva', async () => {
    const { service, tx } = setup();
    expect((await service.registerPayment({ ...paymentDto, monto: 5000 }, commercial)).reactivatedServiceIds).toEqual([]);
    expect(tx.integracionInstalacionG3.findMany).not.toHaveBeenCalled();
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
  });

  it('otra factura vencida impide consultar G3 y reactivar', async () => {
    const { service, tx } = setup(); tx.factura.findMany.mockResolvedValue([invoice()]);
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([]);
    expect(tx.integracionInstalacionG3.findMany).not.toHaveBeenCalled();
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
  });

  it.each(['importado', 'fecha historica', 'origen historico'])('preserva excepcion historica valida: %s', async origin => {
    const { service, current } = setup([]);
    if (origin === 'importado') current.contrato.cliente.importadoMasivo = true;
    if (origin === 'fecha historica') current.contrato.servicios[0].fechaCreacion = new Date('2020-01-01');
    if (origin === 'origen historico') Object.assign(current.contrato.servicios[0], { datosTecnicos: { origen: 'historico' } });
    expect((await service.registerPayment(paymentDto, commercial)).reactivatedServiceIds).toEqual([55]);
  });

  it('fallo de lectura G3 revierte pago/factura simulados y evita efectos post-commit', async () => {
    const { tx, prisma, audit } = setup();
    let persisted = { pagos: 0, estado: 'Pendiente' };
    tx.pago.create.mockImplementation(async () => { persisted.pagos++; return { idPago: 101, monto: new Prisma.Decimal(20000) }; });
    tx.factura.update.mockImplementation(async () => { persisted.estado = 'Pagada'; return {} as never; });
    prisma.$transaction.mockImplementation(async callback => {
      const before = { ...persisted };
      try { return await callback(tx); } catch (error) { persisted = before; throw error; }
    });
    tx.integracionInstalacionG3.findMany.mockRejectedValue(new Error('QA_READ_FAILURE'));
    const issuer = { getReadiness: jest.fn(), enqueuePayment: jest.fn(), processPayment: jest.fn() };
    const service = new BillingService(prisma as never, audit as never, new ConfigService(), issuer);
    await expect(service.registerPayment(paymentDto, commercial)).rejects.toThrow('QA_READ_FAILURE');
    expect(persisted).toEqual({ pagos: 0, estado: 'Pendiente' });
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
    expect(issuer.enqueuePayment).not.toHaveBeenCalled();
    expect(issuer.processPayment).not.toHaveBeenCalled();
  });
});

describe('BillingService lifecycle de pago', () => {
  it('persists tax work inside the transaction, then dispatches after commit; provider failure preserves payment', async()=>{
    const {prisma,tx,audit}=harness(invoice());const events:string[]=[];
    prisma.$transaction.mockImplementation(async callback=>{events.push('BEGIN');const result=await callback(tx);events.push('COMMIT');return result;});
    const issuer={getReadiness:jest.fn(),enqueuePayment:jest.fn(async()=>{events.push('OUTBOX');}),processPayment:jest.fn(async()=>{events.push('PROVIDER');throw new Error('FAKE_PROVIDER_FAILURE');})};
    const service=new BillingService(prisma as unknown as PrismaService,audit as unknown as AuditService,{} as ConfigService,issuer);
    const result=await service.registerPayment({...paymentDto,monto:5000},commercial);
    expect(events).toEqual(['BEGIN','OUTBOX','COMMIT','PROVIDER']);expect(result).toMatchObject({payment:{idPago:101},saldoPendiente:15000,taxDocument:{state:'PENDIENTE'}});
    expect(issuer.enqueuePayment).toHaveBeenCalledWith(tx,expect.objectContaining({idPago:101,monto:'5000.00',idEmpresa:1}));
  });
  it('does not dispatch after financial rollback',async()=>{
    const {prisma,tx,audit}=harness(invoice());audit.record.mockRejectedValue(new Error('FAKE_ROLLBACK'));
    const issuer={getReadiness:jest.fn(),enqueuePayment:jest.fn(),processPayment:jest.fn()};
    const service=new BillingService(prisma as unknown as PrismaService,audit as unknown as AuditService,{} as ConfigService,issuer);
    await expect(service.registerPayment({...paymentDto,monto:5000},commercial)).rejects.toThrow('FAKE_ROLLBACK');
    expect(tx.pago.create).toHaveBeenCalled();expect(issuer.processPayment).not.toHaveBeenCalled();
  });
  it('G2 duplicate confirmation does not enqueue another fiscal job',async()=>{
    const {prisma,tx,audit}=harness(invoice());const date=new Date('2026-10-01T10:00:00Z');
    tx.pago.findUnique.mockResolvedValue({idPago:101,idFactura:80,idCliente:10,monto:new Prisma.Decimal(5000),fechaPago:date,pasarela:'QA',codigoAutorizacion:'QA-AUTH',codigoTransaccion:'QA-TX'} as never);
    const issuer={getReadiness:jest.fn(),enqueuePayment:jest.fn(),processPayment:jest.fn().mockResolvedValue({state:'GENERADO'})};
    const service=new BillingService(prisma as unknown as PrismaService,audit as unknown as AuditService,{} as ConfigService,issuer);
    expect(await service.registerIntegrationPayment({idFactura:80,monto:5000,pasarela:'QA',fechaPago:date.toISOString(),codigoTransaccion:'QA-TX',codigoAutorizacion:'QA-AUTH'},1)).toMatchObject({duplicate:true});
    expect(tx.pago.create).not.toHaveBeenCalled();expect(issuer.enqueuePayment).not.toHaveBeenCalled();expect(issuer.processPayment).toHaveBeenCalledWith(101);
  });
  it('registra pago parcial sin cerrar ni reactivar', async () => {
    const { service, tx, audit } = harness(invoice());
    const result = await service.registerPayment({ ...paymentDto, monto: 5_000 }, commercial);

    expect(result).toMatchObject({ paidInFull: false, saldoPendiente: 15_000, reactivatedServiceIds: [] });
    expect(tx.factura.update).not.toHaveBeenCalled();
    expect(tx.contrato.update).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      accion: 'REGISTRAR_PAGO',
      valorNuevo: expect.objectContaining({ saldoAnterior: 20_000, saldoNuevo: 15_000 }),
    }), tx);
  });

  it('no convierte un pago de contrato firmado en activación inicial', async () => {
    const current = invoice({ contrato: {
      ...invoice().contrato,
      estado: 'Firmado',
      cliente: { idCliente: 10, idEmpresa: 1, estado: 'Activo', importadoMasivo: false },
      servicios: [{ idServicio: 55, idEmpresa: 1, estadoOperativo: 'Pendiente Instalacion', datosTecnicos: null,
        fechaCreacion: new Date('2026-09-20T00:00:00.000Z'), ordenes: [] }],
    } });
    const { service, tx } = harness(current);
    const result = await service.registerPayment(paymentDto, commercial);

    expect(result.reactivatedServiceIds).toEqual([]);
    expect(tx.contrato.update).not.toHaveBeenCalled();
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
  });

  it('reactiva solo el servicio suspendido e instalado al pagar la última deuda vencida', async () => {
    const current = invoice({ contrato: {
      ...invoice().contrato,
      servicios: [
        ...invoice().contrato.servicios,
        { idServicio: 56, idEmpresa: 1, estadoOperativo: 'Pendiente Instalacion', datosTecnicos: null,
          fechaCreacion: new Date('2026-09-20T00:00:00.000Z'), ordenes: [] },
      ],
    } });
    const { service, tx, audit } = harness(current);
    const result = await service.registerPayment(paymentDto, commercial);

    expect(result.reactivatedServiceIds).toEqual([55]);
    expect(tx.servicioContratado.updateMany).toHaveBeenCalledWith({
      where: { idServicio: { in: [55] }, idContrato: 30, idEmpresa: 1, estadoOperativo: 'Suspendido' },
      data: { estadoOperativo: 'Activo' },
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'REACTIVAR_SERVICIO_POR_PAGO' }), tx);
  });

  it('no reactiva si queda otra factura vencida con saldo en la misma empresa', async () => {
    const other = invoice({ idFactura: 81, monto: new Prisma.Decimal(10_000), pagos: [{ monto: new Prisma.Decimal(2_000) }] });
    const { service, tx } = harness(invoice(), [other]);
    const result = await service.registerPayment(paymentDto, commercial);

    expect(result.reactivatedServiceIds).toEqual([]);
    expect(tx.contrato.update).not.toHaveBeenCalled();
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
  });

  it('ignora como deuda una factura antigua cuyo saldo ya está pagado', async () => {
    const other = invoice({ idFactura: 81, monto: new Prisma.Decimal(10_000), pagos: [{ monto: new Prisma.Decimal(10_000) }] });
    const { service } = harness(invoice(), [other]);
    const result = await service.registerPayment(paymentDto, commercial);

    expect(result.reactivatedServiceIds).toEqual([55]);
  });

  it('rechaza sobrepago, factura sin cliente, empresa ajena y rol sin permiso antes de insertar', async () => {
    const overpay = harness(invoice());
    await expect(overpay.service.registerPayment({ ...paymentDto, monto: 20_000.01 }, commercial)).rejects.toBeInstanceOf(BadRequestException);
    expect(overpay.tx.pago.create).not.toHaveBeenCalled();

    const noCustomer = harness(invoice({ contrato: { ...invoice().contrato, cliente: null } }));
    await expect(noCustomer.service.registerPayment(paymentDto, commercial)).rejects.toBeInstanceOf(NotFoundException);

    const otherCompany = harness(invoice({ contrato: { ...invoice().contrato, idEmpresa: 2,
      cliente: { idCliente: 10, idEmpresa: 2, estado: 'Suspendido', importadoMasivo: false } } }));
    await expect(otherCompany.service.registerPayment(paymentDto, commercial)).rejects.toBeInstanceOf(BadRequestException);

    const support = { ...commercial, roles: ['Soporte'] };
    const forbidden = harness(invoice());
    await expect(forbidden.service.registerPayment(paymentDto, support)).rejects.toBeInstanceOf(ForbiddenException);
    expect(forbidden.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    { ...paymentDto, codigoAutorizacion: 'AUTH-1', codigoTransaccion: 'TX-1' },
    { ...paymentDto, fechaPago: '2026-10-01T10:00:00.000Z', codigoTransaccion: 'TX-1' },
    { ...paymentDto, fechaPago: '2026-10-01T10:00:00.000Z', codigoAutorizacion: 'AUTH-1' },
    { ...paymentDto, fechaPago: '2026-10-01T10:00:00.000Z', codigoAutorizacion: '   ', codigoTransaccion: 'TX-1' },
  ])('pago S2S G2 exige fecha, autorización y transacción', async (invalidPayment) => {
    const { service } = harness(invoice());
    await expect(service.registerIntegrationPayment(invalidPayment, 1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('pago S2S G2 persiste metadatos obligatorios y la fecha informada', async () => {
    const { service, tx, audit } = harness(invoice());
    await service.registerIntegrationPayment({
      ...paymentDto,
      fechaPago: '2026-10-01T10:00:00.000Z',
      codigoAutorizacion: 'AUTH-1',
      codigoTransaccion: 'TX-1',
    }, 1);
    expect(tx.pago.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      fechaPago: new Date('2026-10-01T10:00:00.000Z'),
      codigoAutorizacion: 'AUTH-1',
      codigoTransaccion: 'TX-1',
      comprobanteEstado: 'PENDIENTE',
    }) }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'REGISTRAR_PAGO_G2', idUsuario: null }), tx);
  });

  it('retry exacto de pago S2S devuelve duplicate sin insertar', async () => {
    const { service, tx } = harness(invoice({ pagos: [{ monto: new Prisma.Decimal(20_000) }] }));
    tx.pago.findUnique.mockResolvedValue({
      idPago: 101, idFactura: 80, idCliente: 10, monto: new Prisma.Decimal(20_000),
      fechaPago: new Date('2026-10-01T10:00:00.000Z'), pasarela: 'Caja local',
      codigoTransaccion: 'TX-1', codigoAutorizacion: 'AUTH-1', comprobantePdfUrl: null, comprobanteEstado: 'PENDIENTE',
    });
    await expect(service.registerIntegrationPayment({
      ...paymentDto,
      fechaPago: '2026-10-01T10:00:00.000Z',
      codigoAutorizacion: 'AUTH-1',
      codigoTransaccion: 'TX-1',
    }, 1)).resolves.toMatchObject({ duplicate: true });
    expect(tx.pago.create).not.toHaveBeenCalled();
  });

  it('rechaza reutilizar codigo_transaccion con contenido incompatible', async () => {
    const { service, tx } = harness(invoice({ pagos: [{ monto: new Prisma.Decimal(10_000) }] }));
    tx.pago.findUnique.mockResolvedValue({
      idPago: 101, idFactura: 80, idCliente: 10, monto: new Prisma.Decimal(10_000),
      fechaPago: new Date('2026-10-01T10:00:00.000Z'), pasarela: 'Caja local',
      codigoTransaccion: 'TX-1', codigoAutorizacion: 'AUTH-1', comprobantePdfUrl: null, comprobanteEstado: 'PENDIENTE',
    });
    await expect(service.registerIntegrationPayment({
      ...paymentDto,
      monto: 5_000,
      fechaPago: '2026-10-01T10:00:00.000Z',
      codigoAutorizacion: 'AUTH-1',
      codigoTransaccion: 'TX-1',
    }, 1)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.pago.create).not.toHaveBeenCalled();
  });

  it.each([
    ['sobrepago', invoice(), 20_000.01, 1],
    ['más de dos decimales', invoice(), 10.001, 1],
    ['factura cerrada', invoice({ estado: 'Anulada' }), 5_000, 1],
    ['factura de otra empresa', invoice({ contrato: { ...invoice().contrato, idEmpresa: 2,
      cliente: { idCliente: 10, idEmpresa: 2, estado: 'Suspendido', importadoMasivo: false } } }), 5_000, 1],
  ])('pago S2S rechaza %s', async (_caseName, currentInvoice, monto, idEmpresa) => {
    const { service, tx } = harness(currentInvoice);
    await expect(service.registerIntegrationPayment({
      ...paymentDto,
      monto,
      fechaPago: '2026-10-01T10:00:00.000Z',
      codigoAutorizacion: 'AUTH-1',
      codigoTransaccion: 'TX-1',
    }, idEmpresa)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.pago.create).not.toHaveBeenCalled();
  });
});

describe('BillingService avisos y suspensión', () => {
  afterEach(() => jest.useRealTimers());
  it('aviso de factura compartida usa empresa contractual en plantilla, log y evento', async () => {
    const current = invoice();
    current.contrato.idEmpresa = 2;
    const notifications: any[] = [];
    const events: any[] = [];
    const tx = {
      cliente: { findUnique: jest.fn().mockResolvedValue(current.contrato.cliente) },
      factura: { findUnique: jest.fn().mockResolvedValue(current) },
      plantillaNotificacion: { findFirst: jest.fn().mockResolvedValue({ idPlantilla: 5, idEmpresa: 2, canal: 'Sistema' }) },
      logNotificacion: { create: jest.fn(async ({ data }) => { const row = { idNotificacion: 1n, ...data }; notifications.push(row); return row; }) },
      eventoGestionComercial: { create: jest.fn(async ({ data }) => { const row = { idEvento: 1, ...data }; events.push(row); return row; }) },
    };
    const prisma = { $transaction: jest.fn(async (work: any) => work(tx)) };
    const service = new BillingService(prisma as never, { record: jest.fn() } as never, new ConfigService({ BILLING_NOTIFICATION_MODE: 'mock' }));
    await service.sendNotification({ idCliente: 10, idFactura: 80, tipo: 'Preventiva' }, { ...commercial, idEmpresa: 2 });
    expect(notifications).toEqual([expect.objectContaining({ idEmpresa: 2, idCliente: 10, estadoEnvio: 'Simulado' })]);
    expect(events).toEqual([expect.objectContaining({ idEmpresa: 2, idCliente: 10, idContrato: 30, idFactura: 80 })]);
    expect(tx.plantillaNotificacion.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ idEmpresa: 2 }) }));
    await expect(service.sendNotification({ idCliente: 10, idFactura: 80, tipo: 'Preventiva' }, commercial)).rejects.toThrow('no pertenece');
    expect(notifications).toHaveLength(1);
    expect(tx.cliente).not.toHaveProperty('update');
  });

  it('overview filtra notificaciones por atribución empresarial, no por identidad global', async () => {
    const rows = [{ idNotificacion: 1n, idEmpresa: 1, idCliente: 10 }, { idNotificacion: 2n, idEmpresa: 2, idCliente: 10 }, { idNotificacion: 3n, idEmpresa: null, idCliente: 10 }];
    const current = invoice(); current.contrato.idEmpresa = 2;
    const prisma = {
      factura: { findMany: jest.fn().mockResolvedValue([current]) },
      logNotificacion: { findMany: jest.fn(async ({ where }) => rows.filter(n => where.idEmpresa === undefined || n.idEmpresa === where.idEmpresa)) },
    };
    const service = new BillingService(prisma as never, {} as never, new ConfigService());
    const result = await service.overview({ ...commercial, idEmpresa: 2 });
    expect(result.notificaciones.map(n => n.idNotificacion)).toEqual(['2']);
    expect(result.morosos[0].cliente).toMatchObject({ estado: null, empresa: null });
    const consolidated = await service.overview({ ...commercial, roles: ['Administrador'] });
    expect(consolidated.notificaciones).toHaveLength(3);
    expect(consolidated.morosos[0].cliente.estado).toBe('Suspendido');
  });
  it('persists WhatsApp and commercial event before dispatch, and transport failure never undoes them',async()=>{
    const events:string[]=[];
    const tx={cliente:{findUnique:jest.fn().mockResolvedValue({idCliente:10,idEmpresa:1,telefono:'+56912345678',nombreCompleto:'QA'})},
      plantillaNotificacion:{findFirst:jest.fn().mockResolvedValue({idPlantilla:1,canal:'WHATSAPP'})},
      eventoGestionComercial:{create:jest.fn(async()=>{events.push('EVENT');return{idEvento:1};})}};
    const prisma={$transaction:jest.fn(async(fn:(client:typeof tx)=>unknown)=>{events.push('BEGIN');const result=await fn(tx);events.push('COMMIT');return result;})};
    const messaging={config:{company:()=>({templates:{AVISO_PREVENTIVO:{locale:'es_CL'}}})},
      enqueue:jest.fn(async()=>{events.push('INTENT');return{notification:{idNotificacion:1n,estadoEnvio:'PENDIENTE'},duplicate:false};}),
      dispatch:jest.fn(async()=>{events.push('HTTP');throw new Error('FAKE_TIMEOUT');})};
    const service=new BillingService(prisma as never,{record:jest.fn()} as never,new ConfigService({BILLING_NOTIFICATION_MODE:'provider'}),undefined,messaging as never);
    expect(await service.sendNotification({idCliente:10,tipo:'Preventiva'},commercial)).toMatchObject({idNotificacion:'1',estadoEnvio:'PENDIENTE'});
    expect(events).toEqual(['BEGIN','INTENT','EVENT','COMMIT','HTTP']);
  });
  it('registra aviso simulado como notificación, evento funcional y auditoría atómica', async () => {
    const current = invoice();
    const tx = {
      cliente: { findUnique: jest.fn().mockResolvedValue(current.contrato.cliente) },
      factura: { findUnique: jest.fn().mockResolvedValue(current) },
      plantillaNotificacion: {
        findFirst: jest.fn().mockResolvedValue({ idPlantilla: 5, canal: 'Sistema' }),
        create: jest.fn(),
      },
      logNotificacion: { create: jest.fn().mockResolvedValue({ idNotificacion: 9n, idCliente: 10, canal: 'Sistema' }) },
      eventoGestionComercial: { create: jest.fn().mockResolvedValue({ idEvento: 44 }) },
    };
    const prisma = { $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const service = new BillingService(prisma as unknown as PrismaService, audit as unknown as AuditService,
      { get: jest.fn().mockReturnValue('mock') } as unknown as ConfigService);

    const result = await service.sendNotification({ idCliente: 10, idFactura: 80, tipo: 'Preventiva' }, commercial);

    expect(result.idNotificacion).toBe('9');
    expect(tx.plantillaNotificacion.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ idEmpresa: 1 }),
    }));
    expect(tx.eventoGestionComercial.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      idEmpresa: 1, idCliente: 10, idFactura: 80, tipo: 'AVISO_PREVENTIVO', estadoGestion: 'REGISTRADO',
    }) });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entidadAfectada: 'evento_gestion_comercial' }), tx);
  });

  it.each(['2026-10-01T12:00:00Z', '2035-10-01T12:00:00Z'])('impide último aviso antes del vencimiento efectivo de una prórroga (reloj %s)', async now => {
    jest.useFakeTimers({ now: new Date(now) });
    const extensionDue = new Date(Date.now() + 9 * 86_400_000);
    const current = invoice({ prorrogasPago: [{ nuevaFecha: extensionDue, estado: 'APROBADA' }] });
    const tx = { cliente: { findUnique: jest.fn().mockResolvedValue(current.contrato.cliente) }, factura: { findUnique: jest.fn().mockResolvedValue(current) } };
    const prisma = { $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) };
    const service = new BillingService(prisma as unknown as PrismaService, { record: jest.fn() } as unknown as AuditService,
      { get: jest.fn() } as unknown as ConfigService);

    await expect(service.sendNotification({ idCliente: 10, idFactura: 80, tipo: 'Ultimo aviso' }, commercial)).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each(['2026-10-01T12:00:00Z', '2035-10-01T12:00:00Z'])('no suspende mientras una prórroga aprobada mantiene la factura vigente (reloj %s)', async now => {
    jest.useFakeTimers({ now: new Date(now) });
    const extensionDue = new Date(Date.now() + 9 * 86_400_000);
    const current = invoice({ prorrogasPago: [{ nuevaFecha: extensionDue, estado: 'APROBADA' }] });
    // Active contract and service: only the approved extension (effective due date) keeps it from being suspended.
    const contract = { ...current.contrato, estado: 'Activo', servicios: current.contrato.servicios.map(item => ({ ...item, estadoOperativo: 'Activo' })), facturas: [current] };
    const tx = { contrato: { findUnique: jest.fn().mockResolvedValue(contract), update: jest.fn() }, cliente: { updateMany: jest.fn() },
      servicioContratado: { updateMany: jest.fn() } };
    const prisma = { $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) };
    const service = new BillingService(prisma as unknown as PrismaService, { record: jest.fn() } as unknown as AuditService,
      { get: jest.fn().mockReturnValue(5) } as unknown as ConfigService);

    await expect(service.suspendContract(30, commercial)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.contrato.update).not.toHaveBeenCalled();
    expect(tx.cliente.updateMany).not.toHaveBeenCalled();
    expect(tx.servicioContratado.updateMany).not.toHaveBeenCalled();
  });
});
