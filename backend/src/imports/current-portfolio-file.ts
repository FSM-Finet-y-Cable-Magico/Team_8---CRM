import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type ExcelJS from 'exceljs';
import { parseDateOnly, todayDateOnly } from '../common/date-rules';
import { validateRut } from '../rut/rut.util';
import { historicalText, readImportMatrix } from './historical-book-file';
import { chileRegions } from './portfolio-territories';
import { CONTACT_ORIGINS } from '../common/contact-origin';
import { FINANCE_HEADERS, attachFinance, type PortfolioDocument } from './portfolio-finance-file';

export const HEADERS = [
  'Empresa', 'RUT', 'Titular', 'Dirección de instalación', 'Región', 'Comuna',
  'Plan', 'Precio mensual CLP', 'Fecha de inicio', 'Día de vencimiento', 'Estado del servicio',
  'Teléfono', 'Correo', 'Contrato de origen', 'Motivo de suspensión', 'Observaciones', 'Origen de contacto',
];
export const HISTORY_HEADERS = ['RUT', 'Dirección de instalación', 'Región', 'Comuna', 'Plan', 'Fecha', 'Tipo', 'Referencia', 'Monto CLP', 'Detalle'];
const TYPES = ['Documento', 'Pago', 'Abono', 'Saldo', 'Convenio', 'Contacto', 'Equipo ONU', 'Reparación', 'Otro'];
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const portfolioKey = (rut: string, address: string, region: string, commune: string, plan: string) => hash([rut, ...[address, region, commune, plan].map(historicalText)]);
const territory = (region: string, commune: string) => {
  const match = chileRegions.find(r => historicalText(r.nombre) === historicalText(region));
  return match && { region: match.nombre, commune: match.comunas.find(c => historicalText(c) === historicalText(commune)) };
};
const dateOnly = (value: string) => value.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$2-$1');
const validDate = (value: string, today: string) => Boolean(parseDateOnly(value)) && value <= today;

function readRows(sheet: ExcelJS.Worksheet, headers: string[]) {
  if (sheet.rowCount > 10001) throw new BadRequestException(`${sheet.name} admite hasta 10.000 filas de datos`);
  const rows: { rowNumber: number; values: string[]; errors: string[] }[] = [];
  const header = sheet.getRow(1);
  const hasExtraHeader = header.cellCount > headers.length &&
    Array.from({ length: header.cellCount - headers.length }, (_, i) => header.getCell(headers.length + i + 1).text).some(Boolean);
  if (headers.some((name, i) => header.getCell(i + 1).value !== name) || hasExtraHeader) {
    throw new BadRequestException(`Conserva las cabeceras de ${sheet.name} en el orden de la plantilla`);
  }
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const errors: string[] = [];
    const values = headers.map((name, index) => {
      const value = row.getCell(index + 1).value;
      if (value == null) return '';
      if (value instanceof Date) return value.toISOString().slice(0, 10);
      if (typeof value === 'object' && 'richText' in value) return value.richText.map(x => x.text).join('').trim();
      if (typeof value === 'object' && 'hyperlink' in value) return value.text.trim();
      if (typeof value !== 'string' && typeof value !== 'number' || String(value).trim().startsWith('=')) {
        errors.push(`${name} requiere un valor sin fórmulas ni errores`);
        return '';
      }
      return String(value).trim();
    });
    row.eachCell((cell, column) => { if (column > headers.length && cell.text.trim()) errors.push('Hay datos fuera de la plantilla'); });
    if (values.some(Boolean) || errors.length) rows.push({ rowNumber, values, errors });
  });
  return rows;
}

function parseService({ rowNumber, values, errors }: ReturnType<typeof readRows>[number], today: string) {
  const [company, rawRut, name, address, rawRegion, rawCommune, plan, amount, rawStart, day, status,
    phone, email, contract, reason, notes, rawOrigin] = values;
  const origin = CONTACT_ORIGINS.find(o => historicalText(o) === historicalText(rawOrigin || 'Ninguno'));
  if (!origin) errors.push('Elige un origen de contacto de la lista o Ninguno');
  const documents: PortfolioDocument[] = [];
  const start = dateOnly(rawStart);
  const rut = validateRut(rawRut);
  const location = territory(rawRegion, rawCommune);
  const region = location?.region ?? rawRegion;
  const commune = location?.commune ?? rawCommune;
  const key = portfolioKey(rut.normalized ?? '', address, region, commune, plan);
  if (!location?.commune) errors.push('La comuna debe pertenecer a la región indicada');
  const warnings: string[] = [];
  for (let i = 0; i < 11; i++) if (!values[i]) errors.push(`Falta ${HEADERS[i]}`);
  if (!rut.valid) errors.push('Verifica el RUT y su dígito verificador');
  if (name.length > 120 || address.length > 200 || commune.length > 80 ||
    plan.length > 100 || contract.length > 80) errors.push('Titular, domicilio, plan o contrato demasiado largo');
  if (!/^[1-9]\d{0,7}$/.test(amount)) errors.push('El precio debe ser un entero positivo en pesos');
  if (!validDate(start, today)) errors.push('Usa la fecha real de inicio, sin fechas futuras');
  if (!/^(0?[1-9]|[12]\d|3[01])$/.test(day)) errors.push('El vencimiento debe estar entre 1 y 31');
  if (!['Activo', 'Suspendido'].includes(status)) errors.push('Indica Activo o Suspendido');
  if (status === 'Activo' && reason) errors.push('Revisa el motivo de suspensión de un servicio activo');
  if (phone && (!/^\+?[\d ()-]+$/.test(phone) || !/^(56)?\d{9}$/.test(phone.replace(/\D/g, '')) || phone.length > 20)) errors.push('Teléfono inválido');
  if (email && (email.length > 120 || !/^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/.test(email))) errors.push('Correo inválido');
  if (!phone && !email) warnings.push('Sin teléfono ni correo de contacto');
  if (status === 'Suspendido' && !reason) warnings.push('Falta confirmar el motivo de suspensión');
  const history: string[] = [];
  return { rowNumber, key, rut: rut.valid ? rut.normalized! : '', name, company, address, region, commune, plan,
    price: Number(amount), start, day: Number(day), status, phone, email, contract, reason, notes, errors, warnings, history, documents, origin: origin ?? 'Ninguno',
    fingerprint: hash([key, rut.normalized, name, address, region, commune, plan, amount, start, Number(day), status, phone, email, contract, reason, notes]) };
}
export type PortfolioRow = ReturnType<typeof parseService>;

export function parsePortfolio(source: Awaited<ReturnType<typeof readImportMatrix>>) {
  const templateHeader = source.matrix[0]?.includes('Dirección de instalación') &&
    (source.matrix[0].includes('Precio mensual CLP') || source.matrix[0].includes('Referencia'));
  if (source.sheet !== 'Vigentes' && !templateHeader) return null;
  const sheet = source.workbook?.getWorksheet('Vigentes');
  if (!sheet) throw new BadRequestException('Usa el archivo XLSX con la hoja Vigentes');
  const other = source.workbook?.worksheets.find(s =>
    !['Vigentes', 'Historial', 'Guía', ...Object.keys(FINANCE_HEADERS)].includes(s.name) && s.actualRowCount > 0);
  if (other) throw new BadRequestException('Hay una hoja con datos fuera de la plantilla. Revisa los nombres de las hojas, incluida Historial');
  const today = todayDateOnly();
  // The previous A:P template has no contact origin.
  const headers = sheet.getCell('Q1').value == null ? HEADERS.slice(0, -1) : HEADERS;
  const origins = new Map<string, Set<string>>();
  const rows = readRows(sheet, headers).map(entry => parseService(entry, today));
  if (!rows.length) throw new BadRequestException('Completa la hoja Vigentes desde la fila 2');
  const services = new Map<string, PortfolioRow>();
  const holders = new Map<string, Set<string>>();
  const references = new Map<string, PortfolioRow>();
  for (const row of rows) {
    if (!origins.has(row.rut)) origins.set(row.rut, new Set());
    if (row.origin !== 'Ninguno') origins.get(row.rut)!.add(row.origin);
    const duplicate = services.get(row.key);
    if (duplicate) {
      const issue = 'Se repiten RUT, domicilio, región, comuna y plan en Vigentes; revisa el servicio';
      duplicate.errors.push(issue);
      row.errors.push(issue);
    }
    services.set(row.key, row);
    if (!holders.has(row.rut)) holders.set(row.rut, new Set());
    holders.get(row.rut)!.add(historicalText(row.name));
    if (row.contract) {
      const ref = row.contract.toUpperCase();
      const other = references.get(ref);
      if (other) {
        const issue = 'Contrato de origen repetido. Confirma si corresponde a un plan conjunto';
        row.errors.push(issue);
        other.errors.push(issue);
      }
      references.set(ref, row);
    }
  }
  for (const row of rows) {
    const channels = origins.get(row.rut)!;
    if (channels.size > 1) row.errors.push('El mismo RUT tiene distintos orígenes de contacto');
    if (channels.size === 1) row.origin = [...channels][0];
    if (row.rut && holders.get(row.rut)!.size > 1) {
      row.errors.push('El mismo RUT tiene distintos titulares');
    }
  }
  const history = source.workbook?.getWorksheet('Historial');
  const events = history ? readRows(history, HISTORY_HEADERS) : [];
  const seen = new Set<string>();
  for (const event of events) {
    const [rut, address, region, commune, plan, rawDate, type, reference, amount, detail] = event.values;
    const date = dateOnly(rawDate);
    const normalizedRut = validateRut(rut);
    const service = normalizedRut.valid && address && region && commune && plan ? services.get(portfolioKey(normalizedRut.normalized!, address, region, commune, plan)) : undefined;
    const label = `Historial, fila ${event.rowNumber}`;
    if (!service) throw new BadRequestException(`${label}. RUT, dirección, región, comuna y plan deben coincidir con un servicio de Vigentes`);
    const checks = event.errors;
    if (date && !validDate(date, today)) checks.push('Fecha inválida');
    if (!TYPES.includes(type)) checks.push('Tipo de antecedente desconocido');
    if (!reference && !detail) checks.push('Falta referencia o detalle');
    if (amount && !/^-?\d{1,12}$/.test(amount)) checks.push('Monto inválido');
    if (amount && !date) checks.push('Indica la fecha del monto');
    if (checks.length) service.errors.push(`${label}. ${checks.join('. ')}`);
    const text = [date, type, reference && `Ref. ${reference}`, amount && `${amount} CLP`, detail].filter(Boolean).join(' — ');
    const key = JSON.stringify([service.key, text]);
    if (!seen.has(key)) service.history.push(text);
    seen.add(key);
  }
  attachFinance(references, today, name => {
    const tab = source.workbook?.getWorksheet(name);
    return tab ? readRows(tab, FINANCE_HEADERS[name]) : [];
  });
  return rows;
}
