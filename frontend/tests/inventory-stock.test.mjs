import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

// TK02: contract fixtures only. These tests do not certify the live G1 provider.
const require = createRequire(import.meta.url);
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('');
const type = (id, serialized, extra = {}) => ({ id_tipo_equipo: id, id_empresa: 1, nombre: 'Equipo ' + id, requiere_serie_individual: serialized, ...extra });
const types = [type(1, true), type(2, true), type(3, false, { nombre: 'Fibra', unidad_medida: 'Metro' })];
const stock = [
  { ...type(1, true), disponible: 3, reservado: 1, total: 4 },
  { ...type(2, true), disponible: 0, reservado: 0, total: 0 },
  { ...type(3, false), unidad_medida: 'Metro', disponible: 12.5, reservado: 0, total: 12.5 },
];
const failure = () => Object.assign(new Error('fail'), { isAxiosError: true, response: { status: 503 } });

function load(api) {
  const result = {};
  const mocks = { '../../api': { api }, axios: { isAxiosError: value => value?.isAxiosError === true },
    '../../lib': { formatDateOnly: v => v, formatDateTime: () => '03/12/2026 13:00', formatWorkOrderValue: v => v },
    '../../shared/components': { TablePagination: () => null } };
  const source = readFileSync(new URL('../src/features/inventory/InventoryPanel.tsx', import.meta.url), 'utf8');
  new Function('require', 'exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText)
    (name => name.endsWith('.css') ? {} : mocks[name] ?? require(name), result);
  return result;
}
async function setup(t, options = {}) {
  const calls = [], pending = [];
  const api = { get(path, config) {
    calls.push({ path, config });
    const company = config.params.idEmpresa;
    if (path.endsWith('/equipment-types')) return Promise.resolve({ data: { data: (options.types ?? types).map(row => ({ ...row, id_empresa: company })) } });
    if (path.endsWith('/stock')) {
      if (options.holdFirst && company === 1) return new Promise(resolve => pending.push({ resolve, signal: config.signal }));
      const value = options.response ?? stock.map(row => ({ ...row, id_empresa: company }));
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve({ data: { data: value, consultadoEn: '2026-12-03T16:00:00Z' } });
    }
    return Promise.resolve({ data: { data: { numero_serie: 'QA-SERIE', id_empresa: company, estado: 'En bodega' } } });
  } };
  const module = load(api);
  let tree;
  await act(async () => { tree = create(React.createElement(module.InventoryPanel, { companyId: 1, companyName: 'Finet QA' })); });
  t.after(async () => { await act(async () => tree.unmount()); });
  const summary = () => tree.root.findByProps({ 'aria-label': 'Resumen de existencias' }).findAllByType('strong').map(text);
  return { ...module, tree, api, calls, pending, summary, text: () => text(tree.toJSON()) };
}

test('separa tres tipos, tres unidades físicas disponibles y consumibles por Metro', async t => {
  const h = await setup(t);
  assert.deepEqual(h.summary(), ['3', '3', '1']);
  assert.match(h.text(), /12,5 Metro/);
  assert.match(h.text(), /0 unid\./);
  assert.match(h.text(), /03\/12\/2026 13:00/);
  assert.equal(h.calls.filter(c => c.path.endsWith('/stock')).length, 1);
});

test('cero, datos ausentes y consulta fallida tienen resultados distintos', async t => {
  const zero = await setup(t, { types: [types[1]], response: [stock[1]] });
  assert.deepEqual(zero.summary(), ['1', '0', '0']);
  const missing = await setup(t, { response: [] });
  assert.deepEqual(missing.summary(), ['3', 'No informado', 'No informado']);
  const failed = await setup(t, { response: failure() });
  assert.deepEqual(failed.summary(), ['3', 'Consulta no disponible', 'Consulta no disponible']);
  assert.match(failed.text(), /No pudimos consultar las existencias/);
});

test('un stock parcial no presenta un total incompleto como disponibilidad completa', async t => {
  const h = await setup(t, { response: [stock[0]] });
  assert.deepEqual(h.summary(), ['3', 'No informado', 'No informado']);
  assert.match(h.text(), /3 unid\./);
});

test('clasificación contradictoria no convierte una unidad física en cero disponibles', async t => {
  const h = await setup(t, { types: [type(1, false)], response: [stock[0]] });
  assert.deepEqual(h.summary(), ['1', 'No informado', 'No informado']);
});

test('el catálogo vacío no se confunde con una caída de la API', async t => {
  const h = await setup(t, { types: [], response: [] });
  assert.deepEqual(h.summary(), ['0', '0', '0']);
  assert.match(h.text(), /Todavía no hay equipos en el catálogo/);
});

test('la disponibilidad se actualiza con los filtros del catálogo', async t => {
  const h = await setup(t);
  const search = h.tree.root.findByProps({ 'aria-label': 'Buscar en el catálogo de tipos de equipo' });
  await act(async () => search.props.onChange({ target: { value: 'Equipo 2' } }));
  assert.deepEqual(h.summary(), ['1', '0', '0']);
  assert.match(h.text(), /según los filtros aplicados/);
});

test('sin stock se mantiene disponible la consulta por serie', async t => {
  const h = await setup(t, { response: failure() });
  await act(async () => h.tree.root.findByProps({ id: 'inventory-serial' }).props.onChange({ target: { value: 'QA-SERIE' } }));
  await act(async () => h.tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  assert.match(h.text(), /QA-SERIE/);
  assert.deepEqual(h.summary(), ['3', 'Consulta no disponible', 'Consulta no disponible']);
});

for (const [name, data] of [
  ['empresa ajena', [{ ...stock[0], id_empresa: 2 }]], ['tipos duplicados', [stock[0], stock[0]]],
  ['saldo inválido', [{ ...stock[0], disponible: '3' }]], ['totales inconsistentes', [{ ...stock[0], total: 20 }]],
  ['envoltorio inválido', {}], ['unidad serial fraccionaria', [{ ...stock[0], disponible: 1.5, total: 2.5 }]],
]) test(`stock con ${name} queda como consulta fallida`, async t => {
  const h = await setup(t, { response: data });
  assert.deepEqual(h.summary(), ['3', 'Consulta no disponible', 'Consulta no disponible']);
});

test('cambiar de empresa aborta y descarta la respuesta tardía de stock aunque el transporte ignore el aborto', async t => {
  const h = await setup(t, { holdFirst: true });
  assert.deepEqual(h.summary(), ['3', 'Consultando…', 'Consultando…']);
  await act(async () => h.tree.update(React.createElement(h.InventoryPanel, { companyId: 2, companyName: 'Cable Mágico QA' })));
  assert.equal(h.pending[0].signal.aborted, true);
  assert.deepEqual(h.summary(), ['3', '3', '1']);
  await act(async () => h.pending[0].resolve({ data: { data: [{ ...stock[0], disponible: 99, total: 100 }] } }));
  assert.deepEqual(h.summary(), ['3', '3', '1']);
  assert.doesNotMatch(h.text(), /99 unid\./);
});

test('reintentar una consulta fallida recupera el stock sin duplicar filas', async t => {
  const options = { response: failure() };
  const h = await setup(t, options);
  options.response = stock;
  const retry = h.tree.root.findAllByType('button').find(node => text(node) === 'Volver a consultar existencias');
  await act(async () => retry.props.onClick());
  assert.deepEqual(h.summary(), ['3', '3', '1']);
  assert.equal(h.tree.root.findAllByType('tbody')[0].findAllByType('tr').length, 3);
});
