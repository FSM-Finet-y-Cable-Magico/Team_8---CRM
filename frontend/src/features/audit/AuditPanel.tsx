import { useEffect, useState } from 'react';
import { api, apiErrorMessage, type AuditLog } from '../../api';
import { formatDateTime } from '../../lib/dates';
import { TablePagination } from '../../shared/components/TablePagination';

const actionLabels = new Map([
  ['LOGIN_EXITOSO', 'Inicio de sesión correcto'],
  ['LOGIN_FALLIDO', 'Intento de inicio de sesión fallido'],
  ['ACEPTAR_POLITICA_PRIVACIDAD', 'Aceptar política de privacidad'],
  ['ACTUALIZAR_FICHA_CLIENTE', 'Actualizar ficha del cliente'],
  ['ACTUALIZAR_ESTADO_TICKET', 'Actualizar estado del ticket'],
  ['ACTUALIZAR_UBICACION_PROSPECTO', 'Actualizar ubicación del prospecto'],
  ['CONSULTAR_COBERTURA_COMERCIAL', 'Consultar cobertura comercial'],
  ['DAR_BAJA_SERVICIO', 'Dar de baja el servicio'],
  ['GENERAR_COTIZACION', 'Generar cotización'],
  ['GENERAR_ORDEN_INSTALACION', 'Generar orden de instalación'],
  ['IMPORT_PREVIEW_LIBRO_CONTROL', 'Previsualizar importación del libro de control'],
  ['REGISTRAR_PAGO_CUOTA', 'Registrar pago de cuota'],
  ['SUSPENDER_SERVICIO_NO_PAGO', 'Suspender servicio por falta de pago'],
  ['TERMINO_VOLUNTARIO_SERVICIO', 'Registrar término voluntario del servicio'],
]);

const entityLabels = new Map([
  ['coverage', 'Cobertura comercial'],
  ['cotizacion', 'Cotización'],
  ['cuota_convenio_pago', 'Cuota del convenio de pago'],
  ['libro_control_comercial', 'Libro de control comercial'],
  ['orden_trabajo', 'Orden de trabajo'],
  ['solicitud_cliente', 'Solicitud del cliente'],
  ['solicitud_retiro_servicio', 'Solicitud de retiro del servicio'],
  ['zona_pago', 'Zona de pago'],
]);

function formatLabel(value: string, labels: Map<string, string>) {
  const knownLabel = labels.get(value);
  if (knownLabel) return knownLabel;

  const label = value.replace(/_/g, ' ');
  const text = label === label.toLocaleUpperCase('es-CL') ? label.toLocaleLowerCase('es-CL') : label;
  return text.charAt(0).toLocaleUpperCase('es-CL') + text.slice(1);
}

const changeFields = [
  ['estado', 'Estado'],
  ['estadoContrato', 'Estado del contrato'],
  ['estadoOperativo', 'Estado del servicio'],
  ['estadoPipeline', 'Etapa del prospecto'],
  ['estadoFirma', 'Estado de la firma'],
  ['estadoDespachoTecnico', 'Estado del despacho'],
  ['prioridad', 'Prioridad'],
  ['categoria', 'Categoría'],
  ['idCategoria', 'Número de categoría'],
  ['clasificacionComercial', 'Clasificación comercial'],
  ['motivoPerdida', 'Motivo de pérdida'],
  ['factible', 'Factibilidad'],
  ['comuna', 'Comuna'],
  ['idZonaPago', 'Número de zona de pago'],
  ['zoneIds', 'Zonas asignadas'],
  ['nombreComercial', 'Nombre comercial'],
  ['tipoPlan', 'Tipo de plan'],
  ['tipoCliente', 'Tipo de cliente'],
  ['velocidadMbps', 'Velocidad (Mbps)'],
  ['precioMensual', 'Precio mensual'],
  ['activo', 'Activo'],
  ['roles', 'Roles'],
  ['role', 'Rol'],
  ['cantidadDisponible', 'Cantidad disponible'],
  ['cantidadCuotas', 'Cantidad de cuotas'],
  ['monto', 'Monto'],
  ['montoComprometido', 'Monto comprometido'],
  ['tipoCambio', 'Condición de pago'],
  ['valor', 'Valor de la condición'],
  ['fechaOriginal', 'Fecha original'],
  ['nuevaFecha', 'Nueva fecha'],
  ['resultado', 'Resultado'],
] as const;

function asSnapshot(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function formatChangeValue(value: unknown): string | undefined {
  if (value === null) return 'Sin valor';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const text = value.trim();
    return /^[A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(text) ? formatLabel(text, actionLabels) : text || 'Sin valor';
  }
  if (Array.isArray(value) && value.every(item => typeof item === 'number' || typeof item === 'string')) {
    return value.map(formatChangeValue).join(', ') || 'Sin valor';
  }
  return undefined;
}

function AuditChanges({ previous, current }: { previous: unknown; current: unknown }) {
  const before = asSnapshot(previous);
  const after = asSnapshot(current);
  const fields = changeFields.map(([key]) => ({
    key,
    previous: formatChangeValue(before[key]),
    current: formatChangeValue(after[key]),
  })).filter(field => field.previous !== field.current && (field.previous !== undefined || field.current !== undefined));

  return <>{(['previous', 'current'] as const).map(side => (
    <td key={side}>
      {fields.some(field => field[side] !== undefined)
        ? fields.map(field => field[side] === undefined ? null : (
          <div key={field.key}>{field[side]}</div>
        ))
        : '—'}
    </td>
  ))}</>;
}

export function AuditPanel() {
  const [audit, setAudit] = useState<AuditLog[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const validPeriod = !dateFrom || !dateTo || dateFrom <= dateTo;

  useEffect(() => {
    if (!validPeriod) return;
    const controller = new AbortController();
    setAudit([]);
    setTotal(0);
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api.get<{ rows: AuditLog[]; total: number }>('/audit', { params: { limit: 20, offset, search, dateFrom, dateTo }, signal: controller.signal })
        .then(({ data }) => { if (!controller.signal.aborted) { setAudit(data.rows); setTotal(data.total); setError(''); } })
        .catch(err => { if (!controller.signal.aborted) setError(apiErrorMessage(err)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, dateFrom, dateTo, offset, validPeriod]);

  return (
    <section className="audit-panel">
      <h2>Auditoría</h2>
      <div className="audit-filters">
        <label>Buscar<input type="search" value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} placeholder="Acción, registro o usuario" /></label>
        <label>Desde<input type="date" value={dateFrom} max={dateTo || undefined} onChange={event => { setDateFrom(event.target.value); setOffset(0); }} /></label>
        <label>Hasta<input type="date" value={dateTo} min={dateFrom || undefined} onChange={event => { setDateTo(event.target.value); setOffset(0); }} /></label>
      </div>
      {!validPeriod && <p role="alert">La fecha inicial debe ser anterior a la fecha final.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Fecha y hora</th>
              <th>Acción</th>
              <th>Registro afectado</th>
              <th>Usuario</th>
              <th>Valor anterior</th>
              <th>Valor nuevo</th>
            </tr>
          </thead>
          <tbody>
            {audit.map((row) => (
              <tr key={row.idLog}>
                <td>{formatDateTime(row.fechaHora)}</td>
                <td>{formatLabel(row.accion, actionLabels)}</td>
                <td>{row.nombreRegistro || (row.entidadAfectada
                  ? `${formatLabel(row.entidadAfectada, entityLabels)}${row.idEntidadAfectada != null ? ` ${row.idEntidadAfectada}` : ''}`
                  : 'Sin dato')}</td>
                <td>{row.usuario?.nombreCompleto?.trim() || row.usuario?.email || 'Sin usuario asociado'}</td>
                <AuditChanges previous={row.valorAnterior} current={row.valorNuevo} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!loading && !error && !audit.length && <p className="empty-state">No hay registros de auditoría.</p>}
      {!loading && <TablePagination currentPage={Math.floor(offset / 20) + 1} totalItems={total} pageSize={20} maxVisiblePages={5} onPageChange={page => setOffset((page - 1) * 20)} />}
    </section>
  );
}
