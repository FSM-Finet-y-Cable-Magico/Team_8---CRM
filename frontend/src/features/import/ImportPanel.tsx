import { type FormEvent, useEffect, useRef, useState } from 'react';
import { FileUp, X } from 'lucide-react';
import { api, apiErrorMessage } from '../../api';

type FinanceSummary = { documents: number; payments: number; agreements: number };
type ImportResult = {
  finance?: FinanceSummary;
  status: string;
  importedRows: number;
  rejectedRows: number;
  errors?: Array<{ rowNumber: number; reason: string }>;
  skippedRows?: number;
  createdCustomers?: number;
  reusedCustomers?: number;
  importedServices?: number;
  addedHistory?: number;
  warnings?: Array<{ rowNumber: number; reason: string }>;
};
type ImportPreview = {
  finance?: FinanceSummary;
  reviewId?: string;
  formatVersion: string; totalRows: number; readyRows: number; rejectedRows: number; skippedRows: number; warningRows: number; policy: string;
  rows: Array<{ rowNumber: number; action: string; issues: string[]; warnings: string[] }>;
};

function rows(count: number) {
  return count === 1 ? '1 fila' : `${count} filas`;
}

function previewMessage(preview: ImportPreview) {
  const { totalRows, readyRows, rejectedRows, skippedRows, formatVersion } = preview;
  if (!totalRows) return 'El archivo no contiene registros.';
  if (skippedRows === totalRows) return 'Este archivo ya se importó.';
  if (!readyRows && formatVersion === 'CLIENTES_CSV_XLSX_V1') return 'Corrige el archivo. Más del 30 % de las filas tienen errores.';
  if (!readyRows) return 'No se puede importar el archivo.';
  if (readyRows === totalRows) return `${rows(readyRows)} ${readyRows === 1 ? 'lista' : 'listas'} para importar.`;
  return [`${readyRows} de ${rows(totalRows)} para importar`, rejectedRows && `${rejectedRows} con errores`,
    skippedRows && `${skippedRows} ya importadas`].filter(Boolean).join(', ') + '.';
}

function ImportFeedback({ preview, result }: { preview: ImportPreview | null; result: ImportResult | null }) {
  const groups = new Map<string, number[]>();
  function add(reason: string, row: number) {
    const numbers = groups.get(reason) ?? [];
    numbers.push(row);
    groups.set(reason, numbers);
  }
  if (result) {
    result.errors?.forEach(row => add(row.reason, row.rowNumber));
    result.warnings?.forEach(row => add(row.reason, row.rowNumber));
  } else {
    preview?.rows.forEach(row => {
      row.issues.forEach(reason => add(reason, row.rowNumber));
      row.warnings.forEach(reason => add(reason, row.rowNumber));
    });
  }
  const reasons = [...groups].sort((a, b) => b[1].length - a[1].length);
  const reasonLine = ([reason, numbers]: [string, number[]]) => (
    <li key={reason}>{reason} <small>({numbers.length === 1 ? `fila ${numbers[0]}` : rows(numbers.length)})</small></li>
  );
  const finance = result ? result.finance : preview?.finance;
  const failed = result ? result.status === 'fallida' : preview && !preview.readyRows && preview.rejectedRows > 0;
  return <section className={failed ? 'import-feedback has-errors' : 'import-feedback'} role="status">
    {result ? <p>
      {failed ? 'Importación no realizada.' : `Importación completada. ${rows(result.importedRows)} ${result.importedRows === 1 ? 'incorporada' : 'incorporadas'}.`}
      {!!result.rejectedRows && ` ${rows(result.rejectedRows)} con errores.`}
      {!!result.skippedRows && ` ${rows(result.skippedRows)} ya importadas.`}
      {!!result.addedHistory && ` ${result.addedHistory} antecedentes agregados.`}
    </p> : preview && <p>{previewMessage(preview)}</p>}
    {!!finance?.documents && <p>Documentos {finance.documents} · Pagos {finance.payments} · Convenios {finance.agreements}</p>}
    {reasons.length > 0 && <ul>{reasons.slice(0, 2).map(reasonLine)}</ul>}
    {reasons.length > 2 && <details><summary>Ver más motivos ({reasons.length - 2})</summary>
      <ul>{reasons.slice(2).map(reasonLine)}</ul></details>}
  </section>;
}

export function ImportPanel({ writeCompanyId, onImported }: { writeCompanyId: number; onImported: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'review' | 'import' | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    setFile(null); setPreview(null); setResult(null); setError(''); setBusy(null);
    if (input.current) input.current.value = '';
    return () => { request.current?.abort(); request.current = null; };
  }, [writeCompanyId]);

  async function selectFile(next: File | null) {
    if (busy === 'import') return;
    request.current?.abort();
    request.current = null;
    setBusy(null);
    setFile(next);
    setPreview(null);
    setResult(null);
    setError('');
    if (!next) {
      if (input.current) {
        input.current.value = '';
        input.current.focus();
      }
      return;
    }
    if (/\.xls$/i.test(next.name)) { setError('Guarda el archivo Excel antiguo como XLSX o CSV antes de cargarlo.'); return; }
    if (!/\.(csv|xlsx)$/i.test(next.name)) { setError('Selecciona un archivo CSV o XLSX.'); return; }
    if (!next.size || next.size > 5 * 1024 * 1024) { setError(next.size ? 'El archivo supera el límite de 5 MB.' : 'El archivo está vacío.'); return; }

    const controller = new AbortController();
    request.current = controller;
    setBusy('review');
    const body = new FormData();
    body.append('file', next);
    try {
      const { data } = await api.post<ImportPreview>('/imports/control-book/preview', body, {
        params: { idEmpresa: writeCompanyId, review: 'clients' }, signal: controller.signal, timeout: 120000,
      });
      if (!controller.signal.aborted) setPreview(data);
    } catch (err) {
      if (!controller.signal.aborted) setError(apiErrorMessage(err));
    } finally {
      if (!controller.signal.aborted) { request.current = null; setBusy(null); }
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (request.current || !file || !preview?.readyRows) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy('import');
    setError('');
    const body = new FormData();
    body.append('file', file);
    const params = { idEmpresa: writeCompanyId, ...(preview.reviewId ? { reviewId: preview.reviewId } : {}) };
    try {
      const { data } = await api.post<ImportResult>('/imports/clients', body, {
        params, signal: controller.signal, timeout: 600000,
      });
      if (controller.signal.aborted) return;
      setPreview(null);
      setResult(data);
      if (data.importedRows || data.skippedRows) {
        setFile(null);
        if (input.current) input.current.value = '';
      }
      if (data.importedRows > 0) onImported();
    } catch (err) {
      if (!controller.signal.aborted) {
        setPreview(null);
        setError(apiErrorMessage(err));
      }
    } finally {
      if (!controller.signal.aborted) { request.current = null; setBusy(null); }
    }
  }

  return <section className="import-workspace import-clients-only">
    <form className="import-panel" aria-label="Importar clientes e históricos" onSubmit={submit} aria-busy={!!busy}>
      <div className="import-panel-heading">
        <span className="import-panel-icon" aria-hidden="true"><FileUp size={28} strokeWidth={1.8} /></span>
        <h2>Cargar datos</h2>
      </div>
      <div className="import-file">
        <label className="import-picker">
          <input ref={input} aria-label="Seleccionar archivo para importar" accept=".csv,.xlsx" type="file"
            disabled={busy === 'import'} onChange={event => void selectFile(event.target.files?.[0] ?? null)} />
          <span>Seleccionar archivo</span>
          <span className="import-filename">{file?.name ?? 'Ningún archivo seleccionado'}</span>
        </label>
        {file && <button type="button" className="import-clear" aria-label="Quitar archivo"
          title="Quitar archivo" disabled={busy === 'import'} onClick={() => void selectFile(null)}><X size={18} aria-hidden="true" /></button>}
      </div>
      <button type="submit" disabled={!!busy || !file || !preview?.readyRows}>Cargar</button>
      {busy && <p className="import-feedback" role="status">{busy === 'review' ? 'Revisando archivo…' : 'Importando…'}</p>}
      {error && <p className="alert" role="alert">{error}</p>}
      {!busy && !error && (preview || result) && <ImportFeedback preview={preview} result={result} />}
      {!busy && file && !preview && (error || result) &&
        <button type="button" className="secondary" onClick={() => void selectFile(file)}>Volver a revisar</button>}
    </form>
  </section>;
}
