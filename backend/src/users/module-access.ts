import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeRoles } from '../common/roles';
import { MODULE_PROFILES } from './module-access.policy';
import { Prisma } from '@prisma/client';
import { ServiceUnavailableException } from '@nestjs/common';

export function centralAccessEnabled(config: ConfigService) { return config.get<string>('CENTRAL_USER_ACCESS_ENABLED') === 'true'; }
export function enabledUserModules(config: ConfigService) {
  if (!centralAccessEnabled(config)) return [];
  return (config.get<string>('CENTRAL_USER_READY_MODULES') ?? 'CRM').split(',').map(s => s.trim()).filter(s => s in MODULE_PROFILES);
}

/** Null means legacy/unmanaged; [] is a managed identity without CRM access. */
export async function managedIdentity(prisma: PrismaService, config: ConfigService, id: number) {
  try { return await prisma.usuarioGestionAccesos.findUnique({ where: { idUsuario: id }, include: { accesos: true } }); }
  catch (error) {
    // A pre-migration database cannot contain managed identities. All other
    // failures are closed; disabling writes never restores global privileges.
    if (!centralAccessEnabled(config) && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021') return null;
    throw new ServiceUnavailableException('No se pudo verificar el acceso. Inténtalo nuevamente.');
  }
}
export async function effectiveCrmRoles(prisma: PrismaService, config: ConfigService, id: number, company: number | null, legacy: string[]) {
  const managed = await managedIdentity(prisma, config, id);
  if (!managed) return normalizeRoles(legacy);
  return managed.accesos.filter(g => g.modulo === 'CRM' && g.idEmpresa === company && (MODULE_PROFILES.CRM as readonly string[]).includes(g.perfil)).map(g => g.perfil);
}
