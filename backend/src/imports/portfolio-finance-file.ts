import { BadRequestException } from '@nestjs/common';
import { parseDateOnly } from '../common/date-rules';
import type { PortfolioRow } from './current-portfolio-file';

export const FINANCE_HEADERS = {
  Documentos: ['Contrato de origen', 'Tipo', 'Folio', 'Emisor', 'Período (AAAA-MM)', 'Fecha de emisión', 'Vencimiento', 'Monto CLP'],
  Pagos: ['Contrato de origen', 'Folio', 'Fecha de pago', 'Monto CLP', 'Medio de pago', 'Referencia de pago'],
  Convenios: ['Contrato de origen', 'Folio', 'Fecha de inicio', 'Condiciones', 'Nº de cuota', 'Vencimiento', 'Monto cuota CLP'],
};

type Tab = keyof typeof FINANCE_HEADERS;
type Entry = { rowNumber: number; values: string[]; errors: string[] };
type Agreement = {
  start: string; terms: string;
  installments: { number: number; due: string; amount: number }[];
};
export type PortfolioDocument = {
  type: string; folio: string; issuer: string; period: string; issue: string; due: string; amount: number;
  payments: { date: string; amount: number; method: string; reference: string }[];
  agreement?: Agreement;
};

const date = (s: string) => s.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$2-$1');
const money = (s: string) => /^[1-9]\d{0,7}$/.test(s);
const clean = (s: string) => s.trim().replace(/\s+/g, ' ');
export const normalize = (s: string) => clean(s).toLocaleUpperCase('es-CL');
export const identity = (type: string, issuer: string, folio: string) => JSON.stringify([type, normalize(issuer), normalize(folio)]);

// Historial is intentionally not read here. Only structured, explicitly linked rows affect balances.
export function attachFinance(services: Map<string, PortfolioRow>, today: string, read: (tab: Tab) => Entry[]) {
  const byFolio = new Map<string, PortfolioDocument>();
  const identities = new Set<string>();
  const references = new Set<string>();
  const periods = new Set<string>();
  for (const tab of ['Documentos', 'Pagos', 'Convenios'] as const) {
    for (const { rowNumber, values, errors } of read(tab)) {
      const label = tab + ', fila ' + rowNumber + '. ';
      const contract = values[0].toUpperCase();
      const service = services.get(contract);
      if (!service) throw new BadRequestException(label + 'El contrato debe figurar en Vigentes');
      const folio = clean(values[tab === 'Documentos' ? 2 : 1]);
      const key = JSON.stringify([contract, normalize(folio)]);
      if (values.some(v => !v)) errors.push('Completa todas las columnas');
      if (tab === 'Documentos') {
        const [, rawType, , rawIssuer, period, rawIssue, rawDue, amount] = values;
        const type = normalize(rawType);
        const issuer = clean(rawIssuer);
        const issue = date(rawIssue);
        const due = date(rawDue);
        const id = identity(type, issuer, folio);
        if (byFolio.has(key) || identities.has(id)) throw new BadRequestException(label + 'Folio duplicado o ambiguo');
        identities.add(id);
        const billingKey = JSON.stringify([contract, period]);
        if (periods.has(billingKey)) errors.push('Período duplicado para el contrato');
        periods.add(billingKey);
        if (!['BOLETA', 'FACTURA'].includes(type) || issuer.length > 160 || folio.length > 80) errors.push('Revisa tipo, emisor y folio');
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period < service.start.slice(0, 7)) errors.push('Revisa el período AAAA-MM');
        if (!parseDateOnly(issue) || issue < service.start || issue > today || !parseDateOnly(due) || due < issue) errors.push('Revisa emisión y vencimiento');
        if (!money(amount)) errors.push('Monto inválido en pesos');
        const doc: PortfolioDocument = { type, issuer, folio, period, issue, due, amount: Number(amount), payments: [] };
        byFolio.set(key, doc);
        service.documents.push(doc);
      } else {
        const doc = byFolio.get(key);
        if (!doc) throw new BadRequestException(label + 'El contrato y el folio deben coincidir con Documentos');
        const when = date(values[2]);
        if (!parseDateOnly(when) || when < doc.issue || when > today) errors.push('La fecha debe estar entre la emisión y hoy');
        if (tab === 'Pagos') {
          const [, , , amount, method, reference] = values;
          if (!money(amount) || !['Transferencia', 'Efectivo', 'Tarjeta', 'Cheque', 'Otro'].includes(method)) errors.push('Revisa monto y medio de pago');
          if (reference.length > 100) errors.push('Referencia de pago demasiado larga');
          if (references.has(normalize(reference))) throw new BadRequestException(label + 'Referencia de pago repetida');
          references.add(normalize(reference));
          doc.payments.push({ date: when, amount: Number(amount), method, reference });
        } else {
          const [, , , terms, number, rawDue, amount] = values;
          const due = date(rawDue);
          const agreement = doc.agreement ??= { start: when, terms, installments: [] };
          if (terms.length < 3 || terms.length > 2000 || terms !== agreement.terms || agreement.start !== when) errors.push('Revisa inicio y condiciones del convenio');
          if (!parseDateOnly(due) || due < when || !money(amount) || !/^[1-9]\d?$/.test(number)) errors.push('Cuota inválida');
          agreement.installments.push({ number: Number(number), due, amount: Number(amount) });
        }
      }
      if (errors.length) service.errors.push(label + errors.join('. '));
    }
  }
  for (const service of services.values()) {
    service.documents.sort((a, b) => a.period.localeCompare(b.period));
    for (const doc of service.documents) {
      doc.payments.sort((a, b) => a.reference.localeCompare(b.reference));
      const balance = doc.amount - doc.payments.reduce((sum, p) => sum + p.amount, 0);
      if (balance < 0) service.errors.push('Los pagos superan el monto del folio ' + doc.folio);
      const parts = doc.agreement?.installments;
      if (!parts) continue;
      parts.sort((a, b) => a.number - b.number);
      if (parts.length > 60 || parts.some((p, i) => p.number !== i + 1)) service.errors.push('Numera las cuotas desde 1, máximo 60');
      if (parts.reduce((sum, p) => sum + p.amount, 0) > balance) service.errors.push('El convenio supera el saldo del folio ' + doc.folio);
    }
  }
}
