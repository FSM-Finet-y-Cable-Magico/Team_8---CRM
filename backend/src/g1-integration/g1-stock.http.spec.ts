import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import { createServer, Server } from 'node:http';
import request from 'supertest';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { G1ActivationService } from './g1-activation.service';
import { G1IntegrationController } from './g1-integration.controller';
import { G1InventoryService } from './g1-inventory.service';
import { G1_INVENTORY_CLIENT } from './g1-integration.types';
import { HttpG1InventoryClient } from './http-g1-inventory.client';

// Real CRM HTTP, JWT verification and S2S client. G1 is an explicitly simulated
// loopback provider with the response fields of G1 main 565f91d3.
describe('TK02 contrato HTTP CRM → G1', () => {
  let app: INestApplication, upstream: Server, jwt: JwtService;
  let mode = 'ok';
  const calls: URL[] = [];
  const users = new Map<number, object>();
  const audit = { record: jest.fn() };
  const quantity = (idEmpresa: number) => ({ id_tipo_equipo: 3, id_empresa: idEmpresa, nombre: 'ONT QA',
    requiere_serie_individual: true, disponible: idEmpresa === 1 ? 2 : 5, reservado: 1, total: idEmpresa === 1 ? 3 : 6 });

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost'); calls.push(url);
      res.setHeader('Content-Type', 'application/json');
      if (mode.startsWith('http-')) { res.statusCode = Number(mode.slice(5)); res.end(JSON.stringify({ message: 'PRIVATE_UPSTREAM_DETAIL' })); return; }
      if (req.headers['x-api-key'] !== 'TK02_QA_KEY') { res.statusCode = 401; res.end('{}'); return; }
      const company = Number(url.searchParams.get('id_empresa'));
      const row = quantity(mode === 'foreign' ? 2 : company);
      const data = url.pathname.includes('/unidades/')
        ? { numero_serie: decodeURIComponent(url.pathname.split('/').pop()!), id_empresa: company, estado: 'En bodega', id_tipo_equipo: 3 }
        : mode === 'empty' ? [] : mode === 'invalid' ? [null] : [row];
      res.end(JSON.stringify({ success: true, data }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address() as { port: number };
    const client = new HttpG1InventoryClient(new ConfigService({ G1_INTEGRATION_ENABLED: 'true',
      G1_API_URL: `http://127.0.0.1:${address.port}`, G1_API_KEY: 'TK02_QA_KEY' }));
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: randomBytes(32).toString('hex') })],
      controllers: [G1IntegrationController],
      providers: [G1InventoryService, JwtAuthGuard, RolesGuard,
        { provide: PrismaService, useValue: { usuarioGestionAccesos: { findUnique: jest.fn().mockResolvedValue(null) }, usuario: { findUnique: jest.fn(async ({ where }) => users.get(where.idUsuario)) } } },
        { provide: AuditService, useValue: audit }, { provide: G1_INVENTORY_CLIENT, useValue: client },
        { provide: G1ActivationService, useValue: {} }],
    }).compile();
    jwt = module.get(JwtService);
    app = module.createNestApplication(); app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => { await app?.close(); upstream?.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); });
  beforeEach(() => { mode = 'ok'; calls.length = 0; audit.record.mockClear(); });
  function token(role = 'Soporte', company = 1) {
    const id = users.size + 1;
    users.set(id, { idUsuario: id, idEmpresa: company, nombreCompleto: 'QA', email: null, activo: true, versionSesion: 0, usuarioRoles: [{ rol: { nombreRol: role } }] });
    return jwt.sign({ idUsuario: id, versionSesion: 0 });
  }

  it.each([1, 2])('devuelve stock exclusivo de empresa %i por el cliente S2S real', async company => {
    const response = await request(app.getHttpServer()).get(`/api/integrations/g1/stock?idEmpresa=${company}`).auth(token('Soporte', company), { type: 'bearer' }).expect(200);
    expect(response.body).toMatchObject({ fuente: 'G1', consultadoEn: expect.any(String), data: [quantity(company)] });
    expect(calls[0].pathname).toBe('/api/integraciones/stock');
    expect(calls[0].searchParams.get('id_empresa')).toBe(String(company));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ accion: 'CONSULTAR_STOCK_G1' }));
  });
  it.each(['Administrador', 'Comercial', 'Soporte', 'Inventario', 'Terreno'])('conserva la consulta de inventario para %s', async role => {
    const auth = token(role);
    for (const path of ['stock', 'equipment-types', 'units/TK02-QA']) {
      const response = await request(app.getHttpServer()).get(`/api/integrations/g1/${path}?idEmpresa=1`).auth(auth, { type: 'bearer' }).expect(200);
      if (path.startsWith('units/')) expect(response.body.data).toMatchObject({ numero_serie: 'TK02-QA', id_empresa: 1 });
    }
  });
  it('sin sesión y sin rol no consulta G1', async () => {
    await request(app.getHttpServer()).get('/api/integrations/g1/stock?idEmpresa=1').expect(401);
    await request(app.getHttpServer()).get('/api/integrations/g1/stock?idEmpresa=1').auth(token('Unknown'), { type: 'bearer' }).expect(403);
    expect(calls).toHaveLength(0);
  });
  it('rechaza empresa ajena e IDs inválidos antes de consultar el proveedor', async () => {
    const auth = token('Inventario');
    await request(app.getHttpServer()).get('/api/integrations/g1/stock?idEmpresa=2').auth(auth, { type: 'bearer' }).expect(404);
    await request(app.getHttpServer()).get('/api/integrations/g1/stock?idEmpresa=0').auth(auth, { type: 'bearer' }).expect(400);
    await request(app.getHttpServer()).get('/api/integrations/g1/stock?idEmpresa=1&idTipoEquipo=no').auth(auth, { type: 'bearer' }).expect(400);
    expect(calls).toHaveLength(0);
  });
  it.each([['empty', 200], ['foreign', 403], ['invalid', 503], ['http-401', 502], ['http-403', 403], ['http-404', 404], ['http-500', 503]] as const)
    ('distingue la respuesta %s de cero disponibles (HTTP %i)', async (scenario, status) => {
      mode = scenario;
      const response = await request(app.getHttpServer()).get('/api/integrations/g1/stock?idEmpresa=1').auth(token(), { type: 'bearer' }).expect(status);
      if (scenario === 'empty') expect(response.body.data).toEqual([]);
      expect(JSON.stringify(response.body)).not.toMatch(/TK02_QA_KEY|PRIVATE_UPSTREAM_DETAIL/);
    });
});
