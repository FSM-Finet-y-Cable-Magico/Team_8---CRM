import axios from 'axios';

import { userFacingApiError } from './lib/user-facing-messages';
import { clearSession, currentSessionExpired } from './lib/session';

const envApiURL = import.meta.env.VITE_API_URL?.trim();
const loopbackApiURL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
const localHostnames = new Set(['localhost', '127.0.0.1', '::1']);

const isServedFromLocalhost = localHostnames.has(window.location.hostname);
const isLoopbackApiURL = Boolean(envApiURL && loopbackApiURL.test(envApiURL));
const apiBaseURL = envApiURL && (!isLoopbackApiURL || isServedFromLocalhost) ? envApiURL : '/api';

export type AuthUser = {
  idUsuario: number;
  idEmpresa: number | null;
  email: string | null;
  nombreCompleto: string;
  roles: string[];
};

export type Company = {
  idEmpresa: number;
  nombre: string;
};

export type WorkOrderTechnicalEvidence = {
  fuente: 'OT_PERSISTIDA'; idOt: number; idEmpresa: number | null;
  fechaCompletada: string | null; idTecnicoRegistrado: number | null; idTecnicoExterno: number | null;
  potenciaOpticaDbm: number | null; resueltoRemotamente: boolean | null;
  equiposDeclarados: { instalados: string[] | null; retirados: string[] | null } | null;
  asignacionInventarioConfirmada: false;
};

export type InstallationHistory = {
  scope: string;
  fuente: 'G8_PERSISTIDO';
  items: Array<{
    key: string; idEmpresa: number; fuente: 'G3' | 'LEGACY_LOCAL'; idOt: string | null;
    idContrato: number | null; idServicio: number | null; idCliente: number | null;
    estado: 'COMPLETADA';
    clasificacionFecha: 'REQUIERE_REVISION' | 'PENDIENTE_FECHA_TECNICA' | 'FECHA_TECNICA_CONFIRMADA';
    fechasTecnicasOriginales: string[]; ordenesLocales: number[];
    antecedentesTecnicos?: WorkOrderTechnicalEvidence[];
    solicitudesG3: Array<{ idIntegracion: number; requestId: string; traceId: string; fechaCierreProcesado: string }>;
  }>;
};

export type Role = {
  idRol: number;
  nombreRol: string;
};

export type UserRow = {
  nombreUsuario?: string | null;
  rut?: string | null;
  accessVersion?: number;
  accesos?: ModuleUserAccess[];
  idEmpresa: number | null;
  idUsuario: number;
  nombreCompleto: string;
  email: string | null;
  activo: boolean | null;
  accesoPendiente?: boolean;
  empresa: string | null;
  roles: Role[];
};

export type ModuleUserAccess = { modulo: 'CRM' | 'INVENTARIO' | 'TERRENO'; perfil: string; idEmpresa: number | null };
export type UserModuleCatalog = { enabled: boolean; modules: { modulo: ModuleUserAccess['modulo']; perfiles: string[]; disponible: boolean }[] };

export type Prospect = {
  ubicacionInstalacion?: { direccion: string | null; comuna: string | null; ciudad: string | null; fuenteComuna: string | null };
  cotizaciones?: Array<{ idCotizacion: number; codigo?: string | null; idPlan: number; fechaEnvio: string; vigente?: boolean }>;
  requiereRevisionComercial?: boolean;
  /** Derived by the backend (never stored): last operational relationship in this company ended. */
  excliente?: { etiqueta: string; situacionFinanciera: string };
  revisionOrigenG2Disponible?: boolean;
  idProspecto: number;
  idCliente: number | null;
  rut: string | null;
  nombreCompleto: string | null;
  email: string | null;
  telefono: string | null;
  direccion: string | null;
  comuna?: string | null;
  region?: string | null;
  latitud?: number | null;
  longitud?: number | null;
  idZonaPago?: number | null;
  estadoPipeline: string | null;
  motivoPerdida: string | null;
  observacionPerdida?: string | null;
  fechaPerdida?: string | null;
  idUsuarioPerdida?: number | null;
  origenContacto: string | null;
  empresa?: Company | null;
  contratos?: Array<{
    idContrato: number;
    estado: string | null;
    fechaInicio?: string | null;
    fechaConfirmacion?: string | null;
    fechaFirmaManual?: string | null;
    fechaFirmaEfectiva?: string | null;
    origenFirma?: 'ELECTRONICA' | 'MANUAL' | 'SIN_FECHA';
    idPlan?: number | null;
    plan?: Plan | null;
    direccionInstalacion?: string | null;
    comunaInstalacion?: string | null;
    ciudadInstalacion?: string | null;
  }>;
};

export type ProspectSearchResult = {
  items: Prospect[];
  total: number;
  page: number;
  pageSize: number;
  /** Prospects per pipeline state for the scope and text/origin/date filters, ignoring the state filter. */
  counts: Record<string, number>;
};

export type InstallTechnician = {
  idTecnico: number;
  nombreCompleto: string;
  email: string | null;
};

export type InstallTimeSlot = {
  horaVisita: string;
  disponible: boolean;
  motivo: string;
  tecnicosDisponibles: InstallTechnician[];
};

export type InstallDayAvailability = {
  fechaProgramada: string;
  horarios: InstallTimeSlot[];
};

export type InstallAvailability = {
  fechaProgramada: string;
  horaVisita: string;
  tecnicosDisponibles: InstallTechnician[];
  alternativas: Array<{
    fechaProgramada: string;
    horaVisita: string;
    tecnicosDisponibles: InstallTechnician[];
  }>;
  horarios?: InstallTimeSlot[];
  mensaje: string;
};

export type G3HistoricalClosure = {
  fuente: 'G3_CONSULTA_TEMPORAL';
  persistido: false;
  consultadoEn: string;
  estadoConsulta: 'DISPONIBLE' | 'NO_DISPONIBLE' | 'NO_VALIDADO';
  mensaje: string;
  datos: {
    fechaCompletada: string | null;
    idTecnicoG3: number | null;
    potenciaOpticaDbm: number | null;
    resultadoLlamada: string | null;
    resueltoRemotamente: boolean | null;
    cantidadMateriales: number | null;
    cantidadEquiposInformados: number | null;
  } | null;
};

export type G3InstallationTracking = {
  idIntegracion: number;
  idEmpresa: number;
  idProspecto: number | null;
  idContrato: number;
  idPlan: number;
  idServicio: number | null;
  requestId: string;
  traceId: string;
  idOtG3: string | null;
  codigoOtG3: string | null;
  estadoIntegracion: string;
  estadoOtG3: string | null;
  estadoOriginalG3: string | null;
  estadoPresentacion: string;
  estadoRemotoG3: string | null;
  estadoOriginalRemotoG3: string | null;
  fechaSolicitud: string;
  fechaUltimaSincronizacion: string | null;
  intentos: number;
  ultimoErrorSanitizado: string | null;
  fechaCierreProcesado: string | null;
  fuente: 'G3';
  detalle: null | {
    idOtG3: string | null;
    codigoOtG3: string | null;
    tipo: string | null;
    estado: string;
    estadoOriginalG3: string | null;
    fecha: string | null;
    fechaCompletada: string | null;
    idTecnicoG3: number | null;
    potenciaOpticaDbm: number | null;
    resultadoLlamada: string | null;
    resueltoRemotamente: boolean | null;
    materiales: unknown[] | null;
    tecnico: unknown;
    direccion: unknown;
    persona: unknown;
    telefono: string | null;
    resultado: unknown;
  };
};

export type Plan = {
  idPlan: number;
  idEmpresa: number | null;
  nombreComercial: string;
  tipoPlan: string;
  tipoCliente: string;
  velocidadMbps: number | null;
  precioMensual: string;
  descripcion?: string | null;
  activo?: boolean | null;
  empresa?: Company | null;
};

export type AuditLog = {
  nombreRegistro?: string | null;
  valorAnterior?: unknown;
  valorNuevo?: unknown;
  idLog: string;
  accion: string;
  entidadAfectada: string | null;
  idEntidadAfectada: number | null;
  fechaHora: string | null;
  usuario?: {
    nombreCompleto: string;
    email: string | null;
  } | null;
};


export type Customer = {
  idCliente: number;
  idEmpresa: number | null;
  rut: string | null;
  nombreCompleto: string;
  email: string | null;
  telefono: string | null;
  /** Global customer status; null in a company view, where it is not shared. */
  estado: string | null;
  /** false when the API returns a company view (estado is null there). */
  estadoGlobalDisponible?: boolean;
  /** Real servicio_contratado.estado_operativo values of the selected company only. */
  estadosServicioEmpresa?: string[];
  origenContacto: string | null;
  datosTecnicos: Record<string, unknown> | null;
  empresa?: Company | null;
  empresas?: string[];
  direccionActual?: { direccion: string; comuna: string };
  direccionesOmitidas?: string[];
  direcciones?: Array<{
    idDireccion: number;
    direccionCompleta: string;
    comuna: string | null;
    ciudad: string | null;
    esPrincipal?: boolean | null;
  }>;
  contratos?: Array<{
    idContrato: number;
    diaVencimiento?: number;
    idEmpresa: number | null;
    idZonaPago?: number | null;
    precioMensualAplicable?: number | null;
    direccionInstalacion?: string | null;
    comunaInstalacion?: string | null;
    ciudadInstalacion?: string | null;
    prospecto?: { idEmpresa: number | null; direccion: string | null; comuna: string | null; region: string | null; latitud: number | null; longitud: number | null } | null;
    estado?: string | null;
    fechaInicio?: string | null;
    fechaFirmaManual?: string | null;
    fechaFirmaEfectiva?: string | null;
    origenFirma?: 'ELECTRONICA' | 'MANUAL' | 'SIN_FECHA';
    idUsuarioFirmaManual?: number | null;
    observacionFirmaManual?: string | null;
    proveedorContrato?: string | null;
    numeroContratoExterno?: string | null;
    folioContratoExterno?: string | null;
    urlContratoPdf?: string | null;
    fechaGeneracionContrato?: string | null;
    fechaEnvioCliente?: string | null;
    observacionContrato?: string | null;
    plan?: Plan | null;
  }>;
};

export type ExternalTaxDocument = {
  idDocumento: number;
  idEmpresa: number;
  tipoDocumento: 'BOLETA' | 'FACTURA';
  folioONumero: string;
  emisorProveedor: string;
  fechaEmision: string;
  montoNeto: string | null;
  montoExento: string | null;
  iva: string | null;
  montoTotal: string;
  urlDocumento: string | null;
  referenciaExterna: string | null;
  estado: 'REGISTRADO' | 'ANULADO';
  fuente: 'EXTERNO_MANUAL';
  idCliente: number | null;
  idContrato: number | null;
  idFactura: number | null;
  idCargoAdicional: number | null;
  fechaRegistro: string;
  fechaActualizacion: string;
  cliente?: { idCliente: number; nombreCompleto: string; rut: string | null } | null;
  contrato?: { idContrato: number; estado: string } | null;
  factura?: { idFactura: number; tipoDocumento: string | null; folioExterno: string | null } | null;
  cargoAdicional?: { idCargo: number; tipo: string; estado: string } | null;
  empresa?: { idEmpresa: number; nombre: string };
  usuarioRegistro?: { idUsuario: number; nombreCompleto: string };
};

export type ExternalTaxDocumentPage = {
  items: ExternalTaxDocument[];
  pagination: { page: number; pageSize: number; totalRows: number; totalPages: number };
};

export type CustomerService = {
  idServicio: number;
  idCliente: number;
  idEmpresa: number | null;
  idContrato: number | null;
  idDireccion: number | null;
  idZonaPago?: number | null;
  tipoServicio: string;
  estadoOperativo: string;
  observaciones: string | null;
  datosTecnicos: Record<string, unknown> | null;
  fechaCreacion: string;
  cliente?: Customer;
  empresa?: Company | null;
  contrato?: {
    idContrato: number;
    estado: string | null;
    direccionInstalacion?: string | null;
    fechaFirmaManual?: string | null;
    fechaFirmaEfectiva?: string | null;
    origenFirma?: 'ELECTRONICA' | 'MANUAL' | 'SIN_FECHA';
    idUsuarioFirmaManual?: number | null;
    observacionFirmaManual?: string | null;
    proveedorContrato?: string | null;
    numeroContratoExterno?: string | null;
    folioContratoExterno?: string | null;
    urlContratoPdf?: string | null;
    fechaGeneracionContrato?: string | null;
    fechaEnvioCliente?: string | null;
    observacionContrato?: string | null;
    plan?: Plan | null;
  } | null;
  direccion?: {
    idDireccion: number;
    direccionCompleta: string;
    comuna: string | null;
    ciudad: string | null;
  } | null;
  zonaPago?: PaymentZone | null;
  equipos?: InventoryUnit[];
  tickets?: Ticket[];
  ordenes?: WorkOrder[];
  solicitudes?: CustomerRequest[];
  auditoria?: AuditLog[];
  instalacion?: {
    fuente: 'G3' | 'LEGACY_LOCAL';
    idOt: number | string | null;
    codigoSeguimiento: string | null;
    estado: string;
    fechaCompletada: string | null;
    fechaProcesamiento: string | null;
    idTecnico: number | null;
    idTecnicoG3: number | null;
    antecedenteTecnico?: WorkOrderTechnicalEvidence;
    tecnico?: {
      idUsuario: number;
      nombreCompleto: string;
    } | null;
  } | null;
  integracionG1?: {
    fuente: 'G1';
    idIntegracion: number;
    estadoIntegracion: string;
    ultimoErrorSanitizado: string | null;
    fechaCompletado: string | null;
    updatedAt: string;
  } | null;
};

export type G1EquipmentType = {
  id_tipo_equipo: number;
  id_empresa: number;
  nombre: string;
  categoria?: string | null;
  marca?: string | null;
  modelo?: string | null;
  descripcion_tecnica?: string | null;
  unidad_medida?: string | null;
  garantia_dias?: number | null;
  requiere_serie_individual?: boolean | null;
  activo?: boolean | null;
};

export type G1Unit = {
  id_unidad?: number;
  numero_serie: string;
  id_empresa: number;
  id_tipo_equipo?: number | null;
  tipo_equipo?: G1EquipmentType | string | null;
  mac_address?: string | null;
  estado: string;
  estadoFisicoOficial?: boolean;
  id_bodega_actual?: number | null;
  fecha_adquisicion?: string | null;
  fecha_instalacion?: string | null;
  id_ot?: number | string | null;
  garantia?: { fecha_vencimiento?: string | null; vigente?: boolean | null } | null;
  /** Active association reported by G1 (cliente/servicio/contrato/OT references); null when none. */
  asignacion_actual?: Record<string, unknown> | null;
};

export type G1Stock = {
  id_tipo_equipo: number;
  id_empresa: number;
  nombre: string | null;
  categoria: string | null;
  unidad_medida: string | null;
  requiere_serie_individual: boolean | null;
  disponible: number | null;
  reservado: number | null;
  total: number | null;
};

export type G1EquipmentResponse<T> = {
  fuente: 'G1';
  consultadoEn?: string;
  estadoContrato?: string;
  data: T;
};

export type CommercialWarranty = {
  idGarantia: number;
  idEmpresa: number;
  idCliente: number;
  idServicio: number;
  idContrato: number;
  numeroSerieEquipo: string | null;
  tipo: string;
  fechaInicio: string;
  fechaTermino: string;
  cobertura: string;
  monto: string | null;
  observaciones: string | null;
  estado: string;
  responsable?: { idUsuario: number; nombreCompleto: string };
};

export type InventoryUnit = {
  idUnidad: number;
  idEmpresa: number | null;
  idTipoEquipo: number | null;
  idServicio: number | null;
  idCajaNap?: number | null;
  modalidadAsignacion?: string | null;
  valorArriendoMensual?: string | null;
  fechaInicioAsignacion?: string | null;
  numeroSerie: string;
  numeroPoste?: string | null;
  modelo: string | null;
  estado: string;
  idClienteInstalado: number | null;
  diagnosticoTecnico: string | null;
  empresa?: Company | null;
  clienteInstalado?: Customer | null;
  macAddress?: string | null;
  puertoOlt?: string | null;
  tipoEquipo?: {
    idTipoEquipo?: number;
    nombre: string;
    categoria: string | null;
  } | null;
};


export type BillingInvoice = {
  idFactura: number; idContrato: number | null; folioExterno: string | null; estado: string; estadoCalculado: string;
  monto: number | null; pagado: number; saldo: number | null; saldoFavor: number | null; saldoExigible: number | null;
  fechaLimitePago: string; fechaVencimientoEfectiva: string; diasAtraso: number; aceptaPagos: boolean;
  contrato: { idContrato: number; idEmpresa: number | null; diaVencimiento: number; estado: string;
    cliente: { idCliente: number; nombreCompleto: string; rut: string | null } | null } | null;
  pagos: Array<{ idPago: number; monto: string; fechaPago: string; pasarela: string; codigoTransaccion: string | null }>;
};
export type BillingInvoicePage = { items: BillingInvoice[]; pagination: { page: number; pageSize: number; totalRows: number; totalPages: number } };
export type BillingInvoiceDetail = BillingInvoice & {
  convenios: Array<{ idConvenio: number; montoComprometido: string; estado: string; condiciones: string; cuotas: Array<{ idCuota: number; numero: number; monto: string; fechaVencimiento: string; estado: string }> }>;
  prorrogas: Array<{ idProrroga: number; fechaOriginal: string; nuevaFecha: string; estado: string; motivo: string }>;
  cargos: Array<{ idCargo: number; tipo: string; monto: string; estado: string; observacion: string | null }>;
  cambios: Array<{ idCambio: number; tipoCambio: string; valorAnterior: string; valorNuevo: string; justificacion: string }>;
  eventos: Array<{ idEvento: number; tipo: string; fecha: string; canal: string; observacion: string | null }>;
};

export type BillingOverview = {
  fechaCorteCalculo: string;
  reglaCorteDias: number;
  modoNotificacion: string;
  metricas: {
    clientesMorosos: number;
    facturasVencidas: number;
    clientesProgramadosCorte: number;
  };
  morosos: Array<{
    idFactura: number;
    idContrato: number;
    monto: number;
    pagado: number;
    saldo: number;
    fechaLimitePago: string;
    diasAtraso: number;
    fechaVencimientoEfectiva: string;
    estadoFactura: string;
    cliente: {
      idCliente: number;
      rut: string | null;
      nombreCompleto: string;
      telefono: string | null;
      email: string | null;
      estado: string | null;
      empresa: string | null;
    };
    contrato: {
      idContrato: number;
      estado: string;
      plan: string | null;
    };
  }>;
  cortesProgramados: BillingOverview['morosos'];
  notificaciones: Array<{
    idNotificacion: string;
    idCliente: number | null;
    idPlantilla: number | null;
    canal: string | null;
    fechaEnvio: string | null;
    estadoEnvio: string | null;
  }>;
};

export type PaymentZone = {
  idZonaPago: number;
  idEmpresa: number | null;
  nombreZona: string;
  comuna: string | null;
  descripcion: string | null;
  diaVencimientoSugerido: number | null;
  activo: boolean | null;
  tipoZona?: 'COBERTURA_GENERAL' | 'MICROZONA_COMERCIAL' | null;
  idZonaPadre?: number | null;
  poligonoGeojson?: { type: 'Polygon'; coordinates: number[][][] } | null;
  centroLat?: number | null;
  centroLng?: number | null;
  prioridad?: number;
  fuenteCobertura?: string | null;
  fechaInicio?: string | null;
  fechaFin?: string | null;
  empresa?: Company | null;
};

export type ZonePriceRule = {
  idPlanZonaPrecio: number;
  idPlan: number;
  idZonaPago: number;
  precioMensual: string;
  valorInstalacion: string | null;
  activo: boolean | null;
  fechaInicio?: string | null;
  fechaFin?: string | null;
  plan?: Plan | null;
  zonaPago?: PaymentZone | null;
};

export type CustomerRequest = {
  idSolicitud: number;
  idCliente: number | null;
  idProspecto: number | null;
  idServicio: number | null;
  idEmpresa: number | null;
  tipoSolicitud: string;
  canalOrigen: string | null;
  estado: string;
  factible: boolean | null;
  motivoNoFactible: string | null;
  descripcion: string | null;
  observaciones: string | null;
  fechaCreacion: string | null;
  fechaCierre: string | null;
  cliente?: Customer | null;
  servicio?: CustomerService | null;
};

export type OperationalObservation = {
  idObservacion: number;
  tipoEntidad: string;
  idEntidad: number;
  idCliente: number | null;
  idEmpresa: number | null;
  idUsuario: number | null;
  observacion: string;
  visibilidad: string | null;
  fechaCreacion: string | null;
  usuario?: {
    idUsuario: number;
    nombreCompleto: string;
    email: string | null;
  } | null;
};

export type DigitalContract = {
  idContratoDigital: number;
  idContrato: number;
  idCliente: number | null;
  idEmpresa: number | null;
  urlDocumento: string;
  hashDocumento: string;
  estadoFirma: string;
  fechaGeneracion: string | null;
  fechaFirma: string | null;
  version: number;
};

export type AdvancedInventory = {
  consumibles: Array<{
    idStock: number;
    idTipoEquipo: number | null;
    idBodega: number | null;
    cantidadDisponible: number;
    umbralMinimo: number | null;
    tipoEquipo?: {
      idTipoEquipo: number;
      nombre: string;
      categoria: string | null;
    } | null;
    bodega?: {
      idBodega: number;
      nombre: string;
      idEmpresa: number | null;
    } | null;
  }>;
  alertasStock: AdvancedInventory['consumibles'];
  cajasNap: Array<{
    idCajaNap: number;
    idEmpresa: number | null;
    identificadorUnico: string | null;
    numeroPoste: string | null;
    zona: string | null;
    capacidadPuertos: number | null;
  }>;
  transferencias: Array<{
    idTransferencia: number;
    idEmpresaOrigen: number | null;
    idEmpresaDestino: number | null;
    fechaTransferencia: string | null;
    observaciones: string | null;
  }>;
  usoMateriales: Array<{
    idUso: number;
    idOt: number | null;
    idTipoEquipo: number | null;
    cantidad: number;
    tipoEquipo?: {
      nombre: string;
      categoria: string | null;
    } | null;
  }>;
  evidencias: Array<{
    idFoto: number;
    idOt: number | null;
    urlCloudinary: string;
    formato: string | null;
    tamanoKb: number | null;
    fechaSubida: string | null;
  }>;
  mantenciones: Array<{
    idHistorial: string;
    idUnidad: number | null;
    motivo: string | null;
    fechaHora: string | null;
    unidad?: {
      numeroSerie: string;
    } | null;
  }>;
};
export type TechnicalNote = {
  metadata: string;
  texto: string;
};

export type TvipCredentialSummary = {
  idContrato: number;
  estadoContrato: string;
  plan: {
    idPlan: number;
    nombreComercial: string;
    tipoPlan: string;
  } | null;
  incluyeTv: boolean;
  credencial: {
    idCredencial: number;
    usuarioTvip: string | null;
    fechaGeneracion: string | null;
  } | null;
  puedeGenerar: boolean;
};

export type TvipGenerationResult = {
  idCredencial: number;
  idContrato: number | null;
  usuarioTvip: string | null;
  fechaGeneracion: string | null;
  temporaryPassword: string;
  aviso: string;
};

export type MonitoringStatus = {
  estadoConexion: string;
  mensaje: string;
  latenciaMs: number | null;
  latenciaEstado: string;
  fuente: string;
  ventanaDatoRecienteHoras: number;
  ultimaMedicion: {
    idMonitoreo: string;
    idUnidad: number | null;
    idCliente: number | null;
    idCajaNap: number | null;
    potenciaActualDbm: number | null;
    timestampMedicion: string | null;
    estadoConexion: string | null;
  } | null;
  equipo: {
    idUnidad: number;
    numeroSerie: string;
    modelo: string | null;
    estado: string;
  } | null;
  cajaNap: {
    idCajaNap: number;
    identificadorUnico: string | null;
    zona: string | null;
    numeroPoste: string | null;
  } | null;
  historial: Array<{
    idHistorialOnt: string;
    idUnidad: number | null;
    evento: string | null;
    timestamp: string | null;
  }>;
};

export type TicketCategory = {
  idCategoria: number;
  nombre: string;
  slaHoras: number | null;
  // Proyección de creación comercial. Los históricos conservan nombre e ID originales.
  nombreAtencion?: string | null;
  tipo?: string | null;
  tipoDisponible?: boolean;
};

export type Ticket = {
  vocabularioEstado?: 'G8' | 'G3' | 'DESCONOCIDO';
  estadoPresentacion?: string;
  soloLecturaTecnica?: boolean;
  idTicket: number;
  idCliente: number | null;
  idServicio: number | null;
  idCajaNap?: number | null;
  idCategoria: number;
  codigoSeguimiento: string | null;
  prioridad: string;
  estado: string;
  descripcion: string | null;
  cliente?: Customer | null;
  categoria?: TicketCategory | null;
  workOrders?: WorkOrder[];
  hasOpenWorkOrder?: boolean;
  observacionesTecnicas?: TechnicalNote[];
};

export type WorkOrder = {
  antecedenteTecnico?: WorkOrderTechnicalEvidence;
  idOt: number;
  idProspecto?: number | null;
  idEmpresa: number | null;
  idCliente: number | null;
  idTecnico: number | null;
  idTicket: number | null;
  codigoSeguimiento: string | null;
  idServicio: number | null;
  idCajaNap?: number | null;
  tipoOt: string;
  prioridad: string;
  estado: string;
  fechaProgramada: string | null;
  observaciones: string | null;
  tipoConexion?: 'Fibra Optica' | 'Television' | null;
  horaVisita?: string | null;
  observacionesAgenda?: string | null;
  observacionesCierre?: string | null;
  tecnico?: {
    idUsuario: number;
    nombreCompleto: string;
    email: string | null;
  } | null;
  cliente?: {
    idCliente: number;
    rut: string | null;
    nombreCompleto: string;
  } | null;
  prospecto?: {
    idProspecto: number;
    rut: string | null;
    nombreCompleto: string | null;
    fechaCreacion: string | null;
    fechaConversion: string | null;
    tiempoConversionDias: number | null;
    estadoPipeline: string | null;
  } | null;
  ticket?: {
    idTicket: number;
    idCliente: number | null;
    idServicio: number | null;
    idCategoria: number;
    codigoSeguimiento: string | null;
    prioridad: string;
    estado: string;
    descripcion: string | null;
  } | null;
};

export const api = axios.create({
  baseURL: apiBaseURL,
});

let sessionCheck: { token: string; promise: Promise<boolean> } | null = null;
function sessionRejected(token: string) {
  if (sessionCheck?.token === token) return sessionCheck.promise;
  // A resource may forward an integration's 401. Confirm our own session first,
  // without replaying the operation that failed (it may have changed data).
  const promise = api.get('/auth/me', { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 })
    .then(() => false, (error: unknown) => axios.isAxiosError(error) && error.response?.status === 401)
    .finally(() => { if (sessionCheck?.promise === promise) sessionCheck = null; });
  sessionCheck = { token, promise };
  return promise;
}

api.interceptors.request.use((config) => {
  if (config.url === '/auth/login') return config;
  const token = localStorage.getItem('finet_token');
  const hasAuthorization = Boolean(config.headers?.Authorization ?? config.headers?.authorization);

  if (token && !hasAuthorization) {
    if (currentSessionExpired()) {
      clearSession();
      window.dispatchEvent(new Event('finet:auth-expired'));
      return Promise.reject(new axios.CanceledError('Sesión finalizada'));
    }
    config.headers.Authorization = `Bearer ${token}`;
  }

  return config;
});

api.interceptors.response.use(
  (response) => response,
  async (error: unknown) => {
    if (axios.isAxiosError(error)) {
      const authorization = error.config?.headers?.Authorization ?? error.config?.headers?.authorization;

      const token = localStorage.getItem('finet_token');
      if (error.response?.status === 401 && token && authorization === `Bearer ${token}`) {
        // /auth/me is the confirmation request; never recursively confirm itself.
        const isSessionCheck = error.config?.url === '/auth/me';
        const rejected = isSessionCheck || await sessionRejected(token);
        if (rejected && token === localStorage.getItem('finet_token')) {
          clearSession();
          window.dispatchEvent(new Event('finet:auth-expired'));
        }
      }
    }

    return Promise.reject(error);
  },
);

export function apiErrorMessage(error: unknown) {
  if (axios.isAxiosError(error)) {
    const responseMessage = error.response?.data?.message;
    return userFacingApiError(responseMessage ?? error.message, error.config?.url, error.response?.status);
  }

  return 'No se pudo completar la operación. Inténtalo nuevamente.';
}
