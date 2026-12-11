import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const text = node => typeof node === 'string' ? node : (node.children ?? []).map(text).join('');
function load(file, mocks = {}) {
  const code = ts.transpileModule(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', code)(name => name.endsWith('.css') ? {} : mocks[name] ?? require(name), exports);
  return exports;
}
async function mount(t, orders, retired = false) {
  const mocks = {
    '../contracts/useSignatureStatus': { useSignatureStatus: () => ({ status: null, refresh: async () => {} }) },
    '../../api': { api: {}, apiErrorMessage: String },
    '../../lib': { formatDateOnly: String, formatWorkOrderValue: String },
    '../../shared/components': { StatusBadge: ({ value }) => React.createElement('span', null, value) },
    '../../shared/hooks/useTransientMessage': { useTransientMessage: () => ({ message: '', showMessage() {}, clearMessage() {} }) },
    './CustomerPlanForm': { CustomerPlanForm: () => null },
    './CustomerServiceActions': { CustomerServiceActions: () => null },
    './ContractDocuments': { ContractDocuments: () => null },
    '../installations/G3InstallationStatus': { G3InstallationStatus: () => React.createElement('span', null, 'Instalación histórica #2') },
    './customer-services-state': load('features/customers/customer-services-state.ts'),
  };
  const { CustomerContractWorkflow } = load('features/customers/CustomerContractWorkflow.tsx', mocks);
  const contract = { idContrato: 2, idEmpresa: 1, estado: retired ? 'Baja' : 'Activo', fechaInicio: '2026-11-14', plan: { nombreComercial: 'Plan QA', precioMensual: 19990 } };
  const service = { idServicio: 2, idContrato: 2, idEmpresa: 1, tipoServicio: 'Internet', estadoOperativo: retired ? 'Baja' : 'Activo', ordenes: orders };
  let tree;
  await act(async () => { tree = create(React.createElement(CustomerContractWorkflow, {
    customer: { idCliente: 10, contratos: [contract] }, services: [service], servicesLoad: { status: 'success' }, plans: [], permissions: {}, onRefresh: async () => {},
  })); });
  t.after(async () => { await act(async () => tree.unmount()); });
  await act(async () => tree.root.findAllByType('tr').find(row => row.props.onClick).props.onClick());
  return tree;
}

test('muestra la baja como última OT y conserva la instalación histórica en su lugar', async t => {
  const tree = await mount(t, [{ idOt: 10, tipoOt: 'BAJA', estado: 'COMPLETADA' }, { idOt: 2, tipoOt: 'INSTALACION', estado: 'COMPLETADA' }]);
  assert.ok(tree.root.findAllByType('dt').some(node => text(node) === 'Última orden de trabajo'));
  assert.ok(tree.root.findAllByType('dd').some(node => text(node) === 'OT #10 · BAJA · COMPLETADA'));
  assert.ok(JSON.stringify(tree.toJSON()).includes('Instalación histórica #2'));
});
test('el historial de la OT sigue visible cuando el servicio ya está dado de baja', async t => {
  const tree = await mount(t, [{ idOt: 10, tipoOt: 'BAJA', estado: 'COMPLETADA' }], true);
  assert.ok(tree.root.findAllByType('dd').some(node => text(node) === 'OT #10 · BAJA · COMPLETADA'));
});
test('sin una orden informada no inventa un identificador ni muestra el campo vacío', async t => {
  const tree = await mount(t, []);
  assert.ok(!tree.root.findAllByType('dt').some(node => text(node) === 'Última orden de trabajo'));
});
