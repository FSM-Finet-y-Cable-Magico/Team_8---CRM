import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthRequest, AuthUser } from '../auth.types';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { effectiveCrmRoles } from '../../users/module-access';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly jwtService: JwtService, private readonly prisma: PrismaService, @Optional() private readonly config: ConfigService = new ConfigService()) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const authHeader = request.headers?.authorization;
    const token = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '') : '';

    if (!token) {
      throw new UnauthorizedException('Token no informado');
    }

    let payload: AuthUser;
    try {
      payload = await this.jwtService.verifyAsync<AuthUser>(token);
    } catch {
      throw new UnauthorizedException('Token invalido o expirado');
    }
    if (!Number.isSafeInteger(payload.idUsuario) || payload.idUsuario <= 0) throw new UnauthorizedException('Token invalido o expirado');
    const user = await this.prisma.usuario.findUnique({
      where: { idUsuario: payload.idUsuario },
      select: {
        idUsuario: true, idEmpresa: true, email: true, nombreCompleto: true,
        activo: true, fechaEliminacion: true, versionSesion: true,
        usuarioRoles: { select: { rol: { select: { nombreRol: true } } } },
      },
    })
      .catch(() => { throw new ServiceUnavailableException('No se pudo verificar la sesión. Inténtalo nuevamente.'); });
    if (!user || user.activo === false || user.fechaEliminacion != null || (user.versionSesion ?? 0) !== (payload.versionSesion ?? 0)) {
      throw new UnauthorizedException('Token invalido o expirado');
    }
    const roles = await effectiveCrmRoles(this.prisma, this.config, user.idUsuario, user.idEmpresa, user.usuarioRoles.map(r => r.rol.nombreRol));
    if (!roles.length) throw new ForbiddenException('La cuenta no tiene acceso al CRM');
    request.user = { idUsuario: user.idUsuario, idEmpresa: user.idEmpresa, email: user.email, nombreCompleto: user.nombreCompleto,
      roles, versionSesion: user.versionSesion ?? 0 };
    return true;
  }
}
