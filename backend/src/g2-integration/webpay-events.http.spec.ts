import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { IntegrationApiKeyGuard } from '../integration-auth/integration-api-key.guard';
import { PrismaService } from '../prisma/prisma.service';
import { TAX_DOCUMENT_ISSUER } from '../tax-document-issuance/tax-document-issuer.types';
import { webpayMode } from '../tax-document-issuance/webpay-pilot';
import { WebpayEventsController } from './webpay-events.controller';

const url = '/api/integrations/g2/payments/9001/events';
const valid = { id_evento: 'qa-confirmacion-9001', tipo: 'CONFIRMACION', id_empresa: 1, id_pago: 9001,
  id_factura: 4, codigo_transaccion: 'F4-qa001', codigo_autorizacion: '123456', monto: 19990,
  fecha_pago: '2026-10-02T14:30:00Z', estado_webpay: 'AUTHORIZED', codigo_respuesta: 0 };

describe('SC-278 · avisos verificados del Portal', () => {
  let app: INestApplication;
  const saved = process.env.G8_WEBPAY_PILOT;
  const transaction = jest.fn().mockResolvedValue({ success: true });
  beforeAll(async () => {
    const keys = ['G2', 'G3'].map(group => ({ group, keyId: group, active: true, companies: [1],
      sha256: createHash('sha256').update(group + '-qa').digest('hex') }));
    const module = await Test.createTestingModule({ controllers: [WebpayEventsController], providers: [
      IntegrationApiKeyGuard, { provide: ConfigService, useValue: new ConfigService({ G8_INTEGRATION_API_KEYS: JSON.stringify(keys) }) },
      { provide: PrismaService, useValue: { $transaction: transaction } }, { provide: TAX_DOCUMENT_ISSUER, useValue: {} },
    ] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });
  beforeEach(() => { process.env.G8_WEBPAY_PILOT = '{"1":"simulate"}'; transaction.mockClear(); });
  afterAll(async () => {
    if (saved === undefined) delete process.env.G8_WEBPAY_PILOT;
    else process.env.G8_WEBPAY_PILOT = saved;
    await app.close();
  });
  const post = () => request(app.getHttpServer()).post(url);
  it('requiere clave de G2 y alcance de empresa', async () => {
    await post().send(valid).expect(401);
    await post().set('X-API-KEY', 'G3-qa').send(valid).expect(403);
    await post().set('X-API-KEY', 'G2-qa').send({ ...valid, id_empresa: 2 }).expect(403);
    expect(transaction).not.toHaveBeenCalled();
  });
  it('queda apagado por defecto y no admite producción', async () => {
    delete process.env.G8_WEBPAY_PILOT;
    await post().set('X-API-KEY', 'G2-qa').send(valid).expect(404);
    process.env.G8_WEBPAY_PILOT = '{"1":"production"}';
    expect(() => webpayMode(1)).toThrow('G8_WEBPAY_PILOT_INVALID');
    expect(transaction).not.toHaveBeenCalled();
  });
  it.each([{ id_pago: 3 }, { codigo_respuesta: -1 }, { estado_webpay: 'FAILED' }, { monto: 1.5 },
    { monto: 0 }, { fecha_pago: '2026-10-02' }, { fecha_pago: '2026-02-30T01:00:00Z' }, { tipo: 'REVERSA' },
    { fecha_reversa: '2026-10-02T14:35:00Z' }, { id_cliente: 1 }, { aprobado: true }, { id_evento: '' },
  ])('rechaza datos inconsistentes %j', async patch => {
    await post().set('X-API-KEY', 'G2-qa').send({ ...valid, ...patch }).expect(400);
    expect(transaction).not.toHaveBeenCalled();
  });
  it('acepta confirmación y reversa con fecha propia', async () => {
    await post().set('X-API-KEY', 'G2-qa').send(valid).expect(200);
    await post().set('X-API-KEY', 'G2-qa').send({ ...valid, tipo: 'REVERSA', id_evento: 'r-1',
      fecha_reversa: '2026-10-02T14:35:00Z', estado_webpay: 'PARTIALLY_NULLIFIED', monto: 100 }).expect(200);
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});
