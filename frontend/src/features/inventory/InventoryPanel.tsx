import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { PackageSearch, RefreshCw, Search } from 'lucide-react';
import { api, type G1EquipmentResponse, type G1EquipmentType, type G1Stock, type G1Unit } from '../../api';
import { formatDateOnly, formatDateTime, formatWorkOrderValue } from '../../lib';
import { TablePagination } from '../../shared/components';
import './inventory-consultation.css';

type ConsultationMessage = { title: string; description: string };
type CatalogState = {
  companyId: number;
  phase: 'loading' | 'ready' | 'error';
  items: G1EquipmentType[];
  message: ConsultationMessage | null;
};
type UnitState = {
  companyId: number;
  loading: boolean;
  item: G1Unit | null;
  message: ConsultationMessage | null;
};
type StockState = Omit<CatalogState, 'items'> & { items: G1Stock[]; consultedAt?: string };

export function stockForType(item: G1EquipmentType, rows: G1Stock[]) {
  const row = rows.find(value => value.id_tipo_equipo === item.id_tipo_equipo && value.id_empresa === item.id_empresa);
  if (!row || (typeof item.requiere_serie_individual === 'boolean' && typeof row.requiere_serie_individual === 'boolean'
    && item.requiere_serie_individual !== row.requiere_serie_individual)) return null;
  if ((item.requiere_serie_individual ?? row.requiere_serie_individual) === true
    && [row.disponible, row.reservado, row.total].some(value => value != null && !Number.isSafeInteger(value))) return null;
  return row;
}

/** Only serialized physical units can be added together. Never sum metres,
 * litres or other consumables with equipment; missing rows are not zeros. */
export function inventoryStockSummary(items: G1EquipmentType[], rows: G1Stock[]) {
  let available = 0, reserved = 0, availableKnown = true, reservedKnown = true;
  for (const item of items) {
    const row = stockForType(item, rows);
    const reported = rows.find(value => value.id_tipo_equipo === item.id_tipo_equipo && value.id_empresa === item.id_empresa);
    if (reported && !row) { availableKnown = false; reservedKnown = false; continue; }
    const serialized = item.requiere_serie_individual ?? row?.requiere_serie_individual;
    if (serialized === false) continue;
    if (serialized !== true) { availableKnown = false; reservedKnown = false; continue; }
    if (typeof row?.disponible === 'number' && Number.isSafeInteger(row.disponible) && row.disponible >= 0) available += row.disponible;
    else availableKnown = false;
    if (typeof row?.reservado === 'number' && Number.isSafeInteger(row.reservado) && row.reservado >= 0) reserved += row.reservado;
    else reservedKnown = false;
  }
  return { available: availableKnown ? available : null, reserved: reservedKnown ? reserved : null };
}

function validStock(rows: unknown, companyId: number): rows is G1Stock[] {
  if (!Array.isArray(rows)) return false;
  const ids = new Set<number>();
  return rows.every(row => {
    if (!row || row.id_empresa !== companyId || !Number.isSafeInteger(row.id_tipo_equipo) || row.id_tipo_equipo <= 0 || ids.has(row.id_tipo_equipo)) return false;
    ids.add(row.id_tipo_equipo);
    if (![true, false, null, undefined].includes(row.requiere_serie_individual)) return false;
    if (!['disponible', 'reservado', 'total'].every(key => row[key] == null || (typeof row[key] === 'number' && Number.isFinite(row[key]) && row[key] >= 0
      && (row.requiere_serie_individual !== true || Number.isSafeInteger(row[key]))))) return false;
    return row.disponible == null || row.reservado == null || row.total == null || Math.abs(row.disponible + row.reservado - row.total) < 1e-8;
  });
}

function consultationError(error: unknown, serialSearch = false): ConsultationMessage {
  if (isAxiosError(error)) {
    const code = error.response?.data?.upstreamCode ?? error.response?.data?.code;
    if (code === 'G1_COMPANY_MISMATCH') {
      return { title: 'Consulta no disponible', description: 'No pudimos verificar los equipos de la empresa seleccionada. Intenta nuevamente o contacta al administrador.' };
    }
    if (code === 'INTEGRACION_G1_NO_CONFIGURADA' || code === 'G1_INVALID_URL' || code === 'G1_INVALID_API_KEY_FORMAT') {
      return {
        title: 'Inventario no disponible',
        description: 'La consulta de equipos no está disponible en este momento. Inténtalo más tarde o contacta al administrador.',
      };
    }
    if (error.response?.status === 404 && serialSearch) {
      return { title: 'No encontramos ese equipo', description: 'Revisa el número de serie y la empresa seleccionada.' };
    }
    if (error.response?.status === 403) {
      return { title: 'Consulta no disponible', description: 'Tu cuenta no tiene acceso al inventario de esta empresa.' };
    }
  }
  return {
    title: serialSearch ? 'No pudimos consultar el equipo' : 'No pudimos cargar el catálogo',
    description: 'Intenta nuevamente en unos momentos. Si continúa, consulta con el administrador.',
  };
}

function equipmentTypeLabel(unit: G1Unit) {
  if (!unit.tipo_equipo) return 'Tipo de equipo sin información';
  return typeof unit.tipo_equipo === 'string'
    ? unit.tipo_equipo
    : [unit.tipo_equipo.nombre, unit.tipo_equipo.marca, unit.tipo_equipo.modelo].filter(Boolean).join(' · ');
}

function categoryLabel(value: string) {
  return /^[A-Z]{2,3}$/.test(value) ? value : formatWorkOrderValue(value);
}

// Neutral wording: user-facing text never names integration groups.
const NOT_REPORTED = 'No informado';

function brandModel(unit: G1Unit) {
  if (!unit.tipo_equipo || typeof unit.tipo_equipo === 'string') return NOT_REPORTED;
  return [unit.tipo_equipo.marca, unit.tipo_equipo.modelo].filter(Boolean).join(' · ') || NOT_REPORTED;
}

function referenceValue(value: unknown) {
  return (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.trim()) ? `#${String(value).trim()}` : null;
}

// Only the documented G1 references are shown; other keys of the assignment are not rendered.
const ASSIGNMENT_FIELDS: Array<[string, string]> = [
  ['id_cliente', 'Cliente'], ['id_servicio', 'Servicio'], ['id_contrato', 'Contrato'], ['id_ot', 'Orden de trabajo'],
];

function assignmentLabel(unit: G1Unit) {
  if (unit.asignacion_actual === undefined) return NOT_REPORTED;
  if (unit.asignacion_actual === null || typeof unit.asignacion_actual !== 'object') return 'Sin asignación activa';
  const assignment = unit.asignacion_actual;
  const parts = ASSIGNMENT_FIELDS.flatMap(([key, label]) => {
    const reference = referenceValue(assignment[key]);
    return reference ? [`${label} ${reference}`] : [];
  });
  return parts.length ? parts.join(' · ') : 'Asignación sin referencias informadas';
}

function UnitRecord({ unit }: { unit: G1Unit }) {
  const date = (value?: string | null) => value ? formatDateOnly(value) : NOT_REPORTED;
  return <article className="inventory-unit-result" aria-labelledby="inventory-unit-title" aria-live="polite">
    <header className="inventory-unit-heading">
      <div><span>Unidad física</span><h2 id="inventory-unit-title">{unit.numero_serie}</h2><p>{equipmentTypeLabel(unit)}</p></div>
      <span className="inventory-unit-status">{unit.estadoFisicoOficial === false ? 'Estado por confirmar' : formatWorkOrderValue(unit.estado)}</span>
    </header>
    <dl className="inventory-unit-fields">
      <div><dt>Marca / modelo</dt><dd>{brandModel(unit)}</dd></div>
      <div><dt>MAC</dt><dd>{unit.mac_address || NOT_REPORTED}</dd></div>
      <div><dt>Identificador de unidad</dt><dd>{unit.id_unidad != null ? `Unidad #${unit.id_unidad}` : NOT_REPORTED}</dd></div>
      {/* G1 only reports the warehouse ID; no warehouse name is inferred. */}
      <div><dt>Bodega actual</dt><dd>{unit.id_bodega_actual != null ? `Bodega ID ${unit.id_bodega_actual}` : NOT_REPORTED}</dd></div>
      <div><dt>Adquisición</dt><dd>{date(unit.fecha_adquisicion)}</dd></div>
      <div><dt>Instalación</dt><dd>{date(unit.fecha_instalacion)}</dd></div>
      <div><dt>Garantía</dt><dd>{unit.garantia?.vigente === true ? 'Vigente' : unit.garantia?.vigente === false ? 'Vencida' : NOT_REPORTED}</dd></div>
      <div><dt>Vencimiento de garantía</dt><dd>{date(unit.garantia?.fecha_vencimiento)}</dd></div>
      <div><dt>Asignación actual</dt><dd>{assignmentLabel(unit)}</dd></div>
    </dl>
  </article>;
}

export function InventoryPanel({ companyId, companyName }: { companyId: number; companyName: string }) {
  const [catalog, setCatalog] = useState<CatalogState>({ companyId, phase: 'loading', items: [], message: null });
  const [stock, setStock] = useState<StockState>({ companyId, phase: 'loading', items: [], message: null });
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState(1);
  const [serial, setSerial] = useState('');
  const [unit, setUnit] = useState<UnitState>({ companyId, loading: false, item: null, message: null });
  const unitRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setCatalog({ companyId, phase: 'loading', items: [], message: null });
    api.get<G1EquipmentResponse<G1EquipmentType[]>>('/integrations/g1/equipment-types', {
      params: { idEmpresa: companyId, activo: true },
      signal: controller.signal,
    }).then(({ data }) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data.data) || !data.data.every(item => item && item.id_empresa === companyId
        && Number.isSafeInteger(item.id_tipo_equipo) && item.id_tipo_equipo > 0 && typeof item.nombre === 'string' && item.nombre.trim())
        || new Set(data.data.map(item => item.id_tipo_equipo)).size !== data.data.length) throw new Error('INVALID_CATALOG');
      setCatalog({ companyId, phase: 'ready', items: data.data, message: null });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setCatalog({ companyId, phase: 'error', items: [], message: consultationError(error) });
    });
    return () => controller.abort();
  }, [companyId, reload]);

  useEffect(() => {
    const controller = new AbortController();
    setStock({ companyId, phase: 'loading', items: [], message: null });
    api.get<G1EquipmentResponse<G1Stock[]>>('/integrations/g1/stock', { params: { idEmpresa: companyId }, signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (!validStock(data.data, companyId)) throw new Error('INVALID_STOCK');
        setStock({ companyId, phase: 'ready', items: data.data, message: null, consultedAt: data.consultadoEn });
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message = consultationError(error);
        setStock({ companyId, phase: 'error', items: [], message: { ...message,
          title: message.title === 'No pudimos cargar el catálogo' ? 'No pudimos consultar las existencias' : message.title } });
      });
    return () => controller.abort();
  }, [companyId, reload]);

  useEffect(() => {
    setQuery('');
    setCategory('');
    setPage(1);
    setSerial('');
    setUnit({ companyId, loading: false, item: null, message: null });
    return () => unitRequest.current?.abort();
  }, [companyId]);

  const catalogCurrent = catalog.companyId === companyId;
  const loading = !catalogCurrent || catalog.phase === 'loading';
  const ready = catalogCurrent && catalog.phase === 'ready';
  const items = useMemo(() => catalogCurrent ? catalog.items : [], [catalogCurrent, catalog.items]);
  const categories = useMemo(() => [...new Set(items.map(item => item.categoria).filter((value): value is string => Boolean(value)))].sort(), [items]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('es');
    return items.filter(item => (!category || item.categoria === category)
      && [item.nombre, item.categoria, item.marca, item.modelo].filter(Boolean).join(' ').toLocaleLowerCase('es').includes(needle));
  }, [items, query, category]);
  const pageSize = 20;
  const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
  const rows = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const currentUnit = unit.companyId === companyId ? unit : null;
  const stockCurrent = stock.companyId === companyId;
  const stockReady = stockCurrent && stock.phase === 'ready';
  const stockLoading = !stockCurrent || stock.phase === 'loading';
  const stockRows = stockReady ? stock.items : [];
  const summary = inventoryStockSummary(filtered, stockRows);
  const stockNumber = (value: number | null | undefined, unitLabel?: string | null) => typeof value === 'number'
    ? `${value.toLocaleString('es-CL', { maximumFractionDigits: 2 })}${unitLabel ? ` ${unitLabel}` : ''}` : NOT_REPORTED;
  const summaryLabel = (value: number | null) => loading || stockLoading ? 'Consultando…'
    : !ready || !stockReady ? 'Consulta no disponible' : stockNumber(value);

  async function searchUnit(event: FormEvent) {
    event.preventDefault();
    const value = serial.trim();
    if (!value) {
      setUnit({ companyId, loading: false, item: null, message: { title: 'Ingresa un número de serie', description: 'Lo encontrarás en la etiqueta del equipo.' } });
      return;
    }
    unitRequest.current?.abort();
    const controller = new AbortController();
    unitRequest.current = controller;
    setUnit({ companyId, loading: true, item: null, message: null });
    try {
      const { data } = await api.get<G1EquipmentResponse<G1Unit>>('/integrations/g1/units/' + encodeURIComponent(value), {
        params: { idEmpresa: companyId },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!data.data?.numero_serie) throw new Error('INVALID_UNIT');
      setUnit({ companyId, loading: false, item: data.data, message: null });
    } catch (error) {
      if (!controller.signal.aborted) setUnit({ companyId, loading: false, item: null, message: consultationError(error, true) });
    }
  }

  return (
    <section className="inventory-consultation" aria-label="Consulta de inventario">
      <header className="inventory-consultation-heading">
        <h1>Inventario</h1>
        <button type="button" className="inventory-refresh" onClick={() => setReload(value => value + 1)} disabled={loading || stockLoading}><RefreshCw size={16} aria-hidden="true" />Actualizar inventario</button>
      </header>

      <div className="inventory-catalog-toolbar">
        <label className="inventory-search"><Search size={17} aria-hidden="true" /><input aria-label="Buscar en el catálogo de tipos de equipo" placeholder="Buscar por nombre, categoría, marca o modelo" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} disabled={!ready} /></label>
        <select aria-label="Filtrar por categoría" value={category} disabled={!ready} onChange={event => { setCategory(event.target.value); setPage(1); }}>
          <option value="">Todas las categorías</option>{categories.map(value => <option key={value} value={value}>{categoryLabel(value)}</option>)}
        </select>
      </div>

      <div className="inventory-stock-summary" aria-label="Resumen de existencias">
        <div><span>Tipos de equipo</span><strong>{loading ? 'Consultando…' : ready ? filtered.length : 'Consulta no disponible'}</strong></div>
        <div><span>Unidades disponibles</span><strong>{summaryLabel(summary.available)}</strong><small>Equipos con serie en bodega</small></div>
        <div><span>Unidades asignadas a técnicos</span><strong>{summaryLabel(summary.reserved)}</strong><small>Equipos con serie fuera de disponibilidad</small></div>
      </div>
      {stockCurrent && stock.phase === 'error' && stock.message && <div className="inventory-stock-notice" role="status"><strong>{stock.message.title}</strong><p>{stock.message.description}</p><button type="button" className="inventory-text-button" onClick={() => setReload(value => value + 1)}>Volver a consultar existencias</button></div>}
      {stockReady && ready && <p className="inventory-stock-help">Disponibilidad informada por Inventario para {companyName}{query || category ? ', según los filtros aplicados' : ''}. Los consumibles se muestran por su unidad de medida.{stock.consultedAt && !Number.isNaN(Date.parse(stock.consultedAt)) ? ` Consultado: ${formatDateTime(stock.consultedAt)}` : ''}</p>}

      <div className="inventory-consultation-grid">
        <section className="inventory-catalog" aria-label="Tipos de equipo" aria-busy={loading}>
          <div className="inventory-catalog-table-shell">
            <table className="inventory-catalog-table">
              <caption className="inventory-sr-only">Tipos de equipo de {companyName}</caption>
              <thead><tr><th>Tipo de equipo</th><th>Categoría</th><th>Marca / modelo</th><th>Identificación</th><th>Garantía estándar</th><th>Disponibles</th><th>Asignados / reservados</th></tr></thead>
              <tbody>{ready && rows.map(item => {
                const quantities = stockForType(item, stockRows);
                const serialized = item.requiere_serie_individual ?? quantities?.requiere_serie_individual;
                const amount = (value: number | null | undefined) => stockLoading ? 'Consultando…' : !stockReady ? 'Consulta fallida'
                  : stockNumber(value, serialized === true ? 'unid.' : quantities?.unidad_medida ?? item.unidad_medida);
                return <tr key={item.id_tipo_equipo}>
                <td data-label="Tipo de equipo"><strong>{item.nombre}</strong>{item.unidad_medida && <small>{item.unidad_medida}</small>}</td>
                <td data-label="Categoría">{item.categoria ? categoryLabel(item.categoria) : NOT_REPORTED}</td>
                <td data-label="Marca / modelo">{[item.marca, item.modelo].filter(Boolean).join(' · ') || NOT_REPORTED}</td>
                <td data-label="Identificación">{item.requiere_serie_individual === true ? 'Por serie' : item.requiere_serie_individual === false ? 'Por cantidad' : NOT_REPORTED}</td>
                <td data-label="Garantía estándar">{item.garantia_dias != null ? item.garantia_dias > 0 ? `${item.garantia_dias} días` : 'Sin garantía' : NOT_REPORTED}</td>
                <td data-label="Disponibles" className="inventory-stock-amount">{amount(quantities?.disponible)}</td>
                <td data-label="Asignados / reservados">{amount(quantities?.reservado)}</td>
              </tr>;
              })}</tbody>
            </table>
            {loading && <div className="inventory-state" role="status"><RefreshCw size={26} className="inventory-spinning" aria-hidden="true" /><strong>Cargando catálogo</strong><p>Consultando los equipos de la empresa.</p></div>}
            {catalogCurrent && catalog.phase === 'error' && catalog.message && <div className="inventory-state" role="status"><PackageSearch size={32} aria-hidden="true" /><strong>{catalog.message.title}</strong><p>{catalog.message.description}</p><button type="button" className="inventory-text-button" onClick={() => setReload(value => value + 1)}>Volver a consultar</button></div>}
            {ready && !filtered.length && <div className="empty-state" role="status"><p>{items.length ? 'No hay equipos que coincidan con la búsqueda.' : 'Todavía no hay equipos en el catálogo.'}</p>{(query || category) && <button type="button" className="inventory-text-button" onClick={() => { setQuery(''); setCategory(''); setPage(1); }}>Limpiar búsqueda</button>}</div>}
          </div>
          {ready && filtered.length > 0 && <div className="inventory-catalog-footer"><span>{filtered.length} {filtered.length === 1 ? 'tipo de equipo' : 'tipos de equipo'}{filtered.length !== items.length ? ` de ${items.length}` : ''}</span><TablePagination currentPage={currentPage} totalItems={filtered.length} pageSize={pageSize} onPageChange={setPage} /></div>}
        </section>

        <aside className="inventory-serial-panel" aria-labelledby="inventory-serial-title">
          <header className="inventory-serial-heading"><PackageSearch size={22} aria-hidden="true" /><h2 id="inventory-serial-title">Consultar unidad física</h2></header>
          <p>Busca una unidad concreta por su número de serie exacto para ver su estado, garantía y asignación informados por Inventario y Bodega.</p>
          <form onSubmit={searchUnit}>
            <label htmlFor="inventory-serial">Número de serie</label>
            <input id="inventory-serial" placeholder="Ej. ONT-000123" value={serial} onChange={event => setSerial(event.target.value)} maxLength={80} required autoComplete="off" aria-describedby="inventory-serial-help" />
            <small id="inventory-serial-help">Usa la serie que aparece en la etiqueta.</small>
            <button type="submit" disabled={currentUnit?.loading}><Search size={16} aria-hidden="true" />{currentUnit?.loading ? 'Consultando…' : 'Consultar unidad'}</button>
          </form>
          {currentUnit?.message && <div className="inventory-serial-notice" role="status"><strong>{currentUnit.message.title}</strong><p>{currentUnit.message.description}</p></div>}
          {currentUnit?.item && <UnitRecord unit={currentUnit.item} />}
        </aside>
      </div>

    </section>
  );
}
