import { ProspectsService } from './prospects.service';

describe('Factibilidad geografica en prospectos', () => {
  const user = { idUsuario: 1, idEmpresa: 1, email: null, nombreCompleto: 'Comercial', roles: ['Comercial'] };
  const location = { latitud: -33.58, longitud: -70.63 };
  const input = { rut: '21600781-6', nombreCompleto: 'Prueba', telefono: '+56912345678', direccion: 'Calle 10, La Pintana', ubicacion: location };

  function setup(coberturaComercial = true, pipeline = 'Prospecto Nuevo', withMicrozone = false) {
    const prospect = { idProspecto: 7, idEmpresa: 1, direccion: input.direccion, estadoPipeline: pipeline, latitud: null, longitud: null, idZonaPago: null };
    const prisma = {
      prospecto: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(prospect),
        findUniqueOrThrow: jest.fn(),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...prospect, ...data })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...prospect, ...data })),
      },
      cliente: { findUnique: jest.fn().mockResolvedValue(null) },
      cotizacion: { updateMany: jest.fn() },
      contrato: { findFirst: jest.fn().mockResolvedValue(null) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(),
    };
    prisma.prospecto.findUniqueOrThrow.mockImplementation(async () => prisma.prospecto.findUnique());
    prisma.$transaction.mockImplementation(callback => callback(prisma));
    const coverage = { check: jest.fn().mockResolvedValue({
      estado: coberturaComercial ? 'FACTIBLE' : 'NO_FACTIBLE',
      coberturaComercial,
      zona: coberturaComercial ? { idZonaPago: 10 } : null,
      microzona: coberturaComercial && withMicrozone ? { idZonaPago: 11 } : null,
      planes: [],
      tecnica: { estado: 'PENDIENTE', proveedor: 'NINGUNO', traceId: 'trace' },
      ubicacion: location,
      cajas: [],
      motivo: coberturaComercial ? 'Cobertura disponible' : 'Fuera de cobertura',
      consultadoEn: new Date().toISOString(),
    }) };
    const audit = { record: jest.fn() };
    const service = new ProspectsService(prisma as never, audit as never, {} as never, coverage as never, {} as never);
    return { service, prisma, coverage, audit };
  }

  it('edita datos de contacto sin exigir ubicación ni alterar factibilidad', async () => {
    const { service, prisma, coverage, audit } = setup();
    const result = await service.update(7, { nombreCompleto: 'Contacto QA', telefono: '+56900000003', email: null }, user);
    expect(result).toMatchObject({ nombreCompleto: 'Contacto QA', telefono: '+56900000003', email: null, estadoPipeline: 'Prospecto Nuevo' });
    expect(coverage.check).not.toHaveBeenCalled();
    expect(prisma.prospecto.update.mock.calls[0][0].data).not.toHaveProperty('latitud');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'ACTUALIZAR_DATOS_PROSPECTO' }), prisma);
  });

  it('edita un perdido conservando el estado y admite contratos anulados como historial', async () => {
    const { service, prisma } = setup(true, 'Perdido');
    const result = await service.update(7, { nombreCompleto: 'Contacto actualizado', ubicacion: location }, user);
    expect(result).toMatchObject({ nombreCompleto: 'Contacto actualizado', estadoPipeline: 'Perdido' });
    expect(prisma.contrato.findFirst).toHaveBeenCalledWith({ where: { idProspecto: 7, estado: { notIn: ['Baja', 'Anulado'] } } });
    expect(prisma.prospecto.update.mock.calls[0][0].data).not.toHaveProperty('estadoPipeline');
  });

  it('la cobertura de un prospecto reactivado ignora contratos cerrados y exige una nueva comprobación', async () => {
    const { service, prisma } = setup();
    const result = await service.verifyTomodat(7, location, user);
    expect(result.estadoPipeline).toBe('Factible');
    expect(prisma.contrato.findFirst).toHaveBeenCalledWith({ where: { idProspecto: 7, estado: { notIn: ['Baja', 'Anulado'] } } });
    expect(prisma.cotizacion.updateMany).toHaveBeenCalled();
  });

  it('editar un prospecto cotizado invalida la cotización anterior y reinicia en Factible', async () => {
    const { service, prisma, coverage, audit } = setup(true, 'Cotizacion Enviada');
    const original = { ...await prisma.prospecto.findUnique(), latitud: location.latitud, longitud: location.longitud,
      nombreCompleto: 'Prospecto cotizado', telefono: '+56912345678', email: 'qa@example.invalid', comuna: null, region: null };
    prisma.prospecto.findUnique.mockResolvedValue(original);
    prisma.prospecto.findUniqueOrThrow.mockResolvedValue(original);
    const result = await service.update(7, { nombreCompleto: 'Prospecto actualizado', ubicacion: location }, user);

    expect(coverage.check).toHaveBeenCalledWith(1, location, user);
    expect(prisma.cotizacion.updateMany).toHaveBeenCalledWith({ where: { idProspecto: 7 }, data: { factibilidadVerificada: false } });
    expect(prisma.prospecto.update.mock.calls[0][0].data.estadoPipeline).toBe('Factible');
    expect(result.estadoPipeline).toBe('Factible');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      valorNuevo: expect.objectContaining({ cotizacionesAnterioresInvalidas: true, estadoPipeline: 'Factible' }),
    }), prisma);
  });

  it('no permite editar una cotización sin volver a validar la ubicación', async () => {
    const { service, prisma, coverage } = setup(true, 'Cotizacion Enviada');
    await expect(service.update(7, { telefono: '+56900000003' }, user)).rejects.toMatchObject({ status: 400 });
    expect(coverage.check).not.toHaveBeenCalled();
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
    expect(prisma.cotizacion.updateMany).not.toHaveBeenCalled();
  });

  it('rechaza una edición de contacto si se crea un contrato concurrentemente', async () => {
    const { service, prisma } = setup();
    prisma.contrato.findFirst.mockResolvedValue({ idContrato: 30 });
    await expect(service.update(7, { telefono: '+56900000003' }, user)).rejects.toMatchObject({ status: 400 });
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
  });

  it('detecta cambios concurrentes del contacto y conserva los datos', async () => {
    const { service, prisma } = setup();
    const original = await prisma.prospecto.findUnique();
    prisma.prospecto.findUniqueOrThrow.mockResolvedValue({ ...original, telefono: '+56900000009' });
    await expect(service.update(7, { telefono: '+56900000003' }, user)).rejects.toMatchObject({ status: 409 });
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
  });

  it('crea como Factible dentro de cobertura general y genera evidencia interna', async () => {
    const { service, prisma, coverage, audit } = setup();
    const result = await service.create(input, user);

    expect(coverage.check).toHaveBeenCalledWith(1, location, user);
    expect(result.estadoPipeline).toBe('Factible');
    const data = prisma.prospecto.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ latitud: location.latitud, longitud: location.longitud, idZonaPago: 10 });
    expect(data.cotizaciones).toEqual({ create: { factibilidadVerificada: true } });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      valorNuevo: expect.objectContaining({ cobertura: expect.objectContaining({ estado: 'FACTIBLE' }) }),
    }));
  });

  it('prefiere la microzona como idZonaPago cuando el punto pertenece a ella', async () => {
    const { service, prisma } = setup(true, 'Prospecto Nuevo', true);

    expect((await service.create(input, user)).estadoPipeline).toBe('Factible');
    expect(prisma.prospecto.create.mock.calls[0][0].data.idZonaPago).toBe(11);
  });

  it('crea como No Factible fuera de cobertura general sin evidencia positiva', async () => {
    const { service, prisma } = setup(false);

    expect((await service.create(input, user)).estadoPipeline).toBe('No Factible');
    const data = prisma.prospecto.create.mock.calls[0][0].data;
    expect(data.idZonaPago).toBeNull();
    expect(data.cotizaciones).toBeUndefined();
  });

  it.each([
    ['Factible', false, 'No Factible', null],
    ['No Factible', true, 'Factible', 10],
  ])('actualiza un prospecto %s con una dirección de distinta cobertura', async (previousStatus, covered, nextStatus, zoneId) => {
    const { service, prisma, coverage } = setup(covered, previousStatus);
    const previous = await prisma.prospecto.findUnique();
    prisma.prospecto.findUnique.mockResolvedValue({
      ...previous, latitud: -33.475, longitud: -70.675, idZonaPago: covered ? null : 20,
    });
    const result = await service.update(7, { direccion: 'Avenida Grecia 2001', ubicacion: location }, user);
    expect(coverage.check).toHaveBeenCalledWith(1, location, user);
    expect(result).toMatchObject({ direccion: 'Avenida Grecia 2001', ...location, estadoPipeline: nextStatus, idZonaPago: zoneId });
    expect(prisma.cotizacion.updateMany).toHaveBeenCalledWith({
      where: { idProspecto: 7 }, data: { factibilidadVerificada: false },
    });
    expect(prisma.prospecto.update.mock.calls[0][0].data.cotizaciones).toEqual(
      covered ? { create: { factibilidadVerificada: true } } : undefined,
    );
  });

  it('guarda la factibilidad actual aunque el editor mantenga el punto', async () => {
    const { service, prisma } = setup(false, 'Factible');
    const previous = await prisma.prospecto.findUnique();
    prisma.prospecto.findUnique.mockResolvedValue({ ...previous, ...location, idZonaPago: 20 });

    const result = await service.update(7, { ubicacion: location }, user);
    expect(result).toMatchObject({ ...location, estadoPipeline: 'No Factible', idZonaPago: null });
    expect(prisma.cotizacion.updateMany).toHaveBeenCalledTimes(1);
  });

  it('sin ubicacion registra el prospecto como Prospecto Nuevo sin consultar cobertura', async () => {
    const { service, coverage } = setup();

    expect((await service.create({ ...input, ubicacion: undefined }, user)).estadoPipeline).toBe('Prospecto Nuevo');
    expect(coverage.check).not.toHaveBeenCalled();
  });

  it('el endpoint legacy usa cobertura comercial y registra Factible sin TomoDAT', async () => {
    const { service, prisma, coverage, audit } = setup();

    expect((await service.verifyTomodat(7, location, user)).estadoPipeline).toBe('Factible');
    expect(coverage.check).toHaveBeenCalledWith(1, location, user);
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      accion: 'VERIFICAR_FACTIBILIDAD',
      valorNuevo: expect.objectContaining({ origen: 'COBERTURA_COMERCIAL' }),
    }), prisma);
  });

  it('el endpoint manual no puede marcar No Factible un punto dentro de cobertura', async () => {
    const { service, prisma, coverage } = setup();
    prisma.prospecto.findUnique.mockResolvedValue({
      idProspecto: 7,
      idEmpresa: 1,
      direccion: input.direccion,
      estadoPipeline: 'Prospecto Nuevo',
      latitud: location.latitud,
      longitud: location.longitud,
      idZonaPago: 10,
    });

    const result = await service.verifyFeasibility(7, { resultado: 'No Factible' }, user);

    expect(result.estadoPipeline).toBe('Factible');
    expect(coverage.check).toHaveBeenCalledWith(1, location, user);
  });

  it('el endpoint manual no puede marcar Factible un punto fuera de cobertura', async () => {
    const { service, prisma, coverage } = setup(false);
    prisma.prospecto.findUnique.mockResolvedValue({
      idProspecto: 7,
      idEmpresa: 1,
      direccion: input.direccion,
      estadoPipeline: 'Prospecto Nuevo',
      latitud: location.latitud,
      longitud: location.longitud,
      idZonaPago: null,
    });

    const result = await service.verifyFeasibility(7, { resultado: 'Factible' }, user);

    expect(result.estadoPipeline).toBe('No Factible');
    expect(coverage.check).toHaveBeenCalledWith(1, location, user);
  });

  it('la revision fuera de cobertura invalida evidencias anteriores dentro de una transaccion', async () => {
    const { service, prisma } = setup(false, 'Factible');

    expect((await service.verifyTomodat(7, location, user)).estadoPipeline).toBe('No Factible');
    expect(prisma.cotizacion.updateMany).toHaveBeenCalledWith({ where: { idProspecto: 7 }, data: { factibilidadVerificada: false } });
    const feasibilityUpdate = prisma.prospecto.update.mock.calls.find(call => call[0].data.estadoPipeline === 'No Factible');
    expect(feasibilityUpdate?.[0].data.cotizaciones).toBeUndefined();
  });

  it('un contrato creado mientras se consulta cobertura bloquea la actualización sin escrituras parciales', async () => {
    const { service, prisma } = setup();
    prisma.contrato.findFirst.mockResolvedValue({ idContrato: 30 });
    await expect(service.verifyTomodat(7, location, user)).rejects.toThrow('factibilidad contratada');
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
    expect(prisma.cotizacion.updateMany).not.toHaveBeenCalled();
  });

  it.each([{ idEmpresa: 2 }, { estadoPipeline: 'Cotizacion Enviada' }, { latitud: -32 }])
  ('cambio concurrente durante cobertura %j produce conflicto sin alterar estado', async change => {
    const { service, prisma } = setup();
    const original = await prisma.prospecto.findUnique();
    prisma.prospecto.findUniqueOrThrow.mockResolvedValue({ ...original, ...change });
    await expect(service.verifyTomodat(7, location, user)).rejects.toMatchObject({ status: 409 });
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
  });

  it.each(['verifyTomodat', 'verifyFeasibility'] as const)('%s conserva el snapshot previo a consultar cobertura', async method => {
    const { service, prisma, coverage } = setup();
    const original = { ...await prisma.prospecto.findUnique(), ...location };
    prisma.prospecto.findUnique.mockResolvedValue(original);
    const checked = await coverage.check();
    coverage.check.mockImplementation(async () => {
      prisma.prospecto.findUnique.mockResolvedValue({ ...original, comuna: 'Otra comuna' });
      return checked;
    });
    const operation = method === 'verifyTomodat'
      ? service.verifyTomodat(7, location, user)
      : service.verifyFeasibility(7, { resultado: 'Factible' }, user);
    await expect(operation).rejects.toMatchObject({ status: 409 });
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
    expect(prisma.cotizacion.updateMany).not.toHaveBeenCalled();
  });

  it.each(['Cotizacion Enviada', 'Pendiente firma', 'Servicio Activo', 'Perdido'])('no retrocede procesos avanzados o cerrados (%s)', async status => {
    const { service, prisma, coverage } = setup(false, status);
    await expect(service.verifyTomodat(7, location, user)).rejects.toThrow('antes de cotizar');
    expect(coverage.check).not.toHaveBeenCalled();
    expect(prisma.prospecto.update).not.toHaveBeenCalled();
  });
});
