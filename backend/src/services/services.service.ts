import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { activeWithdrawalReactivationError, activeWithdrawalWhere, findActiveWithdrawal } from '../common/active-withdrawal';
import { APPROVED_EXTENSIONS } from '../billing/invoice-balance';
import { AuthUser } from '../common/auth.types';
import { companyResponse } from '../common/company-response';
import { resolveCustomerLifecycleStatus } from '../common/customer-lifecycle';
import { ACTIVE_AGREEMENT_STATES, overdueDebtSummary } from '../common/overdue-debt';
import { ensureFormerCustomerProspect } from '../common/returning-customer';
import { addYearsToDateOnly, parseDateOnly, todayDateOnly } from '../common/date-rules';
import {
  buildInstallOrderObservations,
  parseInstallOrderObservations,
} from '../common/install-order-metadata';
import { isAdministrator } from '../common/roles';
import { serviceTypeFromPlan } from '../common/service-type';
import { generateWorkOrderCode } from '../common/work-order-code';
import { isCompletedWorkOrder, isInstallationType, persistedOrderTechnicalData, readDeclaredOrderEquipment } from '../common/work-order-read';
import { PrismaService } from '../prisma/prisma.service';
import { AttachEquipmentDto } from './dto/attach-equipment.dto';
import { CreateServiceInstallOrderDto } from './dto/create-service-install-order.dto';
import { CreateServiceDto } from './dto/create-service.dto';
import { ADMIN_DEACTIVATION_REASONS, DeactivateServiceDto } from './dto/deactivate-service.dto';
import { ServiceInstallAvailabilityDto } from './dto/service-install-availability.dto';
import { ServiceInstallDayAvailabilityDto } from './dto/service-install-day-availability.dto';
import { UpdateServiceDto } from './dto/update-service.dto';
import { canActivateService } from './service-activation.policy';

const SERVICE_INCLUDE = {
  cliente: true,
  empresa: true,
  contrato: { include: { plan: true } },
  direccion: true,
  zonaPago: true,
  equipos: { orderBy: { idUnidad: 'desc' } },
  tickets: {
    orderBy: { fechaCreacion: 'desc' },
    take: 20,
  },
  ordenes: {
    orderBy: { fechaCreacion: 'desc' },
    take: 20,
  },
  solicitudes: {
    orderBy: { fechaCreacion: 'desc' },
    take: 20,
  },
} satisfies Prisma.ServicioContratadoInclude;

const CLOSED_INSTALL_ORDER_STATES = ['Completada', 'Cancelada'];
const ALTERNATIVE_VISIT_TIMES = ['09:00', '11:00', '14:00', '16:00', '18:00'];

type ServiceTechnicalDataDto = Pick<
  CreateServiceDto | UpdateServiceDto,
  | 'tecnologia'
  | 'velocidad'
  | 'macAddress'
  | 'puertoOlt'
  | 'ipAsignada'
  | 'observacionesTecnicas'
  | 'cajaNap'
  | 'numeroPoste'
  | 'caracteristicasComerciales'
>;
type ServiceWithRelations = Prisma.ServicioContratadoGetPayload<{ include: typeof SERVICE_INCLUDE }>;

@Injectable()
export class ServicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async listByCustomer(idCliente: number, currentUser: AuthUser, scope?: string) {
    await this.getCustomerOrThrow(idCliente, currentUser);

    const services = await this.prisma.servicioContratado.findMany({
      where: { idCliente, ...this.serviceCompanyScope(currentUser), ...this.administratorViewScope(currentUser, scope) },
      orderBy: { fechaCreacion: 'desc' },
      include: SERVICE_INCLUDE,
    });

    return this.withInstallationContext(await this.withTicketWorkOrders(companyResponse(services, currentUser)));
  }

  async detail(idServicio: number, currentUser: AuthUser) {
    const service = await this.getServiceOrThrow(idServicio, currentUser);
    const auditoria = await this.prisma.logAuditoria.findMany({
      where: {
        OR: [
          { entidadAfectada: 'servicio_contratado', idEntidadAfectada: idServicio },
          { valorNuevo: { path: ['idServicio'], equals: idServicio } },
        ],
      },
      orderBy: { fechaHora: 'desc' },
      take: 40,
    });

    const [enrichedService] = await this.withInstallationContext(await this.withTicketWorkOrders(companyResponse([service], currentUser)));

    return {
      ...enrichedService,
      // Cross-entity JSON snapshots may contain unscoped customer data.
      auditoria: isAdministrator(currentUser.roles)
        ? auditoria.map((row) => ({ ...row, idLog: row.idLog.toString() }))
        : auditoria.filter(row => row.entidadAfectada === 'servicio_contratado' && row.idEntidadAfectada === idServicio)
          .map(row => ({ idLog: row.idLog.toString(), accion: row.accion, fechaHora: row.fechaHora,
            entidadAfectada: row.entidadAfectada, idEntidadAfectada: row.idEntidadAfectada })),
    };
  }

  async create(dto: CreateServiceDto, currentUser: AuthUser) {
    const customer = await this.getCustomerOrThrow(dto.idCliente, currentUser);
    const idEmpresa = await this.resolveCompanyId(dto, customer, currentUser);
    const contract = await this.assertContract(dto.idContrato, dto.idCliente, idEmpresa);
    const idDireccion = dto.idDireccion ?? await this.resolvePrimaryAddressId(dto.idCliente);
    await this.assertAddress(idDireccion, dto.idCliente);
    await this.assertPaymentZone(dto.idZonaPago, idEmpresa);

    if (!canActivateService({
      intent: 'MANUAL_SERVICE_CHANGE',
      targetStatus: dto.estadoOperativo,
      installationCompleted: false,
    })) {
      await this.auditService.record({
        idUsuario: currentUser.idUsuario,
        accion: 'RECHAZAR_ACTIVACION_MANUAL_SERVICIO',
        entidadAfectada: 'servicio_contratado',
        valorNuevo: { idCliente: dto.idCliente, idContrato: dto.idContrato, estadoSolicitado: dto.estadoOperativo },
      });
      throw new BadRequestException(
        'Un servicio nuevo no puede quedar Activo sin una instalacion completada',
      );
    }

    const created = await this.prisma.servicioContratado.create({
      data: {
        idCliente: dto.idCliente,
        idEmpresa,
        idContrato: contract.idContrato,
        idDireccion,
        idZonaPago: dto.idZonaPago,
        tipoServicio: dto.tipoServicio,
        estadoOperativo: dto.estadoOperativo,
        observaciones: dto.observaciones?.trim() || null,
        datosTecnicos: this.technicalData(dto),
      },
      include: SERVICE_INCLUDE,
    });

    await this.auditService.record({
      idUsuario: currentUser.idUsuario,
      accion: 'CREAR_SERVICIO_CONTRATADO',
      entidadAfectada: 'servicio_contratado',
      idEntidadAfectada: created.idServicio,
      valorNuevo: {
        idServicio: created.idServicio,
        idCliente: dto.idCliente,
        idEmpresa,
        tipoServicio: dto.tipoServicio,
        estadoOperativo: dto.estadoOperativo,
      },
    });

    await this.reconcileCustomerStatus(created.idCliente);

    return companyResponse(created, currentUser);
  }

  async ensureInstallationServiceForContract(idContrato: number, currentUser: AuthUser) {
    const contract = await this.prisma.contrato.findUnique({
      where: { idContrato },
      include: {
        plan: true,
        cliente: true,
      },
    });

    if (!contract || !contract.idCliente || !contract.cliente) {
      throw new NotFoundException('Contrato o cliente no encontrado');
    }

    // A customer's primary company cannot authorize an unattributed contract.
    const idEmpresa = contract.idEmpresa ?? (isAdministrator(currentUser.roles) ? contract.cliente.idEmpresa : null);

    if (!this.canAccessCompany(idEmpresa, currentUser)) {
      throw new BadRequestException('El contrato no pertenece a tu empresa');
    }

    if (!['Firmado', 'Activo', 'Suspendido', 'Moroso'].includes(contract.estado)) {
      throw new BadRequestException('Debes confirmar la firma del contrato antes de preparar la instalación');
    }

    const existing = await this.prisma.servicioContratado.findFirst({
      where: {
        idContrato,
        estadoOperativo: { not: 'Baja' },
      },
      orderBy: { fechaCreacion: 'desc' },
      include: SERVICE_INCLUDE,
    });

    if (existing) {
      this.assertServiceCompany(existing.idEmpresa, currentUser);
      return companyResponse(existing, currentUser);
    }

    const tipoServicio = serviceTypeFromPlan(contract.plan?.tipoPlan);

    if (!tipoServicio) {
      throw new BadRequestException('El tipo del plan no permite determinar el servicio a instalar');
    }

    const idDireccion = await this.resolvePrimaryAddressId(contract.idCliente);

    if (!idDireccion) {
      throw new BadRequestException('El cliente no tiene una dirección registrada para preparar la instalación');
    }

    const created = await this.prisma.servicioContratado.create({
      data: {
        idCliente: contract.idCliente,
        idEmpresa,
        idContrato,
        idDireccion,
        idZonaPago: contract.idZonaPago,
        tipoServicio,
        estadoOperativo: 'Pendiente Instalacion',
      },
      include: SERVICE_INCLUDE,
    });

    await this.auditService.record({
      idUsuario: currentUser.idUsuario,
      accion: 'CREAR_SERVICIO_DESDE_CONTRATO_FIRMADO',
      entidadAfectada: 'servicio_contratado',
      idEntidadAfectada: created.idServicio,
      valorNuevo: {
        idCliente: created.idCliente,
        idContrato,
        idEmpresa,
        idDireccion,
        idZonaPago: created.idZonaPago,
        tipoServicio,
        estadoOperativo: created.estadoOperativo,
      },
    });

    await this.reconcileCustomerStatus(created.idCliente);

    return companyResponse(created, currentUser);
  }

  async update(idServicio: number, dto: UpdateServiceDto, currentUser: AuthUser) {
    const service = await this.getServiceOrThrow(idServicio, currentUser);

    if (dto.estadoOperativo === 'Baja' && service.estadoOperativo !== 'Baja') {
      throw new BadRequestException('La baja requiere su operacion autorizada; no puede aplicarse mediante el cambio generico de estado');
    }

    if (dto.estadoOperativo === 'Activo' && service.estadoOperativo !== 'Activo') {
      // FINET 13-11-2026: no manual reactivation while a withdrawal for morosity is active (until cancelled or resolved).
      const withdrawal = await findActiveWithdrawal(this.prisma, idServicio, service.idEmpresa);
      if (withdrawal) {
        await this.auditService.record({
          idUsuario: currentUser.idUsuario,
          accion: 'RECHAZAR_ACTIVACION_MANUAL_SERVICIO',
          entidadAfectada: 'servicio_contratado',
          idEntidadAfectada: idServicio,
          valorAnterior: { estadoOperativo: service.estadoOperativo },
          valorNuevo: { estadoSolicitado: dto.estadoOperativo, motivo: 'RETIRO_MOROSIDAD_ACTIVO', idSolicitudRetiro: withdrawal.idSolicitudRetiro },
        });
        throw activeWithdrawalReactivationError(withdrawal.idSolicitudRetiro);
      }
      const completedInstallation = await this.prisma.ordenTrabajo.findFirst({
        where: {
          idServicio,
          tipoOt: 'Instalacion',
          estado: 'Completada',
        },
        select: { idOt: true },
      });

      if (!canActivateService({
        intent: 'MANUAL_SERVICE_CHANGE',
        targetStatus: dto.estadoOperativo,
        currentStatus: service.estadoOperativo,
        installationCompleted: Boolean(completedInstallation),
      })) {
        await this.auditService.record({
          idUsuario: currentUser.idUsuario,
          accion: 'RECHAZAR_ACTIVACION_MANUAL_SERVICIO',
          entidadAfectada: 'servicio_contratado',
          idEntidadAfectada: idServicio,
          valorAnterior: { estadoOperativo: service.estadoOperativo },
          valorNuevo: { estadoSolicitado: dto.estadoOperativo },
        });
        throw new BadRequestException(
          'El servicio no puede activarse sin una instalacion completada asociada',
        );
      }
    }
    const data: Prisma.ServicioContratadoUncheckedUpdateInput = {
      tipoServicio: dto.tipoServicio,
      estadoOperativo: dto.estadoOperativo,
      observaciones: dto.observaciones === undefined ? undefined : dto.observaciones.trim() || null,
      idZonaPago: dto.idZonaPago,
    };
    const technicalData = this.technicalData(dto);

    if (dto.idZonaPago !== undefined) {
      await this.assertPaymentZone(dto.idZonaPago, service.idEmpresa);
    }

    if (technicalData) {
      data.datosTecnicos = this.mergeTechnicalData(service.datosTecnicos, technicalData);
    }

    const updated = await this.prisma.servicioContratado.update({
      where: { idServicio },
      data,
      include: SERVICE_INCLUDE,
    });

    await this.auditService.record({
      idUsuario: currentUser.idUsuario,
      accion: 'ACTUALIZAR_SERVICIO_CONTRATADO',
      entidadAfectada: 'servicio_contratado',
      idEntidadAfectada: idServicio,
      valorAnterior: {
        tipoServicio: service.tipoServicio,
        estadoOperativo: service.estadoOperativo,
        observaciones: service.observaciones,
        datosTecnicos: service.datosTecnicos,
      },
      valorNuevo: {
        tipoServicio: updated.tipoServicio,
        estadoOperativo: updated.estadoOperativo,
        observaciones: updated.observaciones,
        datosTecnicos: updated.datosTecnicos,
      },
    });

    return companyResponse(updated, currentUser);
  }

  /**
   * Administrative baja (Administrador only, closed non-morosity reason). A morosity baja is ONLY the guided withdrawal
   * started from the Libro de Control after a valid suspension: this route rejects any suspended service and any
   * contract with overdue collectible debt (covered by an agreement or not), so a payment or an agreement changing the
   * state can never turn it into a shortcut.
   */
  async deactivate(idServicio: number, dto: DeactivateServiceDto, currentUser: AuthUser) {
    if (!isAdministrator(currentUser.roles)) {
      throw new ForbiddenException({ code: 'ADMIN_DEACTIVATION_ONLY', message: 'La baja administrativa la autoriza solo un Administrador. La baja por morosidad se inicia desde el Libro de Control.' });
    }
    const reason = dto.motivoAdministrativo;
    if (!ADMIN_DEACTIVATION_REASONS.includes(reason)) throw new BadRequestException('Indica un motivo administrativo válido (no morosidad)');
    const service = await this.getServiceOrThrow(idServicio, currentUser);

    if (service.estadoOperativo === 'Baja') {
      return companyResponse(service, currentUser);
    }

    if (service.idContrato && (!service.contrato ||
      service.contrato.idEmpresa !== service.idEmpresa || service.contrato.idCliente !== service.idCliente)) {
      throw new BadRequestException('El contrato asociado no corresponde al cliente y empresa del servicio');
    }

    const observation = dto.observacion?.trim() || null;
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id_servicio FROM servicio_contratado WHERE id_servicio = ${idServicio} FOR UPDATE`;
      if (service.idContrato) {
        await tx.$queryRaw`SELECT id_contrato FROM contrato WHERE id_contrato = ${service.idContrato} FOR UPDATE`;
      }
      const fresh = await this.getServiceOrThrow(idServicio, currentUser, tx);
      if (fresh.estadoOperativo === 'Baja') return fresh;
      if (!fresh.idEmpresa) throw new BadRequestException('El servicio no tiene empresa asociada');
      if (fresh.idCliente !== service.idCliente || fresh.idEmpresa !== service.idEmpresa || fresh.idContrato !== service.idContrato) {
        throw new BadRequestException('Las relaciones del servicio cambiaron; vuelve a consultar');
      }
      if (fresh.idContrato && (!fresh.contrato || fresh.contrato.idEmpresa !== fresh.idEmpresa || fresh.contrato.idCliente !== fresh.idCliente)) {
        throw new BadRequestException('El contrato asociado no corresponde al cliente y empresa del servicio');
      }
      const withdrawal = await tx.servicioRetiroSolicitud.findFirst({ where: activeWithdrawalWhere(idServicio, fresh.idEmpresa) });
      if (withdrawal) throw new BadRequestException('El retiro por morosidad requiere cierre tecnico autorizado; la solicitud no confirma la baja');
      // PR #81 (45d4dda6) + FINET 13-11-2026: never the shortcut of a morosity baja. A suspended service leaves only through
      // payment (reactivation) or the guided withdrawal; an operational service with overdue collectible debt must
      // regularize it first. An active agreement does not open this route: the debt still exists.
      const morosityRequired = () => new BadRequestException({
        code: 'MOROSITY_WITHDRAWAL_REQUIRED',
        message: 'Este servicio no puede darse de baja administrativamente: un servicio suspendido o con deuda vencida solo se da de baja desde el Libro de Control (suspensión y retiro guiado). El servicio pasa a Baja cuando el retiro técnico está aprobado.',
      });
      if (fresh.estadoOperativo === 'Suspendido') throw morosityRequired();
      if (fresh.idContrato) {
        const invoices = await tx.factura.findMany({
          where: { idContrato: fresh.idContrato, contrato: { idEmpresa: fresh.idEmpresa, idCliente: fresh.idCliente } },
          include: { pagos: true, prorrogasPago: APPROVED_EXTENSIONS, conveniosPago: { where: { estado: { in: ACTIVE_AGREEMENT_STATES } } } },
        });
        if (overdueDebtSummary(invoices).overdueCount > 0) throw morosityRequired();
      }
      const deactivatedService = await tx.servicioContratado.update({
        where: { idServicio },
        data: {
          estadoOperativo: 'Baja',
          observaciones: observation ?? service.observaciones,
        },
        include: SERVICE_INCLUDE,
      });

      if (service.idContrato) {
        const operationalServices = await tx.servicioContratado.count({
          where: {
            idContrato: service.idContrato,
            estadoOperativo: { not: 'Baja' },
          },
        });

        if (operationalServices === 0) {
          await tx.contrato.update({
            where: { idContrato: service.idContrato },
            data: { estado: 'Baja' },
          });
        }
      }

      await tx.$queryRaw`SELECT id_cliente FROM cliente WHERE id_cliente = ${deactivatedService.idCliente} FOR UPDATE`;
      await this.reconcileCustomerStatus(deactivatedService.idCliente, tx);
    await this.auditService.record({
      idUsuario: currentUser.idUsuario,
      accion: 'DAR_BAJA_SERVICIO',
      entidadAfectada: 'servicio_contratado',
      idEntidadAfectada: idServicio,
      valorAnterior: {
        estadoOperativo: fresh.estadoOperativo,
        observaciones: fresh.observaciones,
      },
      valorNuevo: {
        estadoOperativo: deactivatedService.estadoOperativo,
        observacion: observation,
        idContrato: deactivatedService.idContrato,
        tipoBaja: 'ADMINISTRATIVA',
        motivoAdministrativo: reason,
      },
    }, tx);
      // FINET 13-11-2026 (also PR #81): if this ended the customer's last operational relationship in the company, the
      // excliente is visible in Prospectos of that company (same customer, no duplicated identity). Same helper as the
      // withdrawal finalization; a failure rolls back the whole deactivation.
      await ensureFormerCustomerProspect(tx, this.auditService, { idCliente: deactivatedService.idCliente, idEmpresa: fresh.idEmpresa, idUsuario: currentUser.idUsuario });
      return deactivatedService;
    });

    return companyResponse(updated, currentUser);
  }

  async attachEquipment(idServicio: number, dto: AttachEquipmentDto, currentUser: AuthUser) {
    const service = await this.getServiceOrThrow(idServicio, currentUser);

    if (!dto.idUnidad && !dto.numeroSerie?.trim()) {
      throw new BadRequestException('Debes indicar ID de equipo o numero de serie');
    }

    const unit = dto.idUnidad
      ? await this.prisma.unidadEquipo.findUnique({ where: { idUnidad: dto.idUnidad } })
      : await this.prisma.unidadEquipo.findUnique({ where: { numeroSerie: dto.numeroSerie?.trim() ?? '' } });

    if (!unit) {
      throw new NotFoundException('Equipo no encontrado');
    }

    if (unit.idEmpresa && service.idEmpresa && unit.idEmpresa !== service.idEmpresa) {
      throw new BadRequestException('El equipo no pertenece a la empresa del servicio');
    }

    if (['Bloqueado', 'Baja Definitiva'].includes(unit.estado)) {
      throw new BadRequestException('Un equipo bloqueado o dado de baja no puede reasignarse');
    }

    const technicalNotes = [
      unit.diagnosticoTecnico,
      dto.macAddress || dto.puertoOlt || dto.observaciones
        ? `Servicio ${idServicio} - MAC: ${dto.macAddress ?? '-'}; Puerto OLT: ${dto.puertoOlt ?? '-'}; ${dto.observaciones ?? ''}`.trim()
        : null,
    ]
      .filter(Boolean)
      .join('\n');

    const updated = await this.prisma.unidadEquipo.update({
      where: { idUnidad: unit.idUnidad },
      data: {
        idServicio,
        idClienteInstalado: service.idCliente,
        idEmpresa: service.idEmpresa ?? unit.idEmpresa,
        modelo: dto.modelo?.trim() || unit.modelo,
        estado: 'Instalado',
        diagnosticoTecnico: technicalNotes || unit.diagnosticoTecnico,
        modalidadAsignacion: dto.modalidadAsignacion ?? unit.modalidadAsignacion ?? 'Propiedad empresa',
        valorArriendoMensual: dto.modalidadAsignacion && dto.modalidadAsignacion !== 'Arriendo'
          ? null
          : dto.valorArriendoMensual,
        fechaInicioAsignacion: dto.fechaInicioAsignacion ? new Date(dto.fechaInicioAsignacion) : unit.fechaInicioAsignacion,
      },
    });

    await this.auditService.record({
      idUsuario: currentUser.idUsuario,
      accion: 'ASOCIAR_EQUIPO_SERVICIO',
      entidadAfectada: 'unidad_equipo',
      idEntidadAfectada: updated.idUnidad,
      valorAnterior: {
        idServicio: unit.idServicio,
        estado: unit.estado,
        idClienteInstalado: unit.idClienteInstalado,
      },
      valorNuevo: {
        idServicio,
        idCliente: service.idCliente,
        numeroSerie: updated.numeroSerie,
        modalidadAsignacion: updated.modalidadAsignacion,
        valorArriendoMensual: updated.valorArriendoMensual ? Number(updated.valorArriendoMensual) : null,
      },
    });

    return this.detail(idServicio, currentUser);
  }

  async installAvailability(
    idServicio: number,
    dto: ServiceInstallAvailabilityDto,
    currentUser: AuthUser,
  ) {
    const service = await this.getServiceOrThrow(idServicio, currentUser);

    await this.validateServiceInstallOrderPreconditions(service);
    this.validateInstallSchedule(dto.fechaProgramada, dto.horaVisita);

    return this.buildInstallAvailability(service.idEmpresa, dto.fechaProgramada, dto.horaVisita);
  }

  async installDayAvailability(
    idServicio: number,
    dto: ServiceInstallDayAvailabilityDto,
    currentUser: AuthUser,
  ) {
    const service = await this.getServiceOrThrow(idServicio, currentUser);

    await this.validateServiceInstallOrderPreconditions(service);
    this.validateInstallDate(dto.fechaProgramada);

    const availability = await this.buildInstallAvailability(
      service.idEmpresa,
      dto.fechaProgramada,
      ALTERNATIVE_VISIT_TIMES[0],
    );

    return {
      fechaProgramada: dto.fechaProgramada,
      horarios: availability.horarios,
    };
  }

  async createInstallOrder(
    idServicio: number,
    dto: CreateServiceInstallOrderDto,
    currentUser: AuthUser,
  ) {
    const service = await this.getServiceOrThrow(idServicio, currentUser);
    const scheduledDate = this.validateInstallSchedule(dto.fechaProgramada, dto.horaVisita);

    await this.validateServiceInstallOrderPreconditions(service);

    if (!service.idEmpresa) {
      throw new BadRequestException('El servicio no tiene empresa asociada');
    }

    const direccion = await this.resolveServiceAddress(service);

    if (!direccion) {
      throw new BadRequestException('El servicio no tiene direccion registrada para coordinar la instalacion');
    }

    const availability = await this.buildInstallAvailability(service.idEmpresa, dto.fechaProgramada, dto.horaVisita);
    const technician = availability.tecnicosDisponibles.find((item) => item.idTecnico === dto.idTecnico);

    if (!technician) {
      throw new BadRequestException('El tecnico seleccionado no esta disponible para ese horario');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const createdOrder = await tx.ordenTrabajo.create({
        data: {
          idEmpresa: service.idEmpresa,
          idCliente: service.idCliente,
          idTecnico: dto.idTecnico,
          idDireccion: direccion.idDireccion,
          idServicio: service.idServicio,
          tipoOt: 'Instalacion',
          prioridad: dto.prioridad ?? 'Media',
          estado: 'Pendiente',
          fechaCreacion: new Date(),
          fechaProgramada: scheduledDate,
          observaciones: buildInstallOrderObservations({
            tipoConexion: dto.tipoConexion,
            horaVisita: dto.horaVisita,
            observacionesAgenda: dto.observaciones,
          }),
          resueltoRemotamente: false,
        },
      });
      const orden = await tx.ordenTrabajo.update({
        where: { idOt: createdOrder.idOt },
        data: { codigoSeguimiento: generateWorkOrderCode(createdOrder.tipoOt, createdOrder.idOt) },
      });
      const updatedService = await tx.servicioContratado.update({
        where: { idServicio: service.idServicio },
        data: { estadoOperativo: 'Instalacion Programada' },
        include: SERVICE_INCLUDE,
      });

      await tx.historialOt.create({
        data: {
          idOt: orden.idOt,
          idUsuario: currentUser.idUsuario,
          estadoAnterior: 'Sin orden',
          estadoNuevo: 'Pendiente',
          observaciones: orden.observaciones,
          fechaHora: new Date(),
        },
      });

      return {
        orden: {
          ...orden,
          tipoConexion: dto.tipoConexion,
          horaVisita: dto.horaVisita,
          observacionesAgenda: dto.observaciones?.trim() || null,
          tecnico: technician,
        },
        servicio: updatedService,
      };
    });

    await this.auditService.record({
      idUsuario: currentUser.idUsuario,
      accion: 'GENERAR_ORDEN_INSTALACION_SERVICIO',
      entidadAfectada: 'orden_trabajo',
      idEntidadAfectada: result.orden.idOt,
      valorNuevo: {
        idCliente: service.idCliente,
        idServicio: service.idServicio,
        fechaProgramada: dto.fechaProgramada,
        horaVisita: dto.horaVisita,
        tipoConexion: dto.tipoConexion,
        idTecnico: dto.idTecnico,
        tecnico: technician.nombreCompleto,
        prioridad: dto.prioridad ?? 'Media',
        codigoSeguimiento: result.orden.codigoSeguimiento,
      },
    });

    return result;
  }

  private async getServiceOrThrow(idServicio: number, currentUser: AuthUser, tx: Prisma.TransactionClient = this.prisma) {
    const service = await tx.servicioContratado.findUnique({
      where: { idServicio },
      include: SERVICE_INCLUDE,
    });

    if (!service) {
      throw new NotFoundException('Servicio contratado no encontrado');
    }

    if (!this.canAccessCompany(service.idEmpresa, currentUser)) {
      throw new BadRequestException('El servicio no pertenece a tu empresa');
    }

    return service;
  }

  private async getCustomerOrThrow(idCliente: number, currentUser: AuthUser) {
    const customer = await this.prisma.cliente.findUnique({
      where: { idCliente },
      include: { contratos: { select: { idEmpresa: true } } },
    });

    if (!customer) {
      throw new NotFoundException('Cliente no encontrado');
    }

    const canAccess = isAdministrator(currentUser.roles) ||
      Boolean(currentUser.idEmpresa && (customer.idEmpresa === currentUser.idEmpresa ||
      customer.contratos.some((contract) => contract.idEmpresa === currentUser.idEmpresa)));

    if (!canAccess) {
      throw new BadRequestException('El cliente no pertenece a tu empresa');
    }

    return customer;
  }

  private async resolveCompanyId(
    dto: CreateServiceDto,
    customer: { idEmpresa: number | null },
    currentUser: AuthUser,
  ) {
    if (!isAdministrator(currentUser.roles)) {
      if (!currentUser.idEmpresa) {
        throw new BadRequestException('El usuario no tiene empresa asociada');
      }

      return currentUser.idEmpresa;
    }

    if (dto.idEmpresa) {
      return dto.idEmpresa;
    }

    if (dto.idContrato) {
      const contract = await this.prisma.contrato.findUnique({ where: { idContrato: dto.idContrato } });
      return contract?.idEmpresa ?? customer.idEmpresa;
    }

    if (!customer.idEmpresa) {
      throw new BadRequestException('Debe indicar empresa del servicio');
    }

    return customer.idEmpresa;
  }

  private async assertContract(idContrato: number, idCliente: number, idEmpresa: number | null) {
    const contract = await this.prisma.contrato.findUnique({ where: { idContrato } });

    if (!contract || contract.idCliente !== idCliente || contract.idEmpresa !== idEmpresa) {
      throw new BadRequestException('El contrato no corresponde al cliente y empresa seleccionados');
    }

    if (!['Firmado', 'Activo', 'Suspendido', 'Moroso'].includes(contract.estado)) {
      throw new BadRequestException('Debes confirmar la firma del contrato antes de crear un servicio');
    }

    return contract;
  }

  private async resolvePrimaryAddressId(idCliente: number) {
    const address = await this.prisma.direccionServicio.findFirst({
      where: { idCliente },
      orderBy: [{ esPrincipal: 'desc' }, { idDireccion: 'asc' }],
      select: { idDireccion: true },
    });

    return address?.idDireccion;
  }

  private async reconcileCustomerStatus(idCliente: number, tx: Prisma.TransactionClient = this.prisma) {
    const customer = await tx.cliente.findUnique({
      where: { idCliente },
      include: {
        contratos: { select: { estado: true } },
        servicios: { select: { estadoOperativo: true } },
      },
    });

    if (!customer) {
      return;
    }

    const nextStatus = resolveCustomerLifecycleStatus({
      currentStatus: customer.estado,
      contractStates: customer.contratos.map((contract) => contract.estado),
      serviceStates: customer.servicios.map((service) => service.estadoOperativo),
    });

    if (nextStatus !== customer.estado) {
      await tx.cliente.update({ where: { idCliente }, data: { estado: nextStatus } });
    }
  }

  private async assertAddress(idDireccion: number | undefined, idCliente: number) {
    if (!idDireccion) {
      return;
    }

    const address = await this.prisma.direccionServicio.findUnique({ where: { idDireccion } });

    if (!address || address.idCliente !== idCliente) {
      throw new BadRequestException('La direccion no corresponde al cliente seleccionado');
    }
  }

  // An administrator viewing one company sees only that company's services, consistent with
  // the scoped customer contracts. Other roles are already limited by serviceCompanyScope.
  private administratorViewScope(currentUser: AuthUser, scope?: string): Prisma.ServicioContratadoWhereInput {
    if (!isAdministrator(currentUser.roles) || scope === undefined || scope === '' || scope === 'consolidado') return {};
    const idEmpresa = Number(scope);
    if (!Number.isSafeInteger(idEmpresa) || idEmpresa < 1) throw new BadRequestException('La vista de empresa no es valida');
    return { idEmpresa };
  }

  private serviceCompanyScope(currentUser: AuthUser): Prisma.ServicioContratadoWhereInput {
    if (isAdministrator(currentUser.roles)) {
      return {};
    }

    if (!currentUser.idEmpresa) {
      throw new BadRequestException('El usuario no tiene empresa asociada');
    }

    return { idEmpresa: currentUser.idEmpresa };
  }

  private canAccessCompany(idEmpresa: number | null, currentUser: AuthUser) {
    return isAdministrator(currentUser.roles) || Boolean(currentUser.idEmpresa && idEmpresa === currentUser.idEmpresa);
  }

  private assertServiceCompany(idEmpresa: number | null, currentUser: AuthUser) {
    if (!this.canAccessCompany(idEmpresa, currentUser)) throw new BadRequestException('El servicio no pertenece a tu empresa');
  }

  /** FSM-derived orders may carry only id_ticket. Attribute them in this read model,
   * checking every relationship without writing to the shared FSM order table.
   */
  private async withTicketWorkOrders(services: ServiceWithRelations[]) {
    const byTicket = new Map<number, ServiceWithRelations>();
    for (const service of services) for (const ticket of service.tickets ?? []) {
      if (ticket.idServicio === service.idServicio && ticket.idCliente === service.idCliente
        && ticket.idEmpresa === service.idEmpresa && service.idEmpresa !== null) byTicket.set(ticket.idTicket, service);
    }
    const linked = byTicket.size ? await this.prisma.ordenTrabajo.findMany({ where: { OR: [...byTicket].map(([idTicket, service]) => ({
      idTicket, idEmpresa: service.idEmpresa, idCliente: service.idCliente,
    })) }, orderBy: [{ fechaCreacion: 'desc' }, { idOt: 'desc' }] }) : [];
    return services.map(service => {
      const orders = new Map((service.ordenes ?? []).map(order => [order.idOt, order]));
      for (const order of linked) {
        if (order.idTicket === null || byTicket.get(order.idTicket)?.idServicio !== service.idServicio
          || order.idEmpresa !== service.idEmpresa || order.idCliente !== service.idCliente
          || (order.idServicio !== null && order.idServicio !== service.idServicio)) continue;
        orders.set(order.idOt, order);
      }
      return { ...service, ordenes: [...orders.values()].sort((a, b) =>
        (b.fechaCreacion?.getTime() ?? 0) - (a.fechaCreacion?.getTime() ?? 0) || b.idOt - a.idOt).slice(0, 20) };
    });
  }

  private async withInstallationContext(services: ServiceWithRelations[]) {
    const completedInstallationByService = new Map<number, ServiceWithRelations['ordenes'][number]>();
    const serviceIds = services.map((service) => service.idServicio);
    const [g3Installations, g1Activations] = serviceIds.length
      ? await Promise.all([
        this.prisma.integracionInstalacionG3.findMany({
          where: {
            idServicio: { in: serviceIds },
            estadoIntegracion: 'COMPLETADA',
          },
          orderBy: { idIntegracion: 'desc' },
          select: {
            idIntegracion: true,
            idEmpresa: true,
            idContrato: true,
            idCliente: true,
            idServicio: true,
            idOtG3: true,
            codigoOtG3: true,
            estadoIntegracion: true,
            estadoOtG3: true,
            fechaCierreProcesado: true,
          },
        }),
        this.prisma.integracionActivacionG1.findMany({
          where: { idServicio: { in: serviceIds } },
          orderBy: [{ createdAt: 'desc' }, { idIntegracion: 'desc' }],
          select: {
            idIntegracion: true,
            idEmpresa: true,
            idContrato: true,
            idCliente: true,
            idServicio: true,
            estadoIntegracion: true,
            ultimoErrorSanitizado: true,
            fechaCompletado: true,
            updatedAt: true,
          },
        }),
      ])
      : [[], []];
    const serviceById = new Map(services.map((service) => [service.idServicio, service]));
    const consistentContract = (service: ServiceWithRelations) => service.contrato?.idContrato === service.idContrato
      && service.contrato?.idEmpresa === service.idEmpresa && service.contrato?.idCliente === service.idCliente;
    const g3ByService = new Map<number, (typeof g3Installations)[number]>();
    for (const installation of g3Installations) {
      if (!installation.idServicio || g3ByService.has(installation.idServicio)) continue;
      const service = serviceById.get(installation.idServicio);
      if (service && consistentContract(service) && installation.idEmpresa === service.idEmpresa && installation.idContrato === service.idContrato
        && installation.idCliente === service.idCliente && installation.estadoOtG3 === 'COMPLETADA' && installation.fechaCierreProcesado) {
        g3ByService.set(installation.idServicio, installation);
      }
    }
    const g1ByService = new Map<number, (typeof g1Activations)[number]>();
    for (const activation of g1Activations) {
      if (g1ByService.has(activation.idServicio)) continue;
      const service = serviceById.get(activation.idServicio);
      if (service && consistentContract(service) && activation.idEmpresa === service.idEmpresa && activation.idContrato === service.idContrato
        && activation.idCliente === service.idCliente) {
        g1ByService.set(activation.idServicio, activation);
      }
    }

    for (const service of services) {
      const installation = service.ordenes
        .filter((order) =>
          isInstallationType(order.tipoOt) && isCompletedWorkOrder(order.estado)
          && order.idEmpresa === service.idEmpresa && order.idServicio === service.idServicio
          && (order.idCliente === null || order.idCliente === service.idCliente)
          && consistentContract(service),
        )
        .sort((left, right) => {
          const leftDate = left.fechaCompletada?.getTime() ?? left.fechaCreacion?.getTime() ?? 0;
          const rightDate = right.fechaCompletada?.getTime() ?? right.fechaCreacion?.getTime() ?? 0;
          return rightDate - leftDate;
        })[0];

      if (installation) {
        completedInstallationByService.set(service.idServicio, installation);
      }
    }

    const technicianIds = [...new Set(
      [...completedInstallationByService.entries()]
        .filter(([idServicio]) => !g3ByService.has(idServicio))
        .map(([, order]) => order.idTecnico)
        .filter((id): id is number => id !== null),
    )];
    const technicians = technicianIds.length
      ? await this.prisma.usuario.findMany({
        where: { idUsuario: { in: technicianIds } },
        select: { idUsuario: true, nombreCompleto: true },
      })
      : [];
    const technicianById = new Map(technicians.map((technician) => [technician.idUsuario, technician]));
    const declaredEquipment = await readDeclaredOrderEquipment(this.prisma, [...completedInstallationByService.values()]);

    return services.map((service) => {
      const localInstallation = completedInstallationByService.get(service.idServicio);
      const g3Installation = g3ByService.get(service.idServicio);
      const g1Activation = g1ByService.get(service.idServicio);
      const technicalData = service.datosTecnicos && typeof service.datosTecnicos === 'object' && !Array.isArray(service.datosTecnicos)
        ? service.datosTecnicos as Record<string, Prisma.JsonValue>
        : {};
      const g3Result = technicalData.resultadoInstalacion
        && typeof technicalData.resultadoInstalacion === 'object'
        && !Array.isArray(technicalData.resultadoInstalacion)
        ? technicalData.resultadoInstalacion as Record<string, Prisma.JsonValue>
        : {};
      const sameTechnicalOrder = technicalData.fuenteInstalacion === 'G3'
        && String(technicalData.idOtG3) === g3Installation?.idOtG3;
      const fechaCompletadaG3 = !sameTechnicalOrder ? null : typeof technicalData.fechaCompletadaG3 === 'string'
        ? technicalData.fechaCompletadaG3
        : typeof g3Result.fecha_completada === 'string'
          ? g3Result.fecha_completada
          : null;
      const idTecnicoG3 = !sameTechnicalOrder ? null : typeof technicalData.idTecnicoG3 === 'number'
        ? technicalData.idTecnicoG3
        : typeof g3Result.id_tecnico === 'number'
          ? g3Result.id_tecnico
          : null;

      return {
        ...service,
        instalacion: g3Installation
          ? {
            fuente: 'G3',
            idOt: g3Installation.idOtG3,
            codigoSeguimiento: g3Installation.codigoOtG3,
            estado: g3Installation.estadoIntegracion,
            fechaCompletada: fechaCompletadaG3,
            fechaProcesamiento: g3Installation.fechaCierreProcesado,
            idTecnico: null,
            idTecnicoG3,
            tecnico: null,
          }
          : localInstallation
            ? {
              fuente: 'LEGACY_LOCAL',
              idOt: localInstallation.idOt,
              codigoSeguimiento: localInstallation.codigoSeguimiento,
              estado: localInstallation.estado,
              fechaCompletada: localInstallation.fechaCompletada,
              fechaProcesamiento: null,
              idTecnico: localInstallation.idTecnico,
              idTecnicoG3: null,
              tecnico: localInstallation.idTecnico ? technicianById.get(localInstallation.idTecnico) ?? null : null,
              antecedenteTecnico: persistedOrderTechnicalData(localInstallation,
                declaredEquipment.get(`${localInstallation.idEmpresa}:${localInstallation.idOt}`)),
            }
            : null,
        integracionG1: g1Activation
          ? {
            fuente: 'G1',
            idIntegracion: g1Activation.idIntegracion,
            estadoIntegracion: g1Activation.estadoIntegracion,
            ultimoErrorSanitizado: g1Activation.ultimoErrorSanitizado,
            fechaCompletado: g1Activation.fechaCompletado,
            updatedAt: g1Activation.updatedAt,
          }
          : null,
      };
    });
  }

  private technicalData(dto: ServiceTechnicalDataDto) {
    const data = {
      tecnologia: dto.tecnologia?.trim() || undefined,
      velocidad: dto.velocidad?.trim() || undefined,
      macAddress: dto.macAddress?.trim().toUpperCase() || undefined,
      puertoOlt: dto.puertoOlt?.trim() || undefined,
      ipAsignada: dto.ipAsignada?.trim() || undefined,
      observacionesTecnicas: dto.observacionesTecnicas?.trim() || undefined,
      cajaNap: dto.cajaNap?.trim() || undefined,
      numeroPoste: dto.numeroPoste?.trim() || undefined,
      caracteristicasComerciales: dto.caracteristicasComerciales?.trim() || undefined,
    };
    const clean = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));

    return Object.keys(clean).length ? clean : undefined;
  }

  private mergeTechnicalData(
    current: Prisma.JsonValue | null,
    next: Record<string, unknown>,
  ): Prisma.InputJsonObject {
    const currentObject =
      current && typeof current === 'object' && !Array.isArray(current)
        ? (current as Record<string, unknown>)
        : {};

    return { ...currentObject, ...next } as Prisma.InputJsonObject;
  }

  private async assertPaymentZone(idZonaPago: number | undefined, idEmpresa: number | null) {
    if (!idZonaPago) {
      return;
    }

    const zone = await this.prisma.zonaPago.findUnique({ where: { idZonaPago } });

    if (!zone || zone.activo === false) {
      throw new BadRequestException('Zona de pago inexistente o inactiva');
    }

    if (zone.idEmpresa && idEmpresa && zone.idEmpresa !== idEmpresa) {
      throw new BadRequestException('La zona de pago no pertenece a la empresa del servicio');
    }
  }

  private async validateServiceInstallOrderPreconditions(service: ServiceWithRelations) {
    if (!service.idEmpresa) {
      throw new BadRequestException('El servicio no tiene empresa asociada');
    }

    const normalizedStatus = this.normalizeStatus(service.estadoOperativo);
    const canSchedule =
      normalizedStatus === 'pendiente' ||
      (normalizedStatus.includes('pendiente') && normalizedStatus.includes('instalacion'));

    if (!canSchedule) {
      throw new BadRequestException('Solo un servicio pendiente de instalacion puede generar una orden de instalacion');
    }

    if (!service.contrato || !['Firmado', 'Activo', 'Suspendido', 'Moroso'].includes(service.contrato.estado)) {
      throw new BadRequestException('El contrato asociado no esta vigente para generar la instalacion');
    }

    const existingOrder = await this.prisma.ordenTrabajo.findFirst({
      where: {
        idServicio: service.idServicio,
        tipoOt: 'Instalacion',
        estado: { notIn: CLOSED_INSTALL_ORDER_STATES },
      },
    });

    if (existingOrder) {
      throw new BadRequestException('El servicio ya tiene una orden de instalacion pendiente');
    }
  }

  private validateInstallDate(dateValue: string) {
    const scheduledDate = parseDateOnly(dateValue);
    const today = todayDateOnly();
    const latestScheduledDate = addYearsToDateOnly(today, 1);

    if (!scheduledDate) {
      throw new BadRequestException('La fecha programada no es una fecha calendario valida');
    }

    if (dateValue < today) {
      throw new BadRequestException('La fecha programada no puede ser anterior a hoy');
    }

    if (dateValue > latestScheduledDate) {
      throw new BadRequestException('La fecha programada no puede superar un ano desde hoy');
    }

    return scheduledDate;
  }

  private validateInstallSchedule(dateValue: string, timeValue: string) {
    const scheduledDate = this.validateInstallDate(dateValue);

    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeValue)) {
      throw new BadRequestException('La hora de visita no tiene un formato valido');
    }

    if (dateValue === todayDateOnly() && timeValue <= this.currentChileTime()) {
      throw new BadRequestException('La fecha y hora de visita deben ser posteriores a la hora actual');
    }

    return scheduledDate;
  }

  private async buildInstallAvailability(
    idEmpresa: number | null,
    requestedDate: string,
    requestedTime: string,
  ) {
    if (!idEmpresa) {
      throw new BadRequestException('El servicio no tiene empresa asociada');
    }

    const technicians = await this.prisma.usuario.findMany({
      where: {
        idEmpresa,
        activo: true,
        usuarioRoles: {
          some: {
            rol: {
              nombreRol: { in: ['Terreno', 'TECNICO_TERRENO'] },
            },
          },
        },
      },
      orderBy: { nombreCompleto: 'asc' },
      select: {
        idUsuario: true,
        nombreCompleto: true,
        email: true,
      },
    });
    const technicianIds = technicians.map((technician) => technician.idUsuario);

    if (!technicianIds.length) {
      return {
        fechaProgramada: requestedDate,
        horaVisita: requestedTime,
        tecnicosDisponibles: [],
        alternativas: [],
        horarios: ALTERNATIVE_VISIT_TIMES.map((horaVisita) => ({
          horaVisita,
          disponible: false,
          motivo: 'No hay técnicos activos para esta empresa',
          tecnicosDisponibles: [],
        })),
        mensaje: 'No existen tecnicos en terreno activos para la empresa seleccionada',
      };
    }

    const latestScheduledDate = addYearsToDateOnly(todayDateOnly(), 1);
    const proposedAlternativeDate = this.addDaysToDateOnly(requestedDate, 14);
    const lastAlternativeDate = proposedAlternativeDate > latestScheduledDate
      ? latestScheduledDate
      : proposedAlternativeDate;
    const orders = await this.prisma.ordenTrabajo.findMany({
      where: {
        idEmpresa,
        idTecnico: { in: technicianIds },
        tipoOt: 'Instalacion',
        estado: { notIn: CLOSED_INSTALL_ORDER_STATES },
        fechaProgramada: {
          gte: parseDateOnly(requestedDate) ?? undefined,
          lte: parseDateOnly(lastAlternativeDate) ?? undefined,
        },
      },
      select: {
        idTecnico: true,
        fechaProgramada: true,
        observaciones: true,
      },
    });
    const busySlots = new Set<string>();

    for (const order of orders) {
      if (!order.idTecnico || !order.fechaProgramada) {
        continue;
      }

      const date = order.fechaProgramada.toISOString().slice(0, 10);
      const time = parseInstallOrderObservations(order.observaciones).horaVisita;
      busySlots.add(`${order.idTecnico}|${date}|${time ?? '*'}`);
    }

    const availableAt = (date: string, time: string) => technicians
      .filter(
        (technician) =>
          !busySlots.has(`${technician.idUsuario}|${date}|${time}`) &&
          !busySlots.has(`${technician.idUsuario}|${date}|*`),
      )
      .map((technician) => ({
        idTecnico: technician.idUsuario,
        nombreCompleto: technician.nombreCompleto,
        email: technician.email,
      }));
    const availableTechnicians = availableAt(requestedDate, requestedTime);
    const horarios = ALTERNATIVE_VISIT_TIMES.map((horaVisita) => {
      const pasado = requestedDate === todayDateOnly() && horaVisita <= this.currentChileTime();
      const tecnicosDisponibles = pasado ? [] : availableAt(requestedDate, horaVisita);

      return {
        horaVisita,
        disponible: tecnicosDisponibles.length > 0,
        motivo: pasado
          ? 'Horario ya pasado'
          : tecnicosDisponibles.length
            ? `${tecnicosDisponibles.length} técnico(s) disponible(s)`
            : 'Horario ocupado',
        tecnicosDisponibles,
      };
    });
    const alternatives: Array<{
      fechaProgramada: string;
      horaVisita: string;
      tecnicosDisponibles: ReturnType<typeof availableAt>;
    }> = [];

    if (!availableTechnicians.length) {
      const visitTimes = [...new Set([requestedTime, ...ALTERNATIVE_VISIT_TIMES])];

      for (let dayOffset = 0; dayOffset <= 14 && alternatives.length < 5; dayOffset += 1) {
        const date = this.addDaysToDateOnly(requestedDate, dayOffset);

        if (date > latestScheduledDate) {
          break;
        }

        for (const time of visitTimes) {
          if (date === requestedDate && time === requestedTime) {
            continue;
          }

          if (date === todayDateOnly() && time <= this.currentChileTime()) {
            continue;
          }

          const available = availableAt(date, time);

          if (available.length) {
            alternatives.push({
              fechaProgramada: date,
              horaVisita: time,
              tecnicosDisponibles: available,
            });
          }

          if (alternatives.length >= 5) {
            break;
          }
        }
      }
    }

    return {
      fechaProgramada: requestedDate,
      horaVisita: requestedTime,
      tecnicosDisponibles: availableTechnicians,
      alternativas: alternatives,
      horarios,
      mensaje: availableTechnicians.length
        ? `${availableTechnicians.length} tecnico(s) disponible(s) para la visita`
        : 'No existen tecnicos disponibles en el horario solicitado. Selecciona una alternativa',
    };
  }

  private async resolveServiceAddress(service: ServiceWithRelations) {
    if (service.idDireccion) {
      const address = await this.prisma.direccionServicio.findUnique({
        where: { idDireccion: service.idDireccion },
      });

      if (address) {
        return address;
      }
    }

    const principalAddress = await this.prisma.direccionServicio.findFirst({
      where: { idCliente: service.idCliente, esPrincipal: true },
      orderBy: { idDireccion: 'asc' },
    });

    if (principalAddress) {
      return principalAddress;
    }

    return this.prisma.direccionServicio.findFirst({
      where: { idCliente: service.idCliente },
      orderBy: { idDireccion: 'asc' },
    });
  }

  private addDaysToDateOnly(value: string, days: number) {
    const date = parseDateOnly(value);

    if (!date) {
      throw new BadRequestException('La fecha programada no es valida');
    }

    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  private currentChileTime(reference = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Santiago',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(reference);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));

    return `${values.hour}:${values.minute}`;
  }

  private normalizeStatus(value?: string | null) {
    return (value ?? '')
      .trim()
      .toLocaleLowerCase('es-CL')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }
}
