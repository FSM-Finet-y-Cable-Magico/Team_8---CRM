import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../src/features/users/UsersPanel.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
} }).outputText;

async function setup(t, fail = false, overrides = {}, central = false, allReady = false) {
  const calls = [];
  const api = {
    get: async () => ({ data: { enabled: central, modules: [
      { modulo: 'CRM', perfiles: ['Administrador', 'Comercial', 'Soporte'], disponible: true },
      { modulo: 'TERRENO', perfiles: ['ADMIN', 'TECNICO'], disponible: true },
      { modulo: 'INVENTARIO', perfiles: ['ADMIN', 'ADMIN_BODEGA', 'TECNICO_TERRENO'], disponible: allReady },
    ] } }),
    delete: async path => { calls.push(['delete', path]); if (fail) throw Error('No se pudo eliminar'); },
    patch: async (path, data) => { calls.push(['patch', path, data]); },
    post: async (path, data) => { calls.push(data ? ['post', path, data] : ['post', path]); return { data: { correo: 'sent' } }; },
  };
  const mocks = {
    '../../api': { api, apiErrorMessage: error => error.message },
    '../../shared/components': {
      StatusBadge: ({ value }) => React.createElement('span', null, value),
      Modal: ({ open, children }) => open ? React.createElement('section', { role: 'dialog' }, children) : null,
    },
    '../../shared/hooks/useTransientMessage': { useTransientMessage: () => {
      const [message, showMessage] = React.useState('');
      return { message, showMessage, clearMessage: () => showMessage('') };
    } },
    '../../shared/components/ToastNotice': {
      ToastNotice: ({ message }) => message ? React.createElement('p', { role: 'status' }, message) : null,
    },
  };
  const exports = {};
  new Function('require', 'exports', compiled)(name => mocks[name] ?? require(name), exports);
  const tree = create(React.createElement(exports.UsersPanel, {
    users: [{ idUsuario: 2, nombreCompleto: 'Usuario de prueba', email: 'qa@example.invalid',
      activo: true, idEmpresa: 1, roles: [{ idRol: 2, nombreRol: 'Comercial' }], ...overrides }],
    roles: [{ idRol: 3, nombreRol: 'Terreno' }, { idRol: 4, nombreRol: 'Administrador' }],
    companies: [{ idEmpresa: 1, nombre: 'FiNet' }], currentUserId: 1, onUpdated() {},
  }));
  t.after(() => act(() => tree.unmount()));
  return { tree, calls };
}

test('eliminar retira la fila tras confirmar aunque la recarga aún conserve los datos anteriores', async t => {
  const { tree, calls } = await setup(t);
  await act(async () => tree.root.findByProps({ 'aria-label': 'Eliminar a Usuario de prueba' }).props.onClick());
  assert.equal(calls.length, 0);
  await act(async () => tree.root.findAllByType('button').find(node => node.props.className === 'user-delete-confirm').props.onClick());
  assert.deepEqual(calls, [['delete', '/users/2']]);
  assert.equal(tree.root.findAllByType('tbody')[0].findAllByType('tr').length, 0);
});

test('alta del administrador compartido exige la empresa y deja pendiente la activación por correo', async t => {
  const { tree, calls } = await setup(t);
  await act(async () => tree.root.findAllByType('button').find(button => button.children.includes('Crear usuario')).props.onClick());
  assert.equal(tree.root.findAllByProps({ type: 'password' }).length, 0);
  const options = tree.root.findAllByType('option');
  assert.equal(options.find(option => option.props.value === 3).children.join(''), 'Técnico en terreno');
  assert.equal(options.find(option => option.props.value === 4).children.join(''), 'Administrador');
  assert.ok(options.every(option => !['Jefe de Terreno', 'SUPERUSUARIO'].includes(option.children.join(''))));
  const fields = { 'Nombre completo': 'Jan Guerrero', 'Nombre de usuario': 'jan.guerrero', Correo: 'jan@test.invalid', Perfil: '4', Empresa: '1' };
  for (const [label, value] of Object.entries(fields)) {
    const control = tree.root.findAllByType('label').find(item => item.children.includes(label))
      .findByType(label === 'Perfil' || label === 'Empresa' ? 'select' : 'input');
    await act(async () => control.props.onChange({ target: { value } }));
  }
  assert.equal(tree.root.findAllByType('select').find(control => control.props.value === '1').props.required, true);
  await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(calls, [['post', '/users', {
    nombreCompleto: 'Jan Guerrero', nombreUsuario: 'jan.guerrero', email: 'jan@test.invalid',
    idEmpresa: 1, roleId: 4,
  }]]);
  assert.match(JSON.stringify(tree.toJSON()), /Correo de activación enviado/);
});

test('alta central de técnico envía solo el módulo elegido, alias y RUT, sin contraseña ni roleId global', async t => {
  const { tree, calls } = await setup(t, false, {}, true);
  await act(async () => tree.root.findAllByType('button').find(b => b.children.includes('Crear usuario')).props.onClick());
  const text = node => typeof node === 'string' ? node : (node.children ?? []).map(text).join('');
  async function field(label, type, value) {
    const control = tree.root.findAllByType('label').find(n => text(n).startsWith(label)).findByType(type);
    await act(async () => control.props.onChange({ target: { value } }));
  }
  assert.equal(tree.root.findByProps({ 'aria-label': 'Perfil Terreno' }).props.value, '');
  assert.equal(tree.root.findByProps({ 'aria-label': 'Perfil Inventario' }).props.disabled, true);
  await field('Nombre completo', 'input', 'Técnico de prueba');
  await field('Correo', 'input', 'tecnico@test.invalid');
  await field('Empresa', 'select', '1');
  await act(async () => tree.root.findByProps({ 'aria-label': 'Perfil Terreno' }).props.onChange({ target: { value: 'TECNICO' } }));
  await field('Nombre de usuario', 'input', 'tecnico.uno');
  await field('RUT del técnico', 'input', '12345678-5');
  await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  const request = calls.find(c => c[1] === '/users');
  assert.deepEqual(request[2].accesos, [{ modulo: 'TERRENO', perfil: 'TECNICO', idEmpresa: 1 }]);
  assert.equal(request[2].nombreUsuario, 'tecnico.uno');
  assert.equal(request[2].rut, '12345678-5');
  assert.equal('roleId' in request[2], false); assert.equal('password' in request[2], false);
  assert.equal(tree.root.findAllByProps({ role: 'dialog' }).length, 0);
});

test('edición central conserva el acceso CRM al cambiar Terreno y envía versión de concurrencia', async t => {
  const accesos = [{ modulo: 'CRM', perfil: 'Comercial', idEmpresa: 1 }, { modulo: 'TERRENO', perfil: 'TECNICO', idEmpresa: 1 }];
  const { tree, calls } = await setup(t, false, { accesos, accessVersion: 4, nombreUsuario: 'tecnico.uno', rut: '123456785' }, true);
  await act(async () => tree.root.findByProps({ 'aria-label': 'Editar a Usuario de prueba' }).props.onClick());
  await act(async () => tree.root.findByProps({ 'aria-label': 'Perfil Terreno' }).props.onChange({ target: { value: 'ADMIN' } }));
  await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  const body = calls.find(c => c[0] === 'patch')[2];
  assert.equal(body.accessVersion, 4);
  assert.ok(body.accesos.some(g => g.modulo === 'CRM' && g.perfil === 'Comercial'));
  assert.ok(body.accesos.some(g => g.modulo === 'TERRENO' && g.perfil === 'ADMIN'));
  assert.equal('roleId' in body, false);
});

test('incorporar cuenta existente exige escoger accesos y conserva el ID de la ficha', async t => {
  const { tree, calls } = await setup(t, false, {}, true, true);
  await act(async () => tree.root.findByProps({ 'aria-label': 'Editar a Usuario de prueba' }).props.onClick());
  await act(async () => tree.root.findAllByType('button').find(b => b.children.includes('Gestionar accesos por módulo')).props.onClick());
  assert.equal(tree.root.findByProps({ type: 'submit' }).props.disabled, true);
  await act(async () => tree.root.findByProps({ 'aria-label': 'Perfil CRM' }).props.onChange({ target: { value: 'Comercial' } }));
  await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  const request = calls.find(c => c[0] === 'patch');
  assert.equal(request[1], '/users/2');
  assert.equal(request[2].adoptLegacy, true); assert.equal(request[2].accessVersion, 0);
  assert.deepEqual(request[2].accesos, [{ modulo: 'CRM', perfil: 'Comercial', idEmpresa: 1 }]);
  assert.equal('roleId' in request[2], false);
});

test('un fallo de eliminación conserva la fila y muestra el error', async t => {
  const { tree } = await setup(t, true);
  await act(async () => tree.root.findByProps({ 'aria-label': 'Eliminar a Usuario de prueba' }).props.onClick());
  await act(async () => tree.root.findByProps({ className: 'user-delete-confirm' }).props.onClick());
  assert.equal(tree.root.findAllByType('tbody')[0].findAllByType('tr').length, 1);
  assert.match(JSON.stringify(tree.toJSON()), /No se pudo eliminar/);
});

test('el toggle desactiva al usuario y conserva su fila', async t => {
  const { tree, calls } = await setup(t);
  await act(async () => tree.root.findByProps({ role: 'switch' }).props.onClick());
  assert.deepEqual(calls, [['patch', '/users/2/status', { activo: false }]]);
  assert.equal(tree.root.findAllByType('tbody')[0].findAllByType('tr').length, 1);
});

test('restablecer contraseña solicita el correo desde Editar usuario sin guardar el formulario', async t => {
  const { tree, calls } = await setup(t);
  await act(async () => tree.root.findByProps({ 'aria-label': 'Editar a Usuario de prueba' }).props.onClick());
  const dialog = tree.root.findByProps({ role: 'dialog' });
  const reset = dialog.findAllByType('button').find(node => node.props.children === 'Restablecer contraseña');
  assert.equal(reset.props.type, 'button');
  await act(async () => reset.props.onClick());
  assert.deepEqual(calls, [['post', '/users/2/access-link']]);
  assert.equal(tree.root.findAllByProps({ role: 'dialog' }).length, 1);
  assert.match(JSON.stringify(tree.toJSON()), /Correo de restablecimiento enviado/);
});

test('desactiva una cuenta histórica sin correo y sin reenviar o sustituir sus perfiles', async t => {
  const { tree, calls } = await setup(t, false, { email: null, idEmpresa: null, roles: [{ idRol: 8, nombreRol: 'SUPERUSUARIO' }, { idRol: 9, nombreRol: 'ADMIN_BODEGA' }] });
  await act(async () => tree.root.findByProps({ role: 'switch' }).props.onClick());
  assert.deepEqual(calls, [['patch', '/users/2/status', { activo: false }]]);
});

test('permite reactivar una cuenta aunque no tenga perfiles asignados', async t => {
  const { tree, calls } = await setup(t, false, { activo: false, email: null, roles: [] });
  await act(async () => tree.root.findByProps({ role: 'switch' }).props.onClick());
  assert.deepEqual(calls, [['patch', '/users/2/status', { activo: true }]]);
});
