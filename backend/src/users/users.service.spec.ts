import { UsersService } from './users.service';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'node:crypto';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { UserStatusDto } from './dto/save-user.dto';
import { Prisma } from '@prisma/client';
const admin = { idUsuario: 1, idEmpresa: null, email: 'admin@test.local', nombreCompleto: 'Admin', roles: ['Administrador'] };
const dto = { nombreCompleto: 'Usuario', email: 'USER@test.local', roleId: 2, idEmpresa: 1, activo: true };
function setup() {
  const target = { idUsuario: 2, activo: true, email: 'user@test.local', idEmpresa: 1, usuarioRoles: [{ rol: { nombreRol: 'Administrador' } }] };
  const db = { $queryRaw: jest.fn(), $executeRaw: jest.fn(), $transaction: jest.fn(), rol: { findMany: jest.fn(), findUnique: jest.fn().mockResolvedValue({ idRol: 2, nombreRol: 'Comercial' }) }, empresa: { findUnique: jest.fn().mockResolvedValue({ idEmpresa: 1 }) },
    usuario: { updateMany: jest.fn(), findUnique: jest.fn().mockResolvedValue(target), findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ idUsuario: 3 }), update: jest.fn().mockResolvedValue({ idUsuario: 2 }), delete: jest.fn().mockResolvedValue({ idUsuario: 2 }) }, usuarioRol: { create: jest.fn(), deleteMany: jest.fn() }, logAuditoria: { create: jest.fn() } };
  Object.assign(db, { usuarioGestionAccesos: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) } });
  db.$transaction.mockImplementation(fn => fn(db));
  const mail = { sendUserAccessLink: jest.fn().mockResolvedValue({ status: 'sent' }) };
  return { db, target, mail, service: new UsersService(db as never, mail as never, { get: jest.fn() } as never) };
}
describe('Usuarios internos', () => {
  it('lista cuentas existentes cuando falta la columna de activación', async () => {
    const { service, db, target } = setup();
    db.usuario.findMany
      .mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('columna ausente', { code: 'P2022', clientVersion: Prisma.prismaVersion.client }))
      .mockResolvedValueOnce([target]);
    await expect(service.list()).resolves.toMatchObject([{ idUsuario: 2, activo: true, accesoPendiente: false }]);
    expect(db.usuario.findMany.mock.calls[1][0].select).not.toHaveProperty('accesoPendiente');
  });
  it('el cambio de estado valida solo un booleano y no exige correo, empresa o perfil', async () => {
    expect(await validate(plainToInstance(UserStatusDto, { activo: false }))).toEqual([]);
    expect(await validate(plainToInstance(UserStatusDto, { activo: 'false' }))).not.toEqual([]);
  });
  it('desactiva un usuario sin correo sin cambiar datos, empresa ni sus múltiples perfiles', async () => {
    const { service, db, target } = setup();
    Object.assign(target, { email: null, idEmpresa: null, versionSesion: null, usuarioRoles: [{ rol: { nombreRol: 'SUPERUSUARIO' } }, { rol: { nombreRol: 'Inventario' } }] });
    db.usuario.findMany.mockResolvedValue([{ usuarioRoles: [{ rol: { nombreRol: 'Administrador' } }] }]);
    await expect(service.setActive(2, false, admin)).resolves.toMatchObject({ activo: false, sesionesRevocadas: true });
    expect(db.usuario.update).toHaveBeenCalledWith({ where: { idUsuario: 2 }, data: { activo: false, enlaceAccesoHash: null, enlaceAccesoVence: null, versionSesion: { increment: 1 } } });
    expect(db.usuario.updateMany).toHaveBeenCalledWith({ where: { idUsuario: 2, versionSesion: null }, data: { versionSesion: 0 } });
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    expect(db.usuarioRol.create).not.toHaveBeenCalled();
    expect(db.rol.findUnique).not.toHaveBeenCalled();
    expect(db.logAuditoria.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ accion: 'DESACTIVAR_USUARIO' }) }));
  });
  it('el cambio de estado conserva la protección de la propia cuenta y del último administrador', async () => {
    const { service, db } = setup();
    await expect(service.setActive(1, false, admin)).rejects.toThrow('propia');
    await expect(service.setActive(2, false, admin)).rejects.toThrow('administrador activo');
    expect(db.usuario.update).not.toHaveBeenCalled();
    expect(db.usuario.findMany.mock.calls[0][0].where.OR).toEqual([{ activo: true }, { activo: null }]);
  });
  it('reactiva cuentas sin correo o perfiles y no permite reactivar las eliminadas', async () => {
    const { service, target, db } = setup();
    Object.assign(target, { activo: false, email: null, usuarioRoles: [] });
    await expect(service.setActive(2, true, admin)).resolves.toMatchObject({ activo: true });
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    Object.assign(target, { fechaEliminacion: new Date() });
    await expect(service.setActive(2, true, admin)).rejects.toThrow('Usuario no encontrado');
  });
  it('un cambio de estado repetido no revoca sesiones ni repite auditoría', async () => {
    const { service, db } = setup();
    await expect(service.setActive(2, true, admin)).resolves.toMatchObject({ sesionesRevocadas: false });
    expect(db.usuario.update).not.toHaveBeenCalled();
    expect(db.logAuditoria.create).not.toHaveBeenCalled();
  });
  it('impide desactivar la propia cuenta', async () => { const { service } = setup(); await expect(service.save(1, { ...dto, activo: false }, admin)).rejects.toThrow('propia'); });
  it('protege al último administrador activo', async () => { const { service, db } = setup(); await expect(service.save(2, { ...dto, activo: false }, admin)).rejects.toThrow('administrador activo'); expect(db.usuario.update).not.toHaveBeenCalled(); });
  it('exige empresa para un perfil comercial', async () => { const { service } = setup(); await expect(service.save(2, { ...dto, idEmpresa: undefined }, admin)).rejects.toThrow('empresa'); });
  it('crea una cuenta pendiente y envía un enlace cuyo token no se guarda en claro', async () => {
    const { service, db, mail } = setup();
    const result = await service.create(dto, admin);
    expect(result).toMatchObject({ activo: false, accesoPendiente: true, correo: 'sent' });
    const saved = db.usuario.create.mock.calls[0][0].data;
    const sent = mail.sendUserAccessLink.mock.calls[0][0];
    const url = new URL(sent.link);
    const token = url.hash.slice(1);
    expect(url.pathname).toBe('/definir-contrasena');
    expect(sent).toMatchObject({ to: 'user@test.local', idEmpresa: 1, activation: true });
    expect(saved.enlaceAccesoHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    expect(db.usuarioRol.create).toHaveBeenCalledWith({ data: { idUsuario: 3, idRol: dto.roleId } });
    expect(result).not.toHaveProperty('passwordHash');
    expect(JSON.stringify([result, db.logAuditoria.create.mock.calls])).not.toContain(token);
  });
  it.each(['Terreno', 'Administrador'])('guarda el alias y envía la invitación del perfil %s', async nombreRol => {
    const { service, db, mail } = setup();
    db.rol.findUnique.mockResolvedValue({ idRol: 2, nombreRol });
    const result = await service.create({ ...dto, nombreUsuario: 'jan.guerrero' }, admin);
    expect(result).toMatchObject({ nombreUsuario: 'jan.guerrero', activo: false, accesoPendiente: true, correo: 'sent', role: nombreRol });
    const { data } = db.usuario.create.mock.calls[0][0];
    expect(data).toMatchObject({ nombreUsuario: 'jan.guerrero', esPasswordTemporal: false, accesoPendiente: true });
    expect(mail.sendUserAccessLink).toHaveBeenCalledWith(expect.objectContaining({ to: 'user@test.local', activation: true }));
  });
  it.each(['Terreno', 'Administrador'])('exige alias y empresa para dar de alta %s', async nombreRol => {
    const { service, db } = setup();
    db.rol.findUnique.mockResolvedValue({ idRol: 2, nombreRol });
    await expect(service.create(dto, admin)).rejects.toThrow('nombre de usuario de Terreno');
    await expect(service.create({ ...dto, nombreUsuario: 'jan_guerrero' }, admin)).rejects.toThrow('nombre.apellido');
    await expect(service.create({ ...dto, nombreUsuario: 'jan.guerrero', idEmpresa: undefined }, admin)).rejects.toThrow('empresa');
    expect(db.usuario.create).not.toHaveBeenCalled();
  });
  it.each(['SUPERUSUARIO', 'JEFE_TECNICO'])('retira %s del catálogo y rechaza nuevas asignaciones', async nombreRol => {
    const { service, db, mail } = setup();
    const retired = { idRol: 2, nombreRol };
    const current = { idRol: 4, nombreRol: 'Administrador' };
    db.rol.findMany.mockResolvedValue([retired, current]);
    db.rol.findUnique.mockResolvedValue(retired);
    await expect(service.roles()).resolves.toEqual([current]);
    await expect(service.create({ ...dto, nombreUsuario: 'jan.guerrero' }, admin)).rejects.toThrow('ya no se puede asignar');
    expect(db.usuarioRol.create).not.toHaveBeenCalled();
    expect(mail.sendUserAccessLink).not.toHaveBeenCalled();
  });
  it('conserva el perfil retirado de una cuenta que ya lo tiene', async () => {
    const { service, db, target } = setup();
    db.rol.findUnique.mockResolvedValue({ idRol: 2, nombreRol: 'JEFE_TECNICO' });
    Object.assign(target, { nombreUsuario: 'jefe.prueba', usuarioRoles: [{ idRol: 2, rol: { nombreRol: 'JEFE_TECNICO' } }] });
    await expect(service.save(2, dto, admin)).resolves.toMatchObject({ role: 'JEFE_TECNICO' });
    expect(db.usuarioRol.create).not.toHaveBeenCalled();
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
  });
  it('crea una cuenta nueva con el correo que aún tenía una cuenta eliminada', async () => {
    const { service, db, target } = setup();
    const deleted = { ...target, email: target.email as string | null, fechaEliminacion: new Date() };
    db.usuario.updateMany.mockImplementation(async ({ where, data }) => {
      if (where.email === deleted.email && where.fechaEliminacion?.not === null) {
        deleted.email = data.email;
      }
    });
    db.usuario.create.mockImplementation(async ({ data }) => {
      if (deleted.email === data.email) {
        throw new Prisma.PrismaClientKnownRequestError('correo ocupado', { code: 'P2002', clientVersion: Prisma.prismaVersion.client });
      }
      return { idUsuario: 3 };
    });

    await expect(service.create(dto, admin)).resolves.toMatchObject({ idUsuario: 3, email: 'user@test.local', accesoPendiente: true });
    expect(deleted.email).toBeNull();
    expect(db.usuario.update).not.toHaveBeenCalled();
  });
  it('emite un enlace de restablecimiento y revoca las sesiones al usarlo una sola vez', async () => {
    const { service, db, mail, target } = setup();
    await expect(service.requestAccessLink(2, admin)).resolves.toEqual({ correo: 'sent' });
    const { data: issued } = db.usuario.update.mock.calls[0][0];
    expect(issued).not.toHaveProperty('passwordHash');
    expect(mail.sendUserAccessLink.mock.calls[0][0].activation).toBeFalsy();
    const token = new URL(mail.sendUserAccessLink.mock.calls[0][0].link).hash.slice(1);
    let stored = { ...target, ...issued, versionSesion: null };
    db.usuario.findUnique.mockImplementation(async ({ where }) =>
      where.enlaceAccesoHash === stored.enlaceAccesoHash && stored.enlaceAccesoVence > where.enlaceAccesoVence.gt ? stored : null);
    db.usuario.update.mockImplementation(async ({ data }) => { stored = { ...stored, ...data }; return stored; });
    await expect(service.completeAccess(token, 'á'.repeat(40))).rejects.toThrow('72 bytes');
    const password = 'Prueba-local-12345';
    await expect(service.completeAccess(token, password)).resolves.toEqual({ ok: true });
    expect(db.usuario.update.mock.calls[1][0].data).toMatchObject({ activo: true, accesoPendiente: false, versionSesion: 1, enlaceAccesoHash: null });
    expect(await bcrypt.compare(password, db.usuario.update.mock.calls[1][0].data.passwordHash)).toBe(true);
    await expect(service.completeAccess(token, 'Otra-clave-prueba')).rejects.toThrow('ya no está disponible');
  });
  it('impide eliminar la propia cuenta', async () => { const { service } = setup(); await expect(service.remove(1, admin)).rejects.toThrow('propia'); });
  it('elimina un usuario y libera su correo conservando referencias e historial', async () => {
    const { service, db, target } = setup();
    target.usuarioRoles = [{ rol: { nombreRol: 'Comercial' } }];
    const result = await service.remove(2, admin);
    expect(db.usuario.update).toHaveBeenCalledWith({ where: { idUsuario: 2 }, data: {
      activo: false, email: null, enlaceAccesoHash: null, enlaceAccesoVence: null, fechaEliminacion: expect.any(Date), versionSesion: { increment: 1 },
    } });
    expect(db.usuario.delete).not.toHaveBeenCalled();
    expect(db.logAuditoria.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ accion: 'ELIMINAR_USUARIO', idEntidadAfectada: 2 }) }));
    expect(result).toMatchObject({ eliminado: true, sesionesRevocadas: true });
  });
  it('la lista excluye eliminados y permite mostrar usuarios inactivos', async () => {
    const { service, db } = setup();
    await service.list();
    expect(db.usuario.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { fechaEliminacion: null } }));
  });
  it('permite eliminar otro administrador si queda uno activo', async () => {
    const { service, db } = setup();
    db.usuario.findMany.mockResolvedValue([{ usuarioRoles: [{ rol: { nombreRol: 'Administrador' } }] }]);
    await expect(service.remove(2, admin)).resolves.toMatchObject({ eliminado: true });
  });
  it('impide eliminar al último administrador activo', async () => {
    const { service, db } = setup();
    await expect(service.remove(2, admin)).rejects.toThrow('administrador activo');
    expect(db.usuario.update).not.toHaveBeenCalled();
  });
  it('no permite reactivar usuarios eliminados', async () => {
    const { service, target } = setup();
    Object.assign(target, { fechaEliminacion: new Date(), activo: false });
    await expect(service.save(2, dto, admin)).rejects.toThrow('Usuario no encontrado');
  });
  it('reintentar la eliminación devuelve éxito sin volver a modificar al usuario', async () => {
    const { service, db, target } = setup();
    Object.assign(target, { fechaEliminacion: new Date(), activo: false });
    await expect(service.remove(2, admin)).resolves.toMatchObject({ eliminado: true });
    expect(db.usuario.update).not.toHaveBeenCalled();
  });
  it('al editar sin cambiar el único rol no elimina ni reinserta en usuario_rol', async () => {
    const { service, db, target } = setup();
    target.usuarioRoles = [{ idRol: 2, rol: { nombreRol: 'Comercial' } } as never];
    await expect(service.save(2, dto, admin)).resolves.toMatchObject({ idUsuario: 2, role: 'Comercial' });
    expect(db.usuarioRol.deleteMany).not.toHaveBeenCalled();
    expect(db.usuarioRol.create).not.toHaveBeenCalled();
  });
});
