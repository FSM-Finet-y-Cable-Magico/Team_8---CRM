import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { hasRole, isAdministrator } from '../common/roles';
import { CreateUserDto, SaveUserDto } from './dto/save-user.dto';
import { MailDeliveryError, MailService } from '../mail/mail.service';
import { AuthUser } from '../common/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { centralAccessEnabled, effectiveCrmRoles, enabledUserModules, managedIdentity } from './module-access';
import { isRetiredRole, MODULE_PROFILES, normalizeStaffRut, validateGrants } from './module-access.policy';

const clearAccessLink = { enlaceAccesoHash: null, enlaceAccesoVence: null };
const accessHash = (token: string) => createHash('sha256').update(token).digest('hex');
const missingColumn = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2022';

type PendingCredentials = {
  passwordHash: string;
  accesoPendiente: true;
  enlaceAccesoHash: string;
  enlaceAccesoVence: Date;
};
function validateNewUsername(username: string | undefined, previousUsername?: string | null) {
  if (username && username !== previousUsername && (username.length > 50 || !/^[a-z]+\.[a-z0-9]+$/.test(username))) {
    throw new BadRequestException('Usa el formato nombre.apellido en minúsculas para el nombre de usuario');
  }
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  async list(actor?: AuthUser) {
    const select = {
      idUsuario: true, idEmpresa: true, nombreCompleto: true, nombreUsuario: true,
      email: true, activo: true, esPasswordTemporal: true, intentosFallidos: true,
      ...(centralAccessEnabled(this.config) ? { rut: true } : {}),
      empresa: { select: { nombre: true } },
      usuarioRoles: { select: { rol: true } },
    } satisfies Prisma.UsuarioSelect;
    const query = {
      where: { fechaEliminacion: null, ...(actor?.idEmpresa ? { idEmpresa: actor.idEmpresa } : {}) },
      orderBy: { idUsuario: 'asc' },
    } satisfies Prisma.UsuarioFindManyArgs;
    const users = await this.prisma.usuario.findMany({ ...query, select: { ...select, accesoPendiente: true } })
      .catch(error => {
        // The previous schema can still list its existing accounts before TK05 is applied.
        if (!missingColumn(error)) throw error;
        return this.prisma.usuario.findMany({ ...query, select });
      });

    const managed = await this.prisma.usuarioGestionAccesos.findMany({ where: { idUsuario: { in: users.map(u => u.idUsuario) } }, include: { accesos: true, usuario: { select: { rut: true } } } }).catch(error => {
      if (!centralAccessEnabled(this.config) && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021') return [];
      throw error;
    });
    return users.map((user) => ({
      rut: 'rut' in user && typeof user.rut === 'string' ? user.rut : null,
      ...(managed.find(m => m.idUsuario === user.idUsuario) ? {
        accesos: managed.find(m => m.idUsuario === user.idUsuario)!.accesos,
        accessVersion: managed.find(m => m.idUsuario === user.idUsuario)!.version,
        rut: managed.find(m => m.idUsuario === user.idUsuario)!.usuario.rut,
      } : {}),
      idUsuario: user.idUsuario,
      idEmpresa: user.idEmpresa,
      nombreCompleto: user.nombreCompleto,
      nombreUsuario: user.nombreUsuario,
      email: user.email,
      activo: user.activo,
      accesoPendiente: 'accesoPendiente' in user && user.accesoPendiente === true,
      esPasswordTemporal: user.esPasswordTemporal,
      intentosFallidos: user.intentosFallidos,
      empresa: user.empresa?.nombre ?? null,
      roles: user.usuarioRoles.map((usuarioRol) => usuarioRol.rol),
    }));
  }

  async roles() {
    const roles = await this.prisma.rol.findMany({
      orderBy: { idRol: 'asc' },
    });
    return roles.filter(role => !isRetiredRole(role.nombreRol));
  }

  moduleCatalog() {
    return { enabled: centralAccessEnabled(this.config), modules: Object.entries(MODULE_PROFILES).map(([modulo, perfiles]) => ({ modulo, perfiles, disponible: enabledUserModules(this.config).includes(modulo) })) };
  }

  private assertScope(actor: AuthUser, company: number | null) {
    if (actor.idEmpresa != null && actor.idEmpresa !== company) throw new ForbiddenException('No puedes administrar usuarios de otra empresa');
  }

  private async hasCrmAdmin(tx: Prisma.TransactionClient, user: { idUsuario?: number; idEmpresa?: number | null; usuarioRoles: { rol: { nombreRol: string } }[] }) {
    const legacy = user.usuarioRoles.map(r => r.rol.nombreRol);
    return isAdministrator(user.idUsuario
      ? await effectiveCrmRoles(tx as PrismaService, this.config, user.idUsuario, user.idEmpresa ?? null, legacy) : legacy);
  }

  private async persistCentral(id: number | null, dto: SaveUserDto, actor: AuthUser, invitation?: PendingCredentials) {
    if (!dto.nombreCompleto.trim()) throw new BadRequestException('Indica el nombre del usuario');
    if (!centralAccessEnabled(this.config)) throw new BadRequestException('La gestión por módulos no está habilitada');
    const company = dto.idEmpresa ?? null;
    this.assertScope(actor, company);
    const grants = (dto.accesos ?? []).map(g => ({ ...g, idEmpresa: g.idEmpresa ?? null }));
    if (id === null && !grants.length) throw new BadRequestException('Selecciona al menos un acceso');
    const needsAlias = grants.some(g => g.modulo === 'TERRENO');
    if (needsAlias && !dto.nombreUsuario) throw new BadRequestException('Indica el nombre de usuario de Terreno');
    const technician = grants.some(g => g.modulo === 'TERRENO' && g.perfil === 'TECNICO' || g.modulo === 'INVENTARIO' && g.perfil === 'TECNICO_TERRENO');
    if (technician && !dto.rut) throw new BadRequestException('Indica el RUT del técnico');
    const rut = dto.rut ? normalizeStaffRut(dto.rut) : undefined;
    try {
      return await this.prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
        const before = id === null ? null : await tx.usuario.findUnique({ where: { idUsuario: id }, include: { usuarioRoles: { include: { rol: true } }, gestionAccesos: { include: { accesos: true } } } });
        if (id !== null && (!before || before.fechaEliminacion)) throw new NotFoundException('Usuario no encontrado');
        const existingGrants = before?.gestionAccesos?.accesos ?? [];
        validateGrants(grants, company, enabledUserModules(this.config), existingGrants);
        validateNewUsername(dto.nombreUsuario, before?.nombreUsuario);
        if (before) {
          this.assertScope(actor, before.idEmpresa);
          if (dto.accessVersion !== (before.gestionAccesos?.version ?? 0)) throw new ConflictException('Los accesos cambiaron. Actualiza la ficha antes de guardar');
          if (before.email !== dto.email.trim().toLowerCase() || before.idEmpresa !== company || before.nombreUsuario && before.nombreUsuario !== dto.nombreUsuario || before.rut && rut !== normalizeStaffRut(before.rut)) {
            throw new BadRequestException('Conserva el correo, la empresa y los identificadores de la cuenta existente');
          }
        }
        if (company && !await tx.empresa.findUnique({ where: { idEmpresa: company } })) throw new BadRequestException('Empresa inexistente');
        if (rut) {
          const variants = [rut, `${rut.slice(0, -1)}-${rut.slice(-1)}`, `${Number(rut.slice(0, -1)).toLocaleString('es-CL')}-${rut.slice(-1)}`];
          const duplicate = await tx.usuario.findFirst({ where: { idUsuario: id === null ? undefined : { not: id }, rut: { in: variants }, fechaEliminacion: null }, select: { idUsuario: true } });
          if (duplicate) throw new ConflictException('Ese RUT ya tiene una cuenta');
        }
        if (before && !before.gestionAccesos && (!dto.adoptLegacy || Object.keys(MODULE_PROFILES).some(module => !enabledUserModules(this.config).includes(module)))) {
          throw new BadRequestException('Revisa los accesos y prepara todos los módulos antes de incorporar esta cuenta');
        }
        if (before && !before.gestionAccesos && !grants.length) throw new BadRequestException('Selecciona al menos un acceso para incorporar la cuenta');
        const resulting = [...existingGrants.filter(g => !grants.some(change => change.modulo === g.modulo)), ...grants];
        const adminAfter = resulting.some(g => g.modulo === 'CRM' && g.perfil === 'Administrador');
        if (id === actor.idUsuario && (!dto.activo || !adminAfter)) throw new BadRequestException('No puedes desactivar tu propia cuenta ni quitarte el perfil administrador');
        if (before && before.activo !== false && await this.hasCrmAdmin(tx, before) && (!dto.activo || !adminAfter)) {
          const others = await tx.usuario.findMany({ where: { idUsuario: { not: id! }, activo: { not: false }, fechaEliminacion: null }, include: { usuarioRoles: { include: { rol: true } } } });
          if (!(await Promise.all(others.map(u => this.hasCrmAdmin(tx, u)))).some(Boolean)) throw new BadRequestException('Debe quedar al menos un administrador activo');
        }
        const data = { nombreCompleto: dto.nombreCompleto.trim(), email: dto.email.trim().toLowerCase(), idEmpresa: company,
          nombreUsuario: dto.nombreUsuario || undefined, ...(rut ? { rut } : {}), activo: invitation || before?.accesoPendiente ? false : dto.activo };
        const saved = invitation
          ? await tx.usuario.create({ data: { ...data, ...invitation, esPasswordTemporal: false, debeCambiarPassword: false } })
          : await tx.usuario.update({ where: { idUsuario: id! }, data: { ...data, versionSesion: (before!.versionSesion ?? 0) + 1, ...(!dto.activo ? clearAccessLink : {}) } });
        await tx.usuarioGestionAccesos.upsert({ where: { idUsuario: saved.idUsuario }, create: { idUsuario: saved.idUsuario }, update: { version: { increment: 1 } } });
        // Only the explicitly submitted modules change; omitted grants survive.
        for (const grant of grants) await tx.usuarioAccesoModulo.upsert({ where: { idUsuario_modulo: { idUsuario: saved.idUsuario, modulo: grant.modulo } }, create: { idUsuario: saved.idUsuario, ...grant }, update: { perfil: grant.perfil, idEmpresa: grant.idEmpresa } });
        await tx.logAuditoria.create({ data: { idUsuario: actor.idUsuario, accion: before ? 'ACTUALIZAR_ACCESOS_USUARIO' : 'CREAR_USUARIO', entidadAfectada: 'usuario', idEntidadAfectada: saved.idUsuario,
          valorAnterior: before?.gestionAccesos ? { accesos: before.gestionAccesos.accesos } : before ? { rolesHeredados: before.usuarioRoles.map(r => r.rol.nombreRol), incorporacionCentral: true } : Prisma.JsonNull,
          valorNuevo: { ...data, accesos: grants } } });
        return { idUsuario: saved.idUsuario, ...data, accessVersion: (before?.gestionAccesos?.version ?? 0) + 1 };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('El correo o nombre de usuario ya está registrado');
      throw error;
    }
  }

  private async passwordHash(password?: string) {
    if (!password || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
      throw new BadRequestException('La contraseña debe tener al menos 12 caracteres y máximo 72 bytes');
    }
    return bcrypt.hash(password, 12);
  }

  async create(dto: CreateUserDto, currentUser: AuthUser) {
    if (centralAccessEnabled(this.config) && !dto.accesos) throw new BadRequestException('Selecciona los accesos del usuario');
    const invitation = this.newAccessLink();
    const passwordHash = await bcrypt.hash(randomBytes(32).toString('base64url'), 12);
    const saved = await (dto.accesos ? this.persistCentral.bind(this) : this.persist.bind(this))(null, { ...dto, activo: false }, currentUser, { ...invitation.data, passwordHash, accesoPendiente: true });
    return { ...saved, accesoPendiente: true, correo: await this.sendAccessLink(saved.email, saved.idEmpresa, invitation.token, true) };
  }

  save(id: number, dto: SaveUserDto, currentUser: AuthUser) {
    return dto.accesos ? this.persistCentral(id, dto, currentUser) : this.persist(id, dto, currentUser);
  }

  private async persist(id: number | null, dto: SaveUserDto, currentUser: AuthUser, invitation?: PendingCredentials) {
    if (!dto.nombreCompleto.trim()) throw new BadRequestException('Indica el nombre del usuario');
    try {
      return await this.prisma.$transaction(async tx => {
        // Serializa cambios de acceso para impedir que dos administradores se den de baja simultáneamente.
        await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
        const role = await tx.rol.findUnique({ where: { idRol: dto.roleId } });
        if (!role) throw new BadRequestException('Perfil inexistente');
        const requiresTerrenoUsername = ['TECNICO', 'JEFE_TECNICO'].includes(role.nombreRol) || hasRole([role.nombreRol], 'Terreno');
        const company = dto.idEmpresa ? await tx.empresa.findUnique({ where: { idEmpresa: dto.idEmpresa } }) : null;
        if (dto.idEmpresa && !company) throw new BadRequestException('Empresa inexistente');
        const before = id === null ? null : await tx.usuario.findUnique({ where: { idUsuario: id }, include: { usuarioRoles: { include: { rol: true } } } });
        const keepsRole = before?.usuarioRoles.some(r => r.idRol === dto.roleId) ?? false;
        if (isRetiredRole(role.nombreRol) && !keepsRole) throw new BadRequestException('Este perfil ya no se puede asignar');
        const adminRole = isAdministrator([role.nombreRol]);
        const newAdminAssignment = adminRole && !keepsRole;
        if (newAdminAssignment && !company) throw new BadRequestException('Asigna una empresa para que el administrador pueda entrar a Inventario');
        if (!adminRole && !company) throw new BadRequestException('Asigna una empresa a este perfil');
        this.assertScope(currentUser, dto.idEmpresa ?? null);
        if (before) this.assertScope(currentUser, before.idEmpresa);
        if (id && await managedIdentity(tx as PrismaService, this.config, id)) throw new BadRequestException('Edita los accesos por módulo');
        if (before && before.usuarioRoles.length > 1 && !before.usuarioRoles.some(r => r.idRol === dto.roleId)) throw new BadRequestException('Conserva los perfiles existentes y edita sus accesos por módulo');
        if (id !== null && (!before || before.fechaEliminacion != null)) throw new NotFoundException('Usuario no encontrado');
        if ((requiresTerrenoUsername || newAdminAssignment) && !dto.nombreUsuario && !before?.nombreUsuario) {
          throw new BadRequestException('Indica el nombre de usuario de Terreno');
        }
        if (before?.nombreUsuario && dto.nombreUsuario && before.nombreUsuario !== dto.nombreUsuario) {
          throw new BadRequestException('Conserva el nombre de usuario de la cuenta existente');
        }
        validateNewUsername(dto.nombreUsuario, before?.nombreUsuario);
        const losesAdmin = !dto.activo || !isAdministrator([role.nombreRol]);
        if (id === currentUser.idUsuario && losesAdmin) throw new BadRequestException('No puedes desactivar tu propia cuenta ni quitarte el perfil administrador');
        if (before && before.activo !== false && isAdministrator(before.usuarioRoles.map(r => r.rol.nombreRol)) && losesAdmin) {
          const others = await tx.usuario.findMany({ where: { idUsuario: { not: id! }, activo: { not: false }, fechaEliminacion: null }, include: { usuarioRoles: { include: { rol: true } } } });
          if (!others.some(u => isAdministrator(u.usuarioRoles.map(r => r.rol.nombreRol)))) throw new BadRequestException('Debe quedar al menos un administrador activo');
        }
        const data = { nombreCompleto: dto.nombreCompleto.trim(), email: dto.email.trim().toLowerCase(), idEmpresa: dto.idEmpresa ?? null,
          ...(dto.nombreUsuario ? { nombreUsuario: dto.nombreUsuario } : {}), activo: before?.accesoPendiente ? false : dto.activo };
        const revokeLink = before && (before.email !== data.email || before.idEmpresa !== data.idEmpresa || (before.activo !== false && !data.activo));
        if (before?.versionSesion === null) await tx.usuario.updateMany({ where: { idUsuario: before.idUsuario, versionSesion: null }, data: { versionSesion: 0 } });
        if (invitation) {
          // Las bajas anteriores a este cambio todavía pueden tener reservado el correo.
          await tx.usuario.updateMany({
            where: { email: data.email, fechaEliminacion: { not: null } },
            data: { email: null },
          });
        }
        const saved = invitation
          ? await tx.usuario.create({ data: { ...data, ...invitation, esPasswordTemporal: false } })
          : await tx.usuario.update({ where: { idUsuario: id! }, data: { ...data, ...(revokeLink ? clearAccessLink : {}), versionSesion: { increment: 1 } } });
        if (!keepsRole) {
          if (before) await tx.usuarioRol.deleteMany({ where: { idUsuario: saved.idUsuario } });
          await tx.usuarioRol.create({ data: { idUsuario: saved.idUsuario, idRol: dto.roleId } });
        }
        await tx.logAuditoria.create({ data: { idUsuario: currentUser.idUsuario, accion: before ? 'ACTUALIZAR_USUARIO' : 'CREAR_USUARIO', entidadAfectada: 'usuario', idEntidadAfectada: saved.idUsuario,
          valorAnterior: before ? { nombreCompleto: before.nombreCompleto, nombreUsuario: before.nombreUsuario, email: before.email, activo: before.activo, idEmpresa: before.idEmpresa, roles: before.usuarioRoles.map(r => r.rol.nombreRol) } : Prisma.JsonNull,
          valorNuevo: { ...data, role: role.nombreRol } } });
        return { idUsuario: saved.idUsuario, ...data, role: role.nombreRol };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('El correo o nombre de usuario ya está registrado');
      if (invitation && missingColumn(error)) throw new ConflictException('Actualiza la base de datos antes de crear usuarios.');
      if (!(error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException)) {
        const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
        this.logger.error(`Error al persistir usuario${code ? ` (${code})` : ''}: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
  }

  async setActive(id: number, activo: boolean, currentUser: AuthUser) {
    if (id === currentUser.idUsuario && !activo) throw new BadRequestException('No puedes desactivar tu propia cuenta');
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
      const target = await tx.usuario.findUnique({ where: { idUsuario: id }, include: { usuarioRoles: { include: { rol: true } } } });
      if (!target || target.fechaEliminacion != null) throw new NotFoundException('Usuario no encontrado');
      this.assertScope(currentUser, target.idEmpresa);
      if (target.accesoPendiente) throw new BadRequestException('El usuario debe activar su cuenta desde el correo');
      if ((target.activo !== false) === activo) return { idUsuario: id, activo, sesionesRevocadas: false };
      const roles = target.usuarioRoles.map(item => item.rol.nombreRol);
      if (!activo && await this.hasCrmAdmin(tx, target)) {
        const others = await tx.usuario.findMany({ where: { idUsuario: { not: id }, OR: [{ activo: true }, { activo: null }], fechaEliminacion: null }, include: { usuarioRoles: { include: { rol: true } } } });
        if (!(await Promise.all(others.map(user => this.hasCrmAdmin(tx, user)))).some(Boolean)) {
          throw new BadRequestException('Debe quedar al menos un administrador activo');
        }
      }
      if (target.versionSesion === null) await tx.usuario.updateMany({ where: { idUsuario: id, versionSesion: null }, data: { versionSesion: 0 } });
      await tx.usuario.update({ where: { idUsuario: id }, data: { activo, ...(!activo ? clearAccessLink : {}), versionSesion: { increment: 1 } } });
      await tx.logAuditoria.create({ data: { idUsuario: currentUser.idUsuario, accion: activo ? 'ACTIVAR_USUARIO' : 'DESACTIVAR_USUARIO', entidadAfectada: 'usuario', idEntidadAfectada: id,
        valorAnterior: { activo: target.activo, roles }, valorNuevo: { activo, sesionesRevocadas: true } } });
      return { idUsuario: id, activo, sesionesRevocadas: true };
    });
  }

  async revokeModule(id: number, module: string, version: number, actor: AuthUser) {
    if (!centralAccessEnabled(this.config) || !(module in MODULE_PROFILES)) throw new BadRequestException('Módulo no válido');
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
      const target = await tx.usuario.findUnique({ where: { idUsuario: id }, include: { gestionAccesos: { include: { accesos: true } }, usuarioRoles: { include: { rol: true } } } });
      if (!target || target.fechaEliminacion || !target.gestionAccesos) throw new NotFoundException('Usuario no encontrado');
      this.assertScope(actor, target.idEmpresa);
      if (target.gestionAccesos.version !== version) throw new ConflictException('Los accesos cambiaron. Actualiza la ficha antes de guardar');
      const grant = target.gestionAccesos.accesos.find(g => g.modulo === module);
      if (!grant) return { ok: true, accessVersion: version };
      if (module === 'CRM' && grant.perfil === 'Administrador') {
        if (id === actor.idUsuario) throw new BadRequestException('No puedes quitarte el acceso administrador');
        const others = await tx.usuario.findMany({ where: { idUsuario: { not: id }, activo: { not: false }, fechaEliminacion: null }, include: { usuarioRoles: { include: { rol: true } } } });
        if (!(await Promise.all(others.map(u => this.hasCrmAdmin(tx, u)))).some(Boolean)) throw new BadRequestException('Debe quedar al menos un administrador activo');
      }
      await tx.usuarioAccesoModulo.delete({ where: { idUsuario_modulo: { idUsuario: id, modulo: module } } });
      await tx.usuarioGestionAccesos.update({ where: { idUsuario: id }, data: { version: { increment: 1 } } });
      await tx.usuario.update({ where: { idUsuario: id }, data: { versionSesion: (target.versionSesion ?? 0) + 1 } });
      await tx.logAuditoria.create({ data: { idUsuario: actor.idUsuario, accion: 'REVOCAR_ACCESO_USUARIO', entidadAfectada: 'usuario', idEntidadAfectada: id, valorAnterior: { ...grant }, valorNuevo: { modulo: module, revocado: true } } });
      return { ok: true, accessVersion: version + 1 };
    });
  }

  private newAccessLink() {
    const token = randomBytes(32).toString('base64url');
    return { token, data: { enlaceAccesoHash: accessHash(token), enlaceAccesoVence: new Date(Date.now() + 24 * 60 * 60 * 1000) } };
  }

  private async sendAccessLink(email: string, idEmpresa: number | null, token: string, activation: boolean) {
    const report = <T extends string>(status: T): T => {
      if (status === 'sent') this.logger.log('Correo de acceso aceptado por SMTP.');
      else this.logger.warn('Resultado del correo de acceso: ' + status);
      return status;
    };
    try {
      const configured = this.config.get<string>('USER_ACCESS_PUBLIC_URL')?.trim();
      const production = this.config.get<string>('NODE_ENV') === 'production';
      const frontend = this.config.get<string>('FRONTEND_URL')?.split(',')[0]?.trim();
      const base = configured || frontend || (production ? '' : 'http://localhost:5173');
      if (!base) return report('not_configured');
      const url = new URL('/definir-contrasena', base);
      const localHttp = !production && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password) {
        return report('not_configured');
      }
      url.hash = token;
      const result = await this.mail.sendUserAccessLink({ to: email, idEmpresa, link: url.toString(), activation });
      return report(result.status);
    } catch (error) {
      if (error instanceof MailDeliveryError) {
        if (error.code === 'MAIL_PROVIDER_INVALID' || error.code === 'SMTP_CONFIG_INVALID') return report('not_configured');
        return report(error.reason ?? 'failed');
      }
      return report('failed');
    }
  }

  async requestAccessLink(id: number, currentUser: AuthUser) {
    const invitation = this.newAccessLink();
    const recipient = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
      const target = await tx.usuario.findUnique({ where: { idUsuario: id } });
      if (!target || target.fechaEliminacion != null) throw new NotFoundException('Usuario no encontrado');
      this.assertScope(currentUser, target.idEmpresa);
      if (target.activo === false && !target.accesoPendiente) throw new BadRequestException('Activa al usuario antes de restablecer su acceso');
      if (!target.email) throw new BadRequestException('El usuario no tiene correo registrado');
      await tx.usuario.update({ where: { idUsuario: id }, data: invitation.data });
      await tx.logAuditoria.create({ data: {
        idUsuario: currentUser.idUsuario, accion: 'SOLICITAR_ENLACE_ACCESO', entidadAfectada: 'usuario', idEntidadAfectada: id,
      } });
      return { email: target.email, idEmpresa: target.idEmpresa, activation: target.accesoPendiente };
    });
    return { correo: await this.sendAccessLink(recipient.email, recipient.idEmpresa, invitation.token, recipient.activation) };
  }

  async completeAccess(token: string, password: string) {
    const enlaceAccesoHash = accessHash(token);
    const invalid = () => new BadRequestException('Este enlace venció o ya no está disponible. Solicita uno nuevo al administrador.');
    const where: Prisma.UsuarioWhereUniqueInput = {
      enlaceAccesoHash, enlaceAccesoVence: { gt: new Date() }, fechaEliminacion: null,
      OR: [{ activo: true }, { activo: null }, { accesoPendiente: true }],
    };
    if (!await this.prisma.usuario.findUnique({ where, select: { idUsuario: true } })) throw invalid();
    const passwordHash = await this.passwordHash(password);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
      const target = await tx.usuario.findUnique({ where: { ...where, enlaceAccesoVence: { gt: new Date() } } });
      if (!target) throw invalid();
      await tx.usuario.update({ where: { idUsuario: target.idUsuario }, data: {
        ...clearAccessLink, passwordHash, accesoPendiente: false, activo: true, esPasswordTemporal: false,
        intentosFallidos: 0, versionSesion: (target.versionSesion ?? 0) + 1,
        ...(centralAccessEnabled(this.config) || await managedIdentity(tx as PrismaService, this.config, target.idUsuario) ? { debeCambiarPassword: false, bloqueadoHasta: null } : {}),
      } });
      await tx.logAuditoria.create({ data: {
        idUsuario: target.idUsuario, accion: target.accesoPendiente ? 'ACTIVAR_USUARIO' : 'RESTABLECER_ACCESO',
        entidadAfectada: 'usuario', idEntidadAfectada: target.idUsuario,
        valorNuevo: { sesionesRevocadas: true },
      } });
      return { ok: true };
    });
  }

  async remove(id: number, currentUser: AuthUser) {
    if (id === currentUser.idUsuario) throw new BadRequestException('No puedes eliminar tu propia cuenta');

    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(8044)) AS advisory_lock`;
      const target = await tx.usuario.findUnique({
        where: { idUsuario: id },
        include: { usuarioRoles: { include: { rol: true } } },
      });
      if (!target) throw new NotFoundException('Usuario no encontrado');
      this.assertScope(currentUser, target.idEmpresa);
      if (target.fechaEliminacion != null) return { idUsuario: id, eliminado: true, sesionesRevocadas: true };

      const targetRoles = target.usuarioRoles.map((item) => item.rol.nombreRol);
      if (target.activo !== false && await this.hasCrmAdmin(tx, target)) {
        const others = await tx.usuario.findMany({
          where: { idUsuario: { not: id }, activo: { not: false }, fechaEliminacion: null },
          include: { usuarioRoles: { include: { rol: true } } },
        });
        if (!(await Promise.all(others.map(user => this.hasCrmAdmin(tx, user)))).some(Boolean)) {
          throw new BadRequestException('Debe quedar al menos un administrador activo');
        }
      }

      if (target.versionSesion === null) await tx.usuario.updateMany({ where: { idUsuario: id, versionSesion: null }, data: { versionSesion: 0 } });
      const saved = await tx.usuario.update({
        where: { idUsuario: id },
        data: { activo: false, email: null, ...clearAccessLink, fechaEliminacion: new Date(), versionSesion: { increment: 1 } },
      });
      await tx.logAuditoria.create({
        data: {
          idUsuario: currentUser.idUsuario,
          accion: 'ELIMINAR_USUARIO',
          entidadAfectada: 'usuario',
          idEntidadAfectada: id,
          valorAnterior: { activo: target.activo, roles: targetRoles },
          valorNuevo: { activo: false, eliminado: true, sesionesRevocadas: true },
        },
      });
      return { idUsuario: saved.idUsuario, eliminado: true, sesionesRevocadas: true };
    });
  }

  async assignRole(userId: number, roleId: number, currentUser: AuthUser) {
    const [targetUser, role] = await Promise.all([
      this.prisma.usuario.findUnique({
        where: { idUsuario: userId },
        include: { usuarioRoles: { include: { rol: true } } },
      }),
      this.prisma.rol.findUnique({ where: { idRol: roleId } }),
    ]);

    if (!targetUser) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (!role) {
      throw new BadRequestException('Perfil inexistente');
    }

    return this.save(userId, { nombreCompleto: targetUser.nombreCompleto, email: targetUser.email ?? '', idEmpresa: targetUser.idEmpresa ?? undefined, activo: targetUser.activo !== false, roleId }, currentUser);
  }
}
