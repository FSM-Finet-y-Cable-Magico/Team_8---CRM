import { BadRequestException } from '@nestjs/common';

export const MODULE_PROFILES = {
  CRM: ['Administrador', 'Comercial', 'Soporte'],
  INVENTARIO: ['ADMIN', 'ADMIN_BODEGA', 'TECNICO_TERRENO'],
  TERRENO: ['ADMIN', 'TECNICO'],
} as const;
export type UserModule = keyof typeof MODULE_PROFILES;
export type ModuleGrant = { modulo: UserModule; perfil: string; idEmpresa: number | null };

export function isRetiredRole(name: string) {
  return ['SUPERUSUARIO', 'JEFE_TECNICO'].includes(name.trim().toUpperCase());
}

export function validateGrants(grants: ModuleGrant[], company: number | null, enabled: string[], existing: readonly (Omit<ModuleGrant, 'modulo'> & { modulo: string })[] = []) {
  if (new Set(grants.map(g => g.modulo)).size !== grants.length) throw new BadRequestException('Selecciona un solo perfil por módulo');
  for (const grant of grants) {
    if (!enabled.includes(grant.modulo)) throw new BadRequestException('El módulo aún no admite gestión centralizada');
    const profiles: readonly string[] = MODULE_PROFILES[grant.modulo] ?? [];
    const keepsRetiredGrant = grant.modulo === 'TERRENO' && grant.perfil === 'JEFE_TECNICO' && existing.some(
      current => current.modulo === grant.modulo && current.perfil === grant.perfil && current.idEmpresa === grant.idEmpresa,
    );
    if (!profiles.includes(grant.perfil) && !keepsRetiredGrant) throw new BadRequestException('Perfil no válido para el módulo');
    if (grant.idEmpresa !== company) throw new BadRequestException('El acceso debe corresponder a la empresa de la cuenta');
    if (!company && !(grant.modulo === 'CRM' && grant.perfil === 'Administrador')) throw new BadRequestException('Asigna una empresa a este acceso');
  }
}

export function normalizeStaffRut(input: string) {
  const rut = input.replace(/[.\s-]/g, '').toUpperCase();
  if (!/^\d{7,8}[0-9K]$/.test(rut)) throw new BadRequestException('RUT no válido');
  const digits = rut.slice(0, -1);
  let sum = 0, factor = 2;
  for (const digit of [...digits].reverse()) { sum += Number(digit) * factor; factor = factor === 7 ? 2 : factor + 1; }
  const value = 11 - sum % 11;
  if ((value === 11 ? '0' : value === 10 ? 'K' : String(value)) !== rut.at(-1)) throw new BadRequestException('RUT no válido');
  return rut;
}
