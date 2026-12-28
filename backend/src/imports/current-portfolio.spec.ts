import type ExcelJS from 'exceljs';
import { readFile } from 'node:fs/promises';
import { normalizeIsoCells, readImportMatrix } from './historical-book-file';
import { resolve } from 'node:path';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { ImportsService } from './imports.service';
import { CurrentPortfolioService } from './current-portfolio.service';
import { HEADERS, HISTORY_HEADERS } from './current-portfolio-file';

const admin = { idEmpresa: 1, idUsuario: 9, roles: ['Administrador'], nombreCompleto: 'QA', email: null };
const base = ['FiNet Limitada', '11.111.111-1', 'Titular de prueba', 'Calle Uno 10', 'Valparaíso', 'El Quisco', 'Fibra 600 Hogar',
  24990, new Date('2023-04-12'), 10, 'Activo'];
const history = ['11111111-1', 'Calle Uno 10', 'Valparaíso', 'El Quisco', 'Fibra 600 Hogar', new Date('2023-09-10'), 'Abono', 'Recibo 123', 12000, 'Boleta 400'];
type Cells = ExcelJS.CellValue[];

async function file(rows: Cells[], events: Cells[] = [], incorrectHeader = false, historyName = 'Historial', extra: Record<string, Cells[]> = {}, legacy = false) {
  const buffer = await readFile(resolve(__dirname, '../../../frontend/public/Clientes_vigentes_FiNet_Cable_Magico.xlsx'));
  const book = (await readImportMatrix({ originalname: 'cartera.xlsx', buffer } as Express.Multer.File)).workbook!;
  const services = book.getWorksheet('Vigentes')!;
  const notes = book.getWorksheet('Historial')!;
  expect(services.getRow(1).values).toEqual([undefined, ...HEADERS]);
  expect(notes.getRow(1).values).toEqual([undefined, ...HISTORY_HEADERS]);
  if (legacy) {
    services.getCell('Q1').value = null;
    for (const name of ['Documentos', 'Pagos', 'Convenios']) book.removeWorksheet(book.getWorksheet(name)!.id);
  }
  for (const [name, records] of Object.entries(extra)) {
    records.forEach((record, i) => { book.getWorksheet(name)!.getRow(i + 2).values = record; });
  }
  if (incorrectHeader) services.getCell('G1').value = 'Otro';
  notes.name = historyName;
  rows.forEach((values, i) => { services.getRow(i + 2).values = values; });
  events.forEach((values, i) => { notes.getRow(i + 2).values = values; });
  return { originalname: 'prueba.xlsx', buffer: Buffer.from(await book.xlsx.writeBuffer()) } as Express.Multer.File;
}

type RecordData = Record<string, unknown>;
function harness() {
  const data = { users: [] as RecordData[], contracts: [] as RecordData[], services: [] as RecordData[],
    invoices: [] as RecordData[], docs: [] as RecordData[], agreements: [] as RecordData[],
    addresses: [] as RecordData[], notes: [] as RecordData[], logs: [] as RecordData[] };
  const insert = (records: RecordData[], key: string) => jest.fn(({ data: item }: { data: RecordData }) => {
    const value = { ...item, [key]: records.length + 1 };
    records.push(value);
    return value;
  });
  const db = {
    $queryRaw: jest.fn(),
    $transaction: jest.fn(async (run: (client: unknown) => Promise<unknown>): Promise<unknown> => {
      const lengths = Object.values(data).map(records => records.length);
      try { return await run(db); } catch (error) {
        Object.values(data).forEach((records, i) => records.splice(lengths[i]));
        throw error;
      }
    }),
    empresa: { findUnique: jest.fn().mockResolvedValue({ nombre: 'FiNet Limitada' }) },
    plan: { findMany: jest.fn().mockResolvedValue([{ idPlan: 7, nombreComercial: 'Fibra 600 Hogar', tipoPlan: 'Internet', precioMensual: 24990 }]) },
    cliente: { create: insert(data.users, 'idCliente'), updateMany: jest.fn(({ data: patch }) => Object.assign(data.users[0], patch)), findMany: jest.fn(() => data.users.map(c => ({
      ...c, contratos: data.contracts, direcciones: data.addresses, servicios: data.services,
    }))) },
    contrato: { create: insert(data.contracts, 'idContrato'), findMany: jest.fn(() => data.contracts) },
    factura: { create: insert(data.invoices, 'idFactura'), findMany: jest.fn(() => data.invoices) },
    pago: { findMany: jest.fn().mockResolvedValue([]) },
    convenioPago: { create: insert(data.agreements, 'idConvenio'), findMany: jest.fn(() => data.agreements) },
    documentoTributarioExterno: { create: insert(data.docs, 'idDocumento'), findMany: jest.fn(() => data.docs) },
    servicioContratado: { update: jest.fn(({ data: patch }) => Object.assign(data.services[0], patch)), create: insert(data.services, 'idServicio'), findMany: jest.fn(() => data.services) },
    direccionServicio: { create: insert(data.addresses, 'idDireccion') },
    prospecto: { findMany: jest.fn().mockResolvedValue([]) },
    observacionOperativa: { findMany: jest.fn(() => data.notes), createMany: jest.fn(({ data: notes }: {data: RecordData[]}) => data.notes.push(...notes)) },
    logAuditoria: { create: insert(data.logs, 'idLog') },
  };
  const prisma = db as unknown as PrismaService;
  const api = new ImportsService(prisma, {} as AuditService, undefined, new CurrentPortfolioService(prisma));
  const preview = async (source: Express.Multer.File) => {
    const result = await api.previewClients(source, admin, 1);
    if (!('reviewId' in result)) throw Error('La plantilla se confundió con otro formato');
    return result;
  };
  const save = async (source: Express.Multer.File) => api.importClients(source, admin, 1, (await preview(source)).reviewId);
  return { api, db, data, preview, save };
}

describe('SC-270 — plantilla de cartera vigente', () => {
  it('conserva el día ISO de Excel en vez de leer el año como número de serie de 1905', () => {
    const iso = '<c r="F2" s="11" t="d"><v>2026-11-10T00:00:00.000Z</v></c>';
    const serial = '<c r="G2" t="n"><v>46336</v></c>';
    const formula = '<c r="I2" t="d"><f>TODAY()</f><v>2026-12-28</v></c>';
    expect(normalizeIsoCells(iso + serial + formula))
      .toBe('<c r="F2" s="11" t="str"><v>2026-11-10</v></c>' + serial + formula);
  });

  const service = [...base, null, null, 'CT-1', null, null];
  const invoice = ['CT-1', 'Boleta', 'N-01', 'Emisor', '2023-06', '01/06/2023', '10/06/2023', 24990];
  const payment = ['CT-1', 'N-01', '05/06/2023', 10000, 'Efectivo', 'AB-1'];
  const installment = ['CT-1', 'N-01', '07/06/2023', 'Saldo en una cuota', 1, '10/07/2023', 14990];
  const finance = { Documentos: [invoice], Pagos: [payment], Convenios: [installment] };
  const portfolio = (tabs: Record<string, Cells[]> = finance, channel = 'Teléfono') =>
    file([[...service, channel]], [], false, 'Historial', tabs);

  it('incorpora movimientos vinculados sin emitir documentos ni aprobar convenios, y omite el reintento', async () => {
    const h = harness();
    const source = await portfolio();
    const summary = { documents: 1, payments: 1, agreements: 1 };
    expect(await h.preview(source)).toMatchObject({ readyRows: 1, finance: summary });
    expect(h.db.$transaction).not.toHaveBeenCalled();
    expect(await h.save(source)).toMatchObject({ finance: summary, importedRows: 1 });
    expect(h.data.users[0].origenContacto).toBe('Teléfono');
    expect(h.data.invoices[0]).toMatchObject({ idContrato: 1, periodoMes: 6, periodoAnio: 2023, estado: 'Pendiente',
      monto: 24990, fechaLimitePago: new Date('2023-06-10'), pagos: { create: [{ monto: 10000, idCliente: 1, codigoTransaccion: 'AB-1' }] } });
    expect(h.data.docs[0]).toMatchObject({ idFactura: 1, idEmpresa: 1, idContrato: 1, tipoDocumento: 'BOLETA', folioNormalizado: 'N-01', montoTotal: 24990 });
    expect(h.data.agreements[0]).toMatchObject({ idFactura: 1, idServicio: 1, montoComprometido: 14990, estado: 'PENDIENTE' });
    expect(await h.save(source)).toMatchObject({ skippedRows: 1, finance: { documents: 0 } });
    expect(h.data.invoices).toHaveLength(1);
    expect(await h.preview(await portfolio({ Documentos: [invoice] }))).toMatchObject({ rejectedRows: 1 });
  });

  it('admite la plantilla anterior y permite completar una ficha importada una sola vez', async () => {
    const h = harness();
    expect(await h.save(await file([service], [], false, 'Historial', {}, true))).toMatchObject({ importedServices: 1 });
    expect(h.data.users[0].origenContacto).toBe('Ninguno');
    const source = await portfolio({ Documentos: [invoice], Pagos: [[...payment.slice(0, 3), 24990, ...payment.slice(4)]] });
    expect(await h.save(source)).toMatchObject({ createdCustomers: 0, importedServices: 0, importedRows: 1 });
    expect(h.data.users[0].origenContacto).toBe('Teléfono');
    expect(h.data.invoices[0].estado).toBe('Pagada');
    expect(await h.save(source)).toMatchObject({ skippedRows: 1 });
  });

  it('detecta vínculos rotos, cuotas, importes, orígenes y referencias incorrectas antes de escribir', async () => {
    const h = harness();
    await expect(h.preview(await portfolio({ Pagos: [payment] }))).rejects.toThrow('folio');
    await expect(h.preview(await portfolio({ ...finance, Pagos: [payment, payment] }))).rejects.toThrow('repetida');
    for (const source of [await portfolio({}, 'Desconocido'),
      await portfolio({ ...finance, Convenios: [[...installment.slice(0, 6), 15000]] }),
      await portfolio({ ...finance, Pagos: [[...payment.slice(0, 3), 30000, ...payment.slice(4)]] }),
      await portfolio({ ...finance, Pagos: [[...payment.slice(0, 2), '2022-01-01', ...payment.slice(3)]] }),
      await portfolio({ ...finance, Documentos: [[...invoice.slice(0, 7), { formula: '1+1', result: 2 }]] })]) {
      expect(await h.preview(source)).toMatchObject({ rejectedRows: 1 });
    }
    h.db.pago.findMany.mockResolvedValueOnce([{ codigoTransaccion: 'AB-1' }]);
    expect(await h.preview(await portfolio())).toMatchObject({ rejectedRows: 1 });
    expect(h.db.$transaction).not.toHaveBeenCalled();
  });

  it('revierte todos los movimientos si falla el registro del documento externo', async () => {
    const h = harness();
    h.db.documentoTributarioExterno.create.mockImplementationOnce(() => { throw Error('QA'); });
    expect(await h.save(await portfolio())).toMatchObject({ importedRows: 0, rejectedRows: 1, finance: { documents: 0 } });
    expect(Object.values(h.data).every(items => !items.length)).toBe(true);
  });

  it('distingue un plan ausente de un precio diferente y acepta la cartera ajustada al catálogo', async () => {
    const h = harness();
    const plan = { idPlan: 22, nombreComercial: 'Plan s', tipoPlan: 'Internet', precioMensual: 8000 };
    h.db.plan.findMany.mockResolvedValue([plan]);
    const original = await h.preview(await file([base], [history]));
    expect(original.rows[0].issues).toEqual(['El plan «Fibra 600 Hogar» no figura en el catálogo de FiNet Limitada']);
    const row = [...base];
    row[6] = plan.nombreComercial;
    const mismatch = await h.preview(await file([row]));
    expect(mismatch.rows[0].issues[0]).toContain('El precio de «Plan s»');
    expect(mismatch.readyRows).toBe(0);
    expect(h.db.$transaction).not.toHaveBeenCalled();
    row[7] = plan.precioMensual;
    const event = [...history];
    event[4] = plan.nombreComercial;
    event[8] = 3000;
    const adjusted = await file([row], [event]);
    expect(await h.save(adjusted)).toMatchObject({ importedServices: 1, addedHistory: 1, rejectedRows: 0 });
    expect(h.data.contracts[0].idPlan).toBe(22);
    expect(await h.preview(adjusted)).toMatchObject({ readyRows: 0, skippedRows: 1 });
  });

  it('revisa sin escribir, exige confirmación y vincula el servicio sin inventar firma, deuda, instalación ni equipo', async () => {
    const h = harness();
    const source = await file([base], [history, history]);
    const review = await h.preview(source);
    expect(review).toMatchObject({ readyRows: 1, totalRows: 1, persisted: false });
    expect(h.db.$transaction).not.toHaveBeenCalled();
    await expect(h.api.importClients(source, admin, 1)).rejects.toThrow('revisar');
    await expect(h.api.importClients(source, admin, 2, review.reviewId)).rejects.toThrow('revisar');
    await expect(h.api.previewClients(source, { ...admin, roles: ['Comercial'] }, 1)).rejects.toThrow('Administración');
    expect(await h.save(source)).toMatchObject({ createdCustomers: 1, importedServices: 1, addedHistory: 1 });
    expect(h.data.contracts[0]).toMatchObject({ idPlan: 7, numeroContratoExterno: null, diaVencimiento: 10, proveedorContrato: 'Cartera vigente' });
    expect(h.data.contracts[0]).not.toHaveProperty('fechaFirmaManual');
    expect(h.data.services[0]).toMatchObject({ idContrato: 1, idCliente: 1, idDireccion: 1, estadoOperativo: 'Activo', datosTecnicos: { regionInstalacion: 'Valparaíso' } });
    expect(h.data.notes[1].observacion).toContain('12000 CLP');
    expect(h.data.logs[0]).toMatchObject({ idUsuario: 9, valorNuevo: { movimientosExternos: false, fila: 2 } });
    expect(await h.save(source)).toMatchObject({ skippedRows: 1, importedRows: 0 });
    const extra = ['11111111-1', 'Calle Uno 10', 'Valparaíso', 'El Quisco', 'Fibra 600 Hogar', null, 'Equipo ONU', 'Serie 444', null, 'Modelo de prueba'];
    expect(await h.save(await file([base], [extra, history]))).toMatchObject({ importedServices: 0, addedHistory: 1 });
    expect(h.data.notes).toHaveLength(3);
    expect(h.data.contracts).toHaveLength(1);
    expect((await h.preview(await file([[...base, '912345678']]))).rejectedRows).toBe(1);
  });

  it('conserva una ficha con dos domicilios y respeta el servicio suspendido al reordenar', async () => {
    const h = harness();
    const second = [...base];
    second[3] = 'Otra calle 110'; second[10] = 'Suspendido';
    expect(await h.save(await file([base, second]))).toMatchObject({ createdCustomers: 1, importedServices: 2 });
    expect(h.data.addresses[1]).toMatchObject({ esPrincipal: false });
    expect(h.data.services[1]).toMatchObject({ idCliente: 1, idContrato: 2, estadoOperativo: 'Suspendido' });
    expect(await h.save(await file([second, base]))).toMatchObject({ skippedRows: 2 });
  });

  it('vincula el historial a cada domicilio del mismo titular sin código externo', async () => {
    const h = harness();
    const second = [...base];
    second[3] = 'Otra calle 110';
    const otherHistory = [...history];
    otherHistory[1] = second[3];
    otherHistory[9] = 'Antecedente del segundo domicilio';
    const source = await file([base, second], [history, otherHistory]);
    expect(await h.save(source)).toMatchObject({ importedServices: 2, addedHistory: 2 });
    const first = h.data.notes.find(n => String(n.observacion).includes('Boleta 400'));
    const other = h.data.notes.find(n => String(n.observacion).includes('Antecedente del segundo domicilio'));
    expect(first?.idEntidad).toBe(1);
    expect(other?.idEntidad).toBe(2);
    expect(await h.save(await file([second, base], [otherHistory, history]))).toMatchObject({ skippedRows: 2 });
  });

  it('rechaza cabeceras cambiadas, servicios repetidos, fórmulas, RUT, empresa, estados, precios y referencias incorrectos', async () => {
    const h = harness();
    await expect(h.preview(await file([base], [], true))).rejects.toThrow('cabeceras');
    await expect(h.preview(await file([base], [history], false, 'Historia'))).rejects.toThrow('Historial');
    await expect(h.preview(await file([base], [[history[0], 'Dirección no registrada', ...history.slice(2)]]))).rejects.toThrow('Historial, fila 2');
    await expect(h.preview(await file([base], [[...history.slice(0, 2), 'Metropolitana de Santiago', ...history.slice(3)]]))).rejects.toThrow('Historial, fila 2');
    const changed = (index: number, value: ExcelJS.CellValue) => base.map((v, i) => i === index ? value : v);
    for (const source of [await file([base, base]), await file([changed(0, 'Cable Mágico Litoral')]),
      await file([changed(1, '11111111-2')]), await file([changed(4, 'Metropolitana de Santiago')]), await file([changed(7, 24000)]), await file([changed(10, '')]),
      await file([changed(7, { formula: '1+24989', result: 24990 })]), await file([changed(8, '2025-02-31')])]) {
      expect((await h.preview(source)).readyRows).toBe(0);
    }
    expect(h.db.$transaction).not.toHaveBeenCalled();
  });

  it('permite completar la planilla gradualmente y exige otra revisión al cambiar el archivo', async () => {
    const h = harness();
    const source = await file([base, [], ['FiNet Limitada', '25307395-0']]);
    const review = await h.preview(source);
    expect(review).toMatchObject({ readyRows: 1, rejectedRows: 1, totalRows: 2 });
    expect(review.rows[1]).toMatchObject({ rowNumber: 4, action: 'REVISAR' });
    await expect(h.api.importClients(await file([base], [history]), admin, 1, review.reviewId)).rejects.toThrow('revisar');
    expect(h.db.$transaction).not.toHaveBeenCalled();
    expect(await h.save(source)).toMatchObject({ importedRows: 1, rejectedRows: 1, createdCustomers: 1 });
    expect(h.data.services).toHaveLength(1);
  });

  it('revisa mil servicios en lote sin hacer una consulta por cada fila ni escribir', async () => {
    const h = harness();
    const rows = Array.from({ length: 1000 }, (_, i) => {
      const row = [...base];
      
      row[3] = `Calle de prueba ${i}`;
      return row;
    });
    const review = await h.preview(await file(rows));
    expect(review).toMatchObject({ totalRows: 1000, readyRows: 1000, rejectedRows: 0 });
    expect(h.db.cliente.findMany).toHaveBeenCalledTimes(1);
    expect(h.db.servicioContratado.findMany).toHaveBeenCalledTimes(1);
    expect(h.db.$transaction).not.toHaveBeenCalled();
  }, 15000);

  it('aísla al titular ajeno, al prospecto sin vínculo y a los planes ambiguos', async () => {
    const h = harness();
    const source = await file([base]);
    h.data.users.push({ idCliente: 9, idEmpresa: 2, rut: base[1], nombreCompleto: base[2], estado: 'Activo' });
    expect((await h.preview(source)).readyRows).toBe(0);
    h.data.users.pop();
    h.db.prospecto.findMany.mockResolvedValueOnce([{ rut: base[1] }]);
    expect((await h.preview(source)).readyRows).toBe(0);
    const plan = { nombreComercial: base[6], precioMensual: base[7], tipoPlan: 'Internet' };
    h.db.plan.findMany.mockResolvedValueOnce([plan, plan]);
    expect((await h.preview(source)).readyRows).toBe(0);
  });

  it('revierte la fila completa si falla su auditoría y permite reintentar', async () => {
    const h = harness();
    h.db.logAuditoria.create.mockImplementationOnce(() => { throw Error('QA'); });
    const source = await file([base], [history]);
    expect(await h.save(source)).toMatchObject({ rejectedRows: 1, importedRows: 0 });
    expect(Object.values(h.data).every(items => !items.length)).toBe(true);
    expect(await h.save(source)).toMatchObject({ importedRows: 1, addedHistory: 1 });
  });
});
