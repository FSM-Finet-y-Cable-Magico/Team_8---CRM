import { ConfigService } from '@nestjs/config';
import { effectiveCrmRoles } from './module-access';
import { normalizeStaffRut, validateGrants, ModuleGrant } from './module-access.policy';
import { UsersService } from './users.service';

const config = new ConfigService({ CENTRAL_USER_ACCESS_ENABLED: 'true', CENTRAL_USER_READY_MODULES: 'CRM,INVENTARIO,TERRENO' });
const actor = { idUsuario: 1, idEmpresa: null, roles: ['Administrador'], email: 'admin@test.invalid', nombreCompleto: 'Admin' };
const grant: ModuleGrant = { modulo: 'TERRENO', perfil: 'TECNICO', idEmpresa: 1 };
const dto = { nombreCompleto: 'Técnico', email: 'tecnico@test.invalid', nombreUsuario: 'tecnico.uno', rut: '12.345.678-5', idEmpresa: 1, activo: true, accesos: [grant], roleId: 0 };
function setup() {
  const target = { idUsuario: 2, nombreCompleto: dto.nombreCompleto, email: dto.email, nombreUsuario: dto.nombreUsuario, rut: '123456785', idEmpresa: 1, activo: true, versionSesion: 3,
    usuarioRoles: [], gestionAccesos: { version: 2, accesos: [{ modulo: 'CRM', perfil: 'Comercial', idEmpresa: 1 }, { ...grant }] } };
  const db = { $queryRaw: jest.fn(), $transaction: jest.fn(),
    usuario: { findUnique: jest.fn().mockResolvedValue(target), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ idUsuario: 3 }), update: jest.fn().mockResolvedValue({ idUsuario: 2 }) },
    empresa: { findUnique: jest.fn().mockResolvedValue({ idEmpresa: 1 }) },
    rol: { findUnique: jest.fn().mockResolvedValue({ idRol: 2, nombreRol: 'Comercial' }) },
    usuarioGestionAccesos: { findUnique: jest.fn().mockResolvedValue(target.gestionAccesos), upsert: jest.fn(), update: jest.fn() },
    usuarioAccesoModulo: { upsert: jest.fn(), delete: jest.fn() },
    usuarioRol: { deleteMany: jest.fn(), create: jest.fn() }, logAuditoria: { create: jest.fn() } };
  db.$transaction.mockImplementation(fn => fn(db));
  const mail = { sendUserAccessLink: jest.fn().mockResolvedValue({ status: 'sent' }) };
  return { db, target, mail, service: new UsersService(db as never, mail as never, config) };
}

describe('SC-168: concesiones por módulo', () => {
  it('normaliza un RUT con DV válido y rechaza uno inválido', () => {
    expect(normalizeStaffRut('12.345.678-5')).toBe('123456785');
    expect(() => normalizeStaffRut('12.345.678-1')).toThrow('RUT');
  });
  it('no acepta Soporte como Jefe Técnico ni dos perfiles de FSM', () => {
    expect(() => validateGrants([{ ...grant, perfil: 'Soporte' }], 1, ['TERRENO'])).toThrow('Perfil');
    expect(() => validateGrants([grant, { ...grant, perfil: 'JEFE_TECNICO' }], 1, ['TERRENO'])).toThrow('solo perfil');
  });
  it('conserva Jefe Técnico solo cuando ya estaba asignado al mismo acceso', () => {
    const retired = { ...grant, perfil: 'JEFE_TECNICO' };
    expect(() => validateGrants([retired], 1, ['TERRENO'])).toThrow('Perfil');
    expect(() => validateGrants([retired], 1, ['TERRENO'], [retired])).not.toThrow();
    expect(() => validateGrants([retired], 1, ['TERRENO'], [{ ...retired, idEmpresa: 2 }])).toThrow('Perfil');
  });
  it('rechaza módulos no preparados y empresas distintas', () => {
    expect(() => validateGrants([grant], 1, ['CRM'])).toThrow('módulo');
    expect(() => validateGrants([{ ...grant, idEmpresa: 2 }], 1, ['TERRENO'])).toThrow('empresa');
  });
  it('un ADMIN de Inventario no hereda acceso CRM aunque haya un rol global Administrador', async () => {
    const { db } = setup(); db.usuarioGestionAccesos.findUnique.mockResolvedValue({ version: 1, accesos: [{ modulo: 'INVENTARIO', perfil: 'ADMIN', idEmpresa: 1 }] });
    await expect(effectiveCrmRoles(db as never, config, 2, 1, ['Administrador'])).resolves.toEqual([]);
  });
  it('una identidad gestionada sin concesiones permanece sin acceso; el legado conserva su lectura', async () => {
    const { db } = setup(); db.usuarioGestionAccesos.findUnique.mockResolvedValueOnce({ version: 1, accesos: [] }).mockResolvedValueOnce(null);
    await expect(effectiveCrmRoles(db as never, config, 2, 1, ['Administrador'])).resolves.toEqual([]);
    await expect(effectiveCrmRoles(db as never, config, 2, 1, ['Administrador'])).resolves.toEqual(['Administrador']);
  });
  it('apagar las escrituras no devuelve permisos globales a una cuenta gestionada', async () => {
    const { db } = setup(); db.usuarioGestionAccesos.findUnique.mockResolvedValue({ version: 1, accesos: [] });
    await expect(effectiveCrmRoles(db as never, new ConfigService({}), 2, 1, ['Administrador'])).resolves.toEqual([]);
  });
  it('un fallo al leer concesiones nunca recurre al rol administrador heredado', async () => {
    const { db } = setup(); db.usuarioGestionAccesos.findUnique.mockRejectedValue(new Error('fallo privado'));
    await expect(effectiveCrmRoles(db as never, config, 2, 1, ['Administrador'])).rejects.toThrow('verificar el acceso');
  });
  it('completar invitación deja ambas marcas temporales resueltas y revoca el enlace', async () => {
    const { service, db, target } = setup();
    Object.assign(target, { accesoPendiente: true, activo: false });
    await service.completeAccess('x'.repeat(43), 'Clave-final-prueba-123');
    expect(db.usuario.update.mock.calls[0][0].data).toMatchObject({ accesoPendiente: false, activo: true, esPasswordTemporal: false, debeCambiarPassword: false, bloqueadoHasta: null, enlaceAccesoHash: null, versionSesion: 4 });
  });
  it('crea el técnico pendiente con alias y RUT, sin asignar roles globales', async () => {
    const { service, db, mail } = setup();
    await expect(service.create(dto, actor)).resolves.toMatchObject({ idUsuario: 3, activo: false, accesoPendiente: true });
    expect(db.usuario.create.mock.calls[0][0].data).toMatchObject({ nombreUsuario: 'tecnico.uno', rut: '123456785', esPasswordTemporal: false, debeCambiarPassword: false });
    expect(db.usuarioRol.create).not.toHaveBeenCalled(); expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    expect(db.usuarioAccesoModulo.upsert.mock.calls[0][0].create).toMatchObject({ idUsuario: 3, ...grant });
    expect(mail.sendUserAccessLink).toHaveBeenCalledTimes(1);
  });
  it('rechaza técnico sin RUT y alta sin accesos antes de crear o enviar', async () => {
    const { service, db, mail } = setup();
    await expect(service.create({ ...dto, rut: undefined }, actor)).rejects.toThrow('RUT');
    await expect(service.create({ ...dto, accesos: [] }, actor)).rejects.toThrow('acceso');
    expect(db.usuario.create).not.toHaveBeenCalled(); expect(mail.sendUserAccessLink).not.toHaveBeenCalled();
  });
  it('editar FSM no borra CRM ni cambia contraseña o roles compartidos', async () => {
    const { service, db } = setup();
    await service.save(2, { ...dto, accessVersion: 2, accesos: [{ ...grant, perfil: 'ADMIN' }] }, actor);
    expect(db.usuarioAccesoModulo.upsert).toHaveBeenCalledTimes(1);
    expect(db.usuarioAccesoModulo.upsert.mock.calls[0][0].where.idUsuario_modulo.modulo).toBe('TERRENO');
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled(); expect(db.usuario.update.mock.calls[0][0].data).not.toHaveProperty('passwordHash');
  });
  it('rechaza formularios antiguos y actores fuera de empresa antes de escribir', async () => {
    const { service, db } = setup();
    await expect(service.save(2, { ...dto, accessVersion: 1 }, actor)).rejects.toThrow('accesos cambiaron');
    await expect(service.save(2, { ...dto, accessVersion: 2 }, { ...actor, idEmpresa: 2 })).rejects.toThrow('otra empresa');
    expect(db.usuario.update).not.toHaveBeenCalled();
  });
  it('revoca solo la concesión pedida, conserva la identidad y audita al actor', async () => {
    const { service, db } = setup();
    await service.revokeModule(2, 'TERRENO', 2, actor);
    expect(db.usuarioAccesoModulo.delete).toHaveBeenCalledWith({ where: { idUsuario_modulo: { idUsuario: 2, modulo: 'TERRENO' } } });
    expect(db.usuario.update.mock.calls[0][0].data).toEqual({ versionSesion: 4 });
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    expect(db.logAuditoria.create.mock.calls[0][0].data).toMatchObject({ idUsuario: 1, accion: 'REVOCAR_ACCESO_USUARIO' });
  });
  it('no reutiliza la edición heredada para modificar una cuenta gestionada', async () => {
    const { service } = setup();
    await expect(service.save(2, { ...dto, accesos: undefined, roleId: 2 }, actor)).rejects.toThrow('accesos por módulo');
  });
  it('protege al último administrador CRM gestionado aunque no tenga rol global', async () => {
    const { service, db, target } = setup();
    target.gestionAccesos.accesos[0].perfil = 'Administrador';
    await expect(service.revokeModule(2, 'CRM', 2, actor)).rejects.toThrow('administrador activo');
    expect(db.usuarioAccesoModulo.delete).not.toHaveBeenCalled();
  });
  it('incorpora una cuenta existente solo por revisión explícita, con el mismo ID y sin sustituir roles o clave', async () => {
    const { service, db, target } = setup();
    Object.assign(target, { gestionAccesos: null, usuarioRoles: [{ rol: { nombreRol: 'Comercial' } }] });
    await expect(service.save(2, { ...dto, accessVersion: 0 }, actor)).rejects.toThrow('Revisa los accesos');
    await expect(service.save(2, { ...dto, accessVersion: 0, adoptLegacy: true }, actor)).resolves.toMatchObject({ idUsuario: 2, accessVersion: 1 });
    expect(db.usuario.create).not.toHaveBeenCalled(); expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    expect(db.usuario.update.mock.calls[0][0].data).not.toHaveProperty('passwordHash');
    expect(db.usuarioAccesoModulo.upsert.mock.calls[0][0].create.idUsuario).toBe(2);
  });
  it('no incorpora cuentas heredadas antes de preparar todos los consumidores', async () => {
    const { db, target, mail } = setup();
    Object.assign(target, { gestionAccesos: null, usuarioRoles: [] });
    const service = new UsersService(db as never, mail as never, new ConfigService({ CENTRAL_USER_ACCESS_ENABLED: 'true', CENTRAL_USER_READY_MODULES: 'CRM' }));
    await expect(service.save(2, { ...dto, accessVersion: 0, adoptLegacy: true, accesos: [{ modulo: 'CRM', perfil: 'Comercial', idEmpresa: 1 }] }, actor)).rejects.toThrow('prepara todos los módulos');
    expect(db.usuario.update).not.toHaveBeenCalled();
  });
  it('una cuenta gestionada conserva las marcas finales explícitas aunque se suspendan nuevas escrituras', async () => {
    const { db, target, mail } = setup();
    Object.assign(target, { accesoPendiente: true, activo: false });
    const service = new UsersService(db as never, mail as never, new ConfigService({}));
    await service.completeAccess('x'.repeat(43), 'Clave-final-prueba-123');
    expect(db.usuario.update.mock.calls[0][0].data).toMatchObject({ esPasswordTemporal: false, debeCambiarPassword: false, activo: true, accesoPendiente: false });
  });
});
