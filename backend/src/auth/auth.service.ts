import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { ConfigService } from '@nestjs/config';
import { effectiveCrmRoles } from '../users/module-access';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly auditService: AuditService,
    @Optional() private readonly config: ConfigService = new ConfigService(),
  ) {}

  async login(dto: LoginDto, ipOrigen?: string | null) {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.usuario.findUnique({
      where: { email },
      select: {
        idUsuario: true, idEmpresa: true, email: true, nombreCompleto: true,
        activo: true, fechaEliminacion: true, versionSesion: true, passwordHash: true,
        usuarioRoles: { select: { rol: { select: { nombreRol: true } } } },
      },
    });

    if (!user || user.activo === false || user.fechaEliminacion != null) {
      throw new UnauthorizedException('Credenciales invalidas');
    }

    const passwordOk = await bcrypt.compare(dto.password, user.passwordHash);

    if (!passwordOk) {
      await this.prisma.usuario.update({
        where: { idUsuario: user.idUsuario },
        data: { intentosFallidos: { increment: 1 } },
        select: { idUsuario: true },
      });
      await this.auditService.record({
        idUsuario: user.idUsuario,
        accion: 'LOGIN_FALLIDO',
        entidadAfectada: 'usuario',
        idEntidadAfectada: user.idUsuario,
        valorNuevo: { email },
        ipOrigen,
      });
      throw new UnauthorizedException('Credenciales invalidas');
    }

    const roles = await effectiveCrmRoles(this.prisma, this.config, user.idUsuario, user.idEmpresa, user.usuarioRoles.map(r => r.rol.nombreRol));
    if (!roles.length) throw new UnauthorizedException('La cuenta no tiene acceso al CRM');
    const payload: AuthUser = {
      versionSesion: user.versionSesion ?? 0,
      idUsuario: user.idUsuario,
      idEmpresa: user.idEmpresa ?? null,
      email: user.email ?? null,
      nombreCompleto: user.nombreCompleto,
      roles,
    };

    await this.prisma.usuario.update({
      where: { idUsuario: user.idUsuario },
      data: { intentosFallidos: 0 },
      select: { idUsuario: true },
    });
    await this.auditService.record({
      idUsuario: user.idUsuario,
      accion: 'LOGIN_EXITOSO',
      entidadAfectada: 'usuario',
      idEntidadAfectada: user.idUsuario,
      valorNuevo: { email, roles: payload.roles },
      ipOrigen,
    });

    return {
      accessToken: await this.jwtService.signAsync(payload),
      user: payload,
    };
  }
}
