import { BadRequestException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth.types';
import { isAdministrator } from '../common/roles';
import { PrismaService } from '../prisma/prisma.service';
import {
  G1_INVENTORY_CLIENT,
  G1IntegrationError,
  G1InventoryClient,
} from './g1-integration.types';
import { projectEquipmentType, projectStock, projectUnit } from './g1-projection';

@Injectable()
export class G1InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(G1_INVENTORY_CLIENT) private readonly client: G1InventoryClient,
  ) {}

  async stock(currentUser: AuthUser, query: { idEmpresa?: number; idTipoEquipo?: number; categoria?: string }) {
    const idEmpresa = this.companyId(currentUser, query.idEmpresa);
    try {
      const result = await this.client.getStock({ idEmpresa, idTipoEquipo: query.idTipoEquipo, categoria: query.categoria?.trim() || undefined });
      const data = result.data.map(row => projectStock(row, idEmpresa));
      if (new Set(data.map(row => row.id_tipo_equipo)).size !== data.length) {
        throw new G1IntegrationError('G1_INVALID_STOCK', 502, true, 'Inventario devolvió existencias inconsistentes.');
      }
      await this.audit.record({ idUsuario: currentUser.idUsuario, accion: 'CONSULTAR_STOCK_G1', entidadAfectada: 'integracion_g1',
        valorNuevo: { idEmpresa, statusHttp: result.status, duracionMs: result.durationMs, cantidadTipos: data.length } });
      return { fuente: 'G1', consultadoEn: new Date().toISOString(), data };
    } catch (error) { throw this.httpError(error); }
  }

  async equipmentTypes(
    currentUser: AuthUser,
    query: { idEmpresa?: number; categoria?: string; buscar?: string; activo?: boolean },
  ) {
    const idEmpresa = this.companyId(currentUser, query.idEmpresa);
    try {
      const result = await this.client.getEquipmentTypes({
        idEmpresa,
        categoria: query.categoria?.trim() || undefined,
        buscar: query.buscar?.trim() || undefined,
        activo: query.activo,
      });
      await this.audit.record({
        idUsuario: currentUser.idUsuario,
        accion: 'CONSULTAR_TIPO_EQUIPO_G1',
        entidadAfectada: 'integracion_g1',
        valorNuevo: { idEmpresa, statusHttp: result.status, duracionMs: result.durationMs, cantidad: result.data.length },
      });
      // Explicit projection: extra G1 fields never reach the browser.
      const data = result.data.map(row => projectEquipmentType(row, idEmpresa)).filter(row => row !== null);
      return { fuente: 'G1', consultadoEn: new Date().toISOString(), data };
    } catch (error) {
      throw this.httpError(error);
    }
  }

  async unitBySerial(serialInput: string, currentUser: AuthUser, requestedCompanyId?: number) {
    const idEmpresa = this.companyId(currentUser, requestedCompanyId);
    const serial = serialInput.trim();
    if (!serial) throw new BadRequestException('El número de serie es obligatorio.');
    try {
      const result = await this.client.getUnitBySerial(serial, idEmpresa);
      if (result.data.id_empresa !== idEmpresa) {
        throw new G1IntegrationError('G1_COMPANY_MISMATCH', 403, false, 'La unidad no pertenece a la empresa solicitada.');
      }
      await this.audit.record({
        idUsuario: currentUser.idUsuario,
        accion: 'CONSULTAR_UNIDAD_G1',
        entidadAfectada: 'integracion_g1',
        valorNuevo: { idEmpresa, numeroSerie: serial, statusHttp: result.status, duracionMs: result.durationMs },
      });
      return {
        fuente: 'G1',
        consultadoEn: new Date().toISOString(),
        data: projectUnit(result.data, idEmpresa),
      };
    } catch (error) {
      throw this.httpError(error);
    }
  }

  async equipmentByService(idServicio: number, currentUser: AuthUser) {
    const service = await this.prisma.servicioContratado.findUnique({ where: { idServicio } });
    if (!service) throw new NotFoundException('Servicio no encontrado.');
    const idEmpresa = this.companyId(currentUser, service.idEmpresa ?? undefined);
    if (service.idEmpresa !== idEmpresa) throw new NotFoundException('Servicio no encontrado.');
    try {
      const result = await this.client.getEquipmentByService(idServicio, idEmpresa);
      // G1 scopes this query by id_empresa and its items do not carry it (G1 2131b7f5); a DIFFERENT company is rejected.
      if (result.data.some((unit) => unit.id_empresa !== undefined && unit.id_empresa !== null && unit.id_empresa !== idEmpresa)) {
        throw new G1IntegrationError('G1_COMPANY_MISMATCH', 403, false, 'G1 devolvió equipos fuera del alcance de empresa.');
      }
      await this.audit.record({
        idUsuario: currentUser.idUsuario,
        accion: 'CONSULTAR_EQUIPOS_SERVICIO_G1',
        entidadAfectada: 'servicio_contratado',
        idEntidadAfectada: idServicio,
        valorNuevo: { idEmpresa, statusHttp: result.status, duracionMs: result.durationMs, cantidad: result.data.length },
      });
      return {
        fuente: 'G1',
        consultadoEn: new Date().toISOString(),
        data: result.data.map((unit) => projectUnit(unit, idEmpresa)),
      };
    } catch (error) {
      throw this.httpError(error, 'PENDIENTE_INTEGRACION_G1');
    }
  }

  private companyId(currentUser: AuthUser, requested?: number) {
    if (isAdministrator(currentUser.roles)) {
      const idEmpresa = requested ?? currentUser.idEmpresa;
      if (!idEmpresa) throw new BadRequestException('Debe indicar idEmpresa.');
      return idEmpresa;
    }
    if (!currentUser.idEmpresa) throw new ForbiddenException('El usuario no tiene empresa asociada.');
    if (requested && requested !== currentUser.idEmpresa) throw new NotFoundException('Recurso no encontrado.');
    return currentUser.idEmpresa;
  }

  private httpError(error: unknown, pendingCode?: string) {
    if (!(error instanceof G1IntegrationError)) return error;
    const status = error.status === 404 ? 404
      : error.status === 403 ? 403
        : error.status === 401 ? 502
          : error.status === 409 ? 409
            : error.status === 429 ? 503
              : 503;
    return new HttpException({
      statusCode: status,
      code: pendingCode ?? error.code,
      upstreamCode: error.code,
      message: error.message,
    }, status);
  }
}
