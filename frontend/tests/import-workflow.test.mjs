import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { File } from 'node:buffer';
import React from 'react';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const output = ts.transpileModule(readFileSync(new URL('../src/features/import/ImportPanel.tsx', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
const preview = { formatVersion: 'LIBRO_CONTROL_HISTORICO_V2', totalRows: 10, readyRows: 8, rejectedRows: 2, skippedRows: 0, warningRows: 1, persisted: false,
  policy: 'Sin crear tickets a partir de anotaciones ambiguas.', rows: [{ rowNumber: 4, action: 'REVISAR', issues: ['RUT inválido'], warnings: [] }] };
const imported = { status: 'completada', importedRows: 8, rejectedRows: 2, skippedRows: 0, createdCustomers: 7, reusedCustomers: 1, errors: [{ rowNumber: 4, reason: 'RUT inválido' }] };
const upload = name => new File(['rut,nombre_completo,telefono,direccion\n'], name);
const text = node => typeof node === 'string' ? node : (node.children ?? []).map(text).join('');

async function harness(t, post = async path => ({ data: path.endsWith('/preview') ? preview : imported })) {
  t.mock.method(globalThis, 'fetch', () => { throw Error('Real traffic prohibited'); });
  const calls = []; let refreshed = 0;
  const mocks = { '../../api': { api: { post: (...args) => { calls.push(args); return post(...args); } }, apiErrorMessage: error => error.message } };
  const exports = {};
  new Function('require', 'exports', output)(name => mocks[name] ?? require(name), exports);
  const Component = exports.ImportPanel;
  let props = { writeCompanyId: 1, onImported: () => { refreshed++; } };
  let tree; await act(async () => { tree = create(React.createElement(Component, props)); });
  t.after(async () => { await act(async () => tree.unmount()); });
  const selectFile = async file => { await act(async () => tree.root.findByType('input').props.onChange({ target: { files: file ? [file] : [] } })); };
  const submit = async () => { await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} })); };
  return { tree, calls, selectFile, submit, refreshed: () => refreshed, text: () => text(tree.toJSON()), button: () => tree.root.findByProps({ type: 'submit' }),
    company: async () => { props = { ...props, writeCompanyId: 2 }; await act(async () => tree.update(React.createElement(Component, props))); },
  };
}

test('mantiene el título y el ícono de carga sin enlaces de descarga', async t => {
  const h = await harness(t);
  const heading = h.tree.root.findByProps({ className: 'import-panel-heading' });
  assert.equal(text(heading.findByType('h2')), 'Cargar datos');
  assert.equal(heading.findAllByType('svg').length, 1);
  assert.equal(h.tree.root.findAllByType('a').length, 0);
  assert.equal(text(h.button()), 'Cargar');
});

test('revisa al seleccionar y guarda las filas elegibles con un solo clic en Cargar', async t => {
  const h = await harness(t);
  assert.equal(h.button().props.disabled, true);
  await h.selectFile(upload('clientes.csv'));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], '/imports/control-book/preview');
  assert.deepEqual(h.calls[0][2].params, { idEmpresa: 1, review: 'clients' });
  assert.equal(h.refreshed(), 0);
  assert.match(h.text(), /8 de 10 filas para importar, 2 con errores/);
  assert.match(h.text(), /RUT inválido/);
  assert.equal(text(h.button()), 'Cargar');
  await h.submit();
  assert.equal(h.calls[1][0], '/imports/clients');
  assert.equal(h.calls[1][1].get('file').name, 'clientes.csv');
  assert.deepEqual(h.calls[1][2].params, { idEmpresa: 1 });
  assert.match(text(h.tree.root.findByProps({ role: 'status' })), /8 filas incorporadas. 2 filas con errores/);
  assert.equal(text(h.button()), 'Cargar');
  assert.equal(h.refreshed(), 1);
  assert.equal(h.button().props.disabled, true);
});

test('una revisión sin filas elegibles impide la importación', async t => {
  const h = await harness(t, async () => ({ data: { ...preview, readyRows: 0, rejectedRows: 10 } }));
  await h.selectFile(upload('datos.xlsx')); await h.submit(); await h.submit();
  assert.equal(h.calls.length, 1);
  assert.equal(h.button().props.disabled, true);
  assert.equal(h.refreshed(), 0);
});

test('un lote fallido no se presenta como importado ni refresca los datos', async t => {
  const h = await harness(t, async path => ({ data: path.endsWith('/preview') ? preview : { ...imported, status: 'fallida', importedRows: 0, rejectedRows: 5 } }));
  await h.selectFile(upload('datos.xlsx')); await h.submit();
  assert.match(h.text(), /Importación no realizada/);
  assert.doesNotMatch(h.text(), /Importación completada/);
  assert.equal(h.refreshed(), 0);
});

test('errores conservan el archivo para reintentar y los formatos inválidos no se envían', async t => {
  let fail = true;
  const h = await harness(t, async path => { if (fail) throw Error('No se pudo revisar'); return { data: path.endsWith('/preview') ? preview : imported }; });
  for (const name of ['archivo.pdf', 'excel-antiguo.xls']) { await h.selectFile(upload(name)); await h.submit(); }
  assert.equal(h.calls.length, 0);
  await h.selectFile(upload('clientes.csv')); await h.submit();
  assert.match(h.text(), /No se pudo revisar/);
  assert.equal(h.button().props.disabled, true);
  fail = false;
  await act(async () => h.tree.root.findByProps({ type: 'button', className: 'secondary' }).props.onClick());
  assert.equal(h.calls.length, 2);
  assert.doesNotMatch(h.text(), /Importación completada/);
  await h.submit();
  assert.match(h.text(), /Importación completada/);
});

for (const phase of ['revisión', 'importación']) test(`${phase} en curso bloquea duplicados y descarta respuestas de otra empresa`, async t => {
  let finish;
  let hold = false;
  const h = await harness(t, path => hold ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ data: path.endsWith('/preview') ? preview : imported }));
  if (phase === 'importación') await h.selectFile(upload('clientes.csv'));
  hold = true;
  if (phase === 'revisión') await h.selectFile(upload('clientes.csv'));
  else await act(async () => { void h.tree.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
  assert.equal(text(h.button()), 'Cargar');
  assert.equal(h.button().props.disabled, true);
  assert.match(h.text(), phase === 'revisión' ? /Revisando archivo/ : /Importando/);
  const count = h.calls.length;
  await h.submit(); assert.equal(h.calls.length, count);
  await h.company(); assert.equal(h.calls.at(-1)[2].signal.aborted, true);
  await act(async () => { finish({ data: phase === 'revisión' ? preview : imported }); });
  assert.doesNotMatch(h.text(), /Importación completada|8 de 10/);
  assert.equal(h.refreshed(), 0);
  assert.equal(h.button().props.disabled, true);
});

test('cambiar de archivo invalida la revisión anterior', async t => {
  const h = await harness(t);
  await h.selectFile(upload('uno.csv'));
  await h.selectFile(upload('dos.xlsx'));
  assert.equal(text(h.button()), 'Cargar');
  assert.equal(h.calls[1][0], '/imports/control-book/preview');
  assert.equal(h.calls[1][1].get('file').name, 'dos.xlsx');
  assert.equal(h.refreshed(), 0);
});

test('la cartera vigente envía la revisión confirmada y distingue servicios de antecedentes', async t => {
  const h = await harness(t, async path => ({ data: path.endsWith('/preview')
    ? { ...preview, formatVersion: 'CARTERA_VIGENTE_V3', reviewId: 'revision-qa' }
    : { ...imported, importedServices: 8, addedHistory: 2 } }));
  assert.equal(h.tree.root.findAllByType('a').length, 0);
  await h.selectFile(upload('cartera.xlsx'));
  await h.submit();
  assert.deepEqual(h.calls[1][2].params, { idEmpresa: 1, reviewId: 'revision-qa' });
  assert.match(h.text(), /8 filas incorporadas\. 2 filas con errores\. 2 antecedentes agregados/);
});

test('agrupa rechazos por plan y permite quitar y volver a cargar el mismo Excel', async t => {
  const issues = ['El plan «Fibra 600 Hogar» no figura en el catálogo de FiNet Limitada'];
  const rows = Array.from({ length: 120 }, (_, i) => ({ rowNumber: i + 2, issues, warnings: [] }));
  const h = await harness(t, async () => ({ data: { ...preview, totalRows: 120, readyRows: 0, rejectedRows: 120, rows } }));
  const file = upload('cartera.xlsx');
  await h.selectFile(file);
  await h.submit();
  assert.equal(h.tree.root.findAllByType('li').length, 1);
  assert.match(h.text(), /no figura.*120 filas/);
  assert.doesNotMatch(h.text(), /Descargar|Importar 0|Ver observaciones|Sin crear tickets/);
  assert.equal(h.button().props.disabled, true);
  await act(async () => h.tree.root.findByProps({ 'aria-label': 'Quitar archivo' }).props.onClick());
  assert.equal(h.tree.root.findAllByProps({ role: 'status' }).length, 0);
  assert.equal(h.button().props.disabled, true);
  await h.selectFile(file);
  await h.submit();
  assert.deepEqual(h.calls.map(call => call[0]), Array(2).fill('/imports/control-book/preview'));
});

test('un archivo ya importado no se ofrece para volver a guardar', async t => {
  const h = await harness(t, async () => ({ data: { ...preview, readyRows: 0, rejectedRows: 0, skippedRows: 10, rows: [] } }));
  await h.selectFile(upload('repetido.xlsx')); await h.submit();
  assert.match(h.text(), /ya se importó/);
  assert.equal(h.button().props.disabled, true);
});

test('la X cancela una revisión pendiente y una respuesta tardía no habilita Cargar', async t => {
  let finish;
  const h = await harness(t, () => new Promise(resolve => { finish = resolve; }));
  const name = 'Clientes_vigentes_FiNet_INFO_DEVELOP.xlsx';
  await h.selectFile(upload(name));
  assert.ok(h.text().includes(name));
  await act(async () => h.tree.root.findByProps({ 'aria-label': 'Quitar archivo' }).props.onClick());
  assert.equal(h.calls[0][2].signal.aborted, true);
  await act(async () => finish({ data: preview }));
  assert.equal(h.button().props.disabled, true);
  assert.doesNotMatch(h.text(), /DEVELOP|8 de 10/);
});

test('no importa automáticamente aunque el Excel completo esté listo', async t => {
  const h = await harness(t, async () => ({ data: { ...preview, readyRows: 120, totalRows: 120, rejectedRows: 0, rows: [] } }));
  await h.selectFile(upload('Clientes_vigentes_FiNet_INFO_PRUEBA.xlsx'));
  assert.match(h.text(), /120 filas listas para importar/);
  assert.equal(text(h.button()), 'Cargar');
  assert.equal(h.button().props.disabled, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], '/imports/control-book/preview');
});
