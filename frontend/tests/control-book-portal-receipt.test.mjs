import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../src/features/commercial/ControlBookTaxDocument.tsx', import.meta.url), 'utf8');
const output = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

test('Libro de control descarga solo el comprobante disponible y conserva el folio de cada pago', async t => {
  const requests = [], downloads = [];
  const invoice = { idEmpresa: 1, idFactura: 3, idCliente: 4 };
  const api = { get: async (url, options) => {
    if (url === '/billing/invoices/3') return { data: { idFactura: 3,
      contrato: { idEmpresa: 1, cliente: { idCliente: 4 } }, pagado: 19990, saldo: 0,
      estadoCalculado: 'Pagada', pagos: [{ idPago: 32 }, { idPago: 33 }] } };
    if (url.endsWith('/receipt')) {
      requests.push([url, options.responseType]);
      return { data: new Blob(['%PDF-1.4'], { type: 'application/pdf' }) };
    }
    return { data: { receipt: url.endsWith('/32'), webpay: { decision: 'LINK_EXISTING',
      manual: { tipoDocumento: 'BOLETA', folioONumero: '975' } } } };
  } };
  const mocks = { '../../api': { api }, './ControlBookModal': { ControlBookModal: ({children}) => children },
    './control-book-installments': {}, './control-book-model': { currency: { format: String }, dateLabel: String } };
  const window = { document: { createElement: () => ({ click() { downloads.push(this.download); } }) },
    setTimeout: fn => fn() };
  const exports = {};
  new Function('require', 'exports', 'window', output)(name => mocks[name] ?? require(name), exports, window);
  let tree;
  await act(async () => { tree = create(React.createElement(exports.ControlBookTaxDocument, { invoice, scope: '1' })); });
  t.after(async () => { await act(async () => tree.unmount()); });
  const buttons = tree.root.findAllByType('button').filter(node => node.children.includes('Descargar PDF'));
  assert.equal(buttons.length, 1);
  assert.equal(tree.root.findAllByType('p').filter(node => node.children.join('').includes('Folio 975')).length, 2);
  await act(async () => buttons[0].props.onClick());
  assert.deepEqual(requests, [['/tax-documents/payments/32/receipt', 'blob']]);
  assert.deepEqual(downloads, ['comprobante-pago-32.pdf']);
});
