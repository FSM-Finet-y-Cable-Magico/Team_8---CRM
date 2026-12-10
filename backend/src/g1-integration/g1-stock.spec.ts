import { ConfigService } from '@nestjs/config';
import { G1InventoryService } from './g1-inventory.service';
import { HttpG1InventoryClient } from './http-g1-inventory.client';
import { projectStock } from './g1-projection';

const actor = { idUsuario: 2, idEmpresa: 1, nombreCompleto: 'QA', email: null, roles: ['Comercial'] };
const row = { id_tipo_equipo: 3, id_empresa: 1, nombre: 'ONT QA', requiere_serie_individual: true, disponible: 2, reservado: 1, total: 3 };

describe('TK02 stock de Inventario', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });
  function setup(data: unknown = [row]) {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, data }) })) as never;
    const client = new HttpG1InventoryClient(new ConfigService({ G1_INTEGRATION_ENABLED: 'true', G1_API_URL: 'https://inventory.example.invalid', G1_API_KEY: 'QA_ONLY_KEY' }));
    const audit = { record: jest.fn() };
    return { client, audit, service: new G1InventoryService({} as never, audit as never, client) };
  }

  it('consulta el endpoint S2S existente con empresa y filtros, sin escrituras', async () => {
    const { client } = setup();
    await client.getStock({ idEmpresa: 1, idTipoEquipo: 3, categoria: ' ONT/ONU ' });
    expect(global.fetch).toHaveBeenCalledWith('https://inventory.example.invalid/api/integraciones/stock?id_empresa=1&id_tipo_equipo=3&categoria=ONT%2FONU',
      expect.objectContaining({ headers: expect.objectContaining({ 'X-API-KEY': 'QA_ONLY_KEY' }) }));
  });
  it('proyecta cantidades y fecha de consulta, sin columnas ajenas ni garantía inferida', async () => {
    const { service } = setup([{ ...row, password: 'NO_MOSTRAR' }]);
    expect(await service.stock(actor, {})).toEqual({ fuente: 'G1', consultadoEn: expect.any(String), data: [{ ...row, categoria: null, unidad_medida: null }] });
  });
  it.each([{ data: [] }, { data: [{ ...row, disponible: 0, reservado: 0, total: 0 }] }])('conserva el vacío y el cero explícitos: %j', async ({ data }) => {
    const { service } = setup(data);
    expect((await service.stock(actor, {})).data).toHaveLength(data.length);
  });
  it('no convierte cantidades ausentes en cero', () => {
    const { disponible, reservado, total } = projectStock({ id_tipo_equipo: 3, id_empresa: 1 }, 1);
    expect([disponible, reservado, total]).toEqual([null, null, null]);
  });
  it('conserva los consumibles con decimales y su unidad sin contarlos como equipos', () => {
    expect(projectStock({ ...row, requiere_serie_individual: false, unidad_medida: 'Metro', disponible: 35.5, reservado: 0, total: 35.5 }, 1))
      .toMatchObject({ disponible: 35.5, unidad_medida: 'Metro', requiere_serie_individual: false });
  });
  it.each([{ disponible: -1 }, { disponible: '2' }, { disponible: 1.5 }, { total: 99 }, { id_tipo_equipo: 0 }])('rechaza existencias inválidas, no las muestra como agotadas: %j', async changes => {
    const { service, audit } = setup([{ ...row, ...changes }]);
    await expect(service.stock(actor, {})).rejects.toMatchObject({ status: 503 });
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('rechaza tipos duplicados para que no se sume stock dos veces', async () => {
    await expect(setup([row, row]).service.stock(actor, {})).rejects.toMatchObject({ status: 503 });
  });
  it.each([{ data: {} }, { data: [null] }, { data: [{ ...row, id_empresa: 2 }] }])('rechaza respuestas inválidas o de otra empresa: %j', async ({ data }) => {
    await expect(setup(data).service.stock(actor, {})).rejects.toBeDefined();
  });
  it('no consulta otra empresa con una cuenta Comercial', async () => {
    const { service } = setup();
    await expect(service.stock(actor, { idEmpresa: 2 })).rejects.toMatchObject({ status: 404 });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('el administrador selecciona una empresa explícita, sin consulta consolidada', async () => {
    const { service } = setup([{ ...row, id_empresa: 2 }]);
    expect((await service.stock({ ...actor, roles: ['Administrador'] }, { idEmpresa: 2 })).data[0].id_empresa).toBe(2);
  });
  it.each([401, 403, 404, 500])('normaliza HTTP %i sin filtrar detalles internos', async status => {
    const { service } = setup();
    global.fetch = jest.fn(async () => ({ ok: false, status, text: async () => 'SECRET_UPSTREAM_ERROR' })) as never;
    const error = await service.stock(actor, {}).catch(e => e);
    expect(error.getStatus()).toBe(status === 401 ? 502 : [403, 404].includes(status) ? status : 503);
    expect(JSON.stringify(error.getResponse())).not.toMatch(/SECRET_UPSTREAM_ERROR|QA_ONLY_KEY/);
  });
});
