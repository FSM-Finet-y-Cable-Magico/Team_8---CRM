import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { IntegrationApiKeyGuard } from '../integration-auth/integration-api-key.guard';
import { G3CanonicalWebhookController } from './g3-integration.controller';
import { G3ClosureProcessor } from './g3-closure.processor';
import { G3ClosureDto, isTicketWithdrawal } from './g3-integration.dto';
import { ticketWithdrawalClosure, withdrawalClosure } from './g3-withdrawal-closure-contract';
import { WithdrawalWorkflowService, WITHDRAWAL_WEBHOOK_ACTOR } from './withdrawal-workflow.service';
import { comercial, orderRead, withdrawalHarness } from './__fixtures__/withdrawal-harness';

/** Synthetic counterpart of G3 PR #162: no production customer, token or API key. */
const payload = (over: Record<string, unknown> = {}) => ({
  clave_idempotencia: 'baja:930', id_ot: 930, id_empresa: 1, tipo_ot: 'BAJA',
  fecha_completada: '2026-11-13T14:00:00.000Z', resultado_llamada: '', potencia_optica_dbm: -21.5,
  resuelto_remotamente: false, id_tecnico: 0, usuario_tecnico: 'tecnico-qa',
  cliente: { rut: '12345678-5', nombre: 'Cliente QA' }, direccion: { direccion_completa: 'Calle QA 123', comuna: 'Ñuñoa' },
  categoria_falla: null, categoria_falla_otro: null, materiales: [], equipos_instalados: [],
  equipos_retirados: [{ numero_serie: 'QA-ONT-1', accion: 'RETIRADO_PARA_DIAGNOSTICO', estado_g1: 'En revisión', observacion_estado_fisico: 'Sin daños visibles', diagnostico: 'Otro' }],
  equipos_faltantes: [], falla_reportada: null, solucion_aplicada: null, resultado: null,
  request_id: null, trace_id: null, id_prospecto: null, id_contrato: null, id_plan: null,
  id_cliente_externo: null, id_servicio: null, id_solicitud_retiro: null, id_ticket_externo: 77, ...over,
});

async function pending() {
  const h = withdrawalHarness({ dispatch: false, finalize: true });
  const readClosure = jest.fn(async () => ({ status: 200, body: { success: true, data: payload() } }));
  const g3 = { ...h.g3, readClosure };
  const service = new WithdrawalWorkflowService(h.prisma, h.audit, h.tickets as never, h.config, g3, h.storage);
  await service.terminateVoluntarily({ rut: '12345678-5', idServicio: 62, canal: 'TELEFONO', solicitante: 'TITULAR', descripcion: 'Solicitud QA de término' }, comercial());
  return { ...h, service, readClosure, receive: (over: Record<string, unknown> = {}) => service.receiveTicketWithdrawalClosure(ticketWithdrawalClosure(payload(over))) };
}

describe('Contrato de BAJA derivada de ticket FSM', () => {
  it('valida el payload con correlación externa null y técnico desconocido 0 solo informativo', () => {
    const dto = plainToInstance(G3ClosureDto, payload());
    expect(validateSync(dto, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
    expect(isTicketWithdrawal(dto as unknown as Record<string, unknown>)).toBe(true);
    expect(ticketWithdrawalClosure(payload())).toMatchObject({ idOt: 930, idTicket: 77, rut: '12345678-5' });
    expect(ticketWithdrawalClosure(payload())).not.toHaveProperty('idTecnico');
    expect(() => withdrawalClosure(payload())).toThrow();
  });
  it.each([
    { id_ticket_externo: null }, { id_ticket_externo: 'TK-EXAMPLE' }, { cliente: null },
    { cliente: { rut: 'invalid', nombre: 'QA' } }, { request_id: 'g8-retiro-1-15' },
    { id_servicio: 62 }, { id_contrato: 20 }, { id_solicitud_retiro: 15 },
    { equipos_instalados: [{ numero_serie: 'QA-NEW' }] }, { campo_ajeno: true },
    { clave_idempotencia: 'otra' }, { id_tecnico: -1 }, { tipo_ot: 'INSTALACION' },
  ])('rechaza campos ambiguos, inválidos o ajenos: %j', over => {
    expect(() => ticketWithdrawalClosure(payload(over))).toThrow();
  });
  it('conserva la validación estricta de referencias y técnico de instalaciones', () => {
    expect(validateSync(plainToInstance(G3ClosureDto, payload({ tipo_ot: 'INSTALACION' }))).length).toBeGreaterThan(0);
  });
});

describe('Recepción de BAJA por ticket, con consultas reales simuladas de G3', () => {
  it('vincula la OT aprobada a la solicitud existente sin crear ni enviar otra orden', async () => {
    const h = await pending();
    const invoices = structuredClone(h.state.invoices);
    h.g3Replies.push(orderRead('COMPLETADA'));
    expect(await h.receive()).toMatchObject({ duplicate: false, aplicado: false, idSolicitudRetiro: 15, estadoOt: 'COMPLETADA' });
    expect(h.state.dispatches[0]).toMatchObject({ idOtG3: 930, estadoDespacho: 'ACEPTADA', cierreClave: 'baja:930', intentos: 0 });
    expect(h.state.requests).toHaveLength(1);
    expect(h.state.tickets).toHaveLength(1);
    expect(h.g3Calls.map(c => c.op)).toEqual(['read']);
    expect(h.state.services.find(s => s.idServicio === 62).estadoOperativo).toBe('Activo');
    expect(h.state.invoices).toEqual(invoices);
    expect(h.state.audits.find(a => a.accion === 'RECIBIR_CIERRE_BAJA_DESDE_TICKET_FSM')).toMatchObject({ idUsuario: null });
  });
  it('el cierre repetido es idempotente y un contenido diferente no reemplaza la evidencia', async () => {
    const h = await pending();
    h.g3Replies.push(orderRead('COMPLETADA'), orderRead('COMPLETADA'));
    await h.receive();
    expect(await h.receive()).toMatchObject({ duplicate: true });
    const before = structuredClone(h.state.dispatches[0]);
    await expect(h.receive({ equipos_retirados: [] })).rejects.toMatchObject({ response: { code: 'G3_CIERRE_TICKET_DISTINTO' } });
    expect(h.state.dispatches[0]).toEqual(before);
  });
  it.each([
    { id_empresa: 2 }, { id_ticket_externo: 88 },
    { cliente: { rut: '11111111-1', nombre: 'Otro QA' } },
  ])('rechaza otro cliente, empresa o ticket antes de consultar o escribir: %j', async over => {
    const h = await pending();
    const before = structuredClone(h.state.dispatches);
    await expect(h.receive(over)).rejects.toThrow();
    expect(h.readClosure).not.toHaveBeenCalled();
    expect(h.state.dispatches).toEqual(before);
  });
  it('un cierre aún no publicado responde 503 y deja la solicitud intacta para reintento', async () => {
    const h = await pending();
    h.readClosure.mockResolvedValue({ status: 404, body: null } as never);
    await expect(h.receive()).rejects.toMatchObject({ status: 503 });
    expect(h.state.dispatches[0].idOtG3).toBeNull();
  });
  it('una OT pendiente de aprobación no se vincula ni permite aplicar la baja', async () => {
    const h = await pending();
    h.g3Replies.push(orderRead('PENDIENTE_APROBACION'));
    await expect(h.receive()).rejects.toMatchObject({ status: 503 });
    expect(h.state.dispatches[0].idOtG3).toBeNull();
  });
  it('un aviso diferente del cierre consultado no modifica el vínculo', async () => {
    const h = await pending();
    h.readClosure.mockResolvedValue({ status: 200, body: { success: true, data: payload({ id_ot: 931, clave_idempotencia: 'baja:931' }) } } as never);
    await expect(h.receive()).rejects.toMatchObject({ status: 409 });
    expect(h.state.dispatches[0].idOtG3).toBeNull();
  });
  it('no sustituye una OT ya vinculada ni adopta una orden si hay un envío en curso', async () => {
    for (const patch of [{ idOtG3: 931, estadoDespacho: 'ACEPTADA' }, { estadoDespacho: 'ENVIANDO', intentos: 1 }]) {
      const h = await pending();
      Object.assign(h.state.dispatches[0], patch);
      await expect(h.receive()).rejects.toMatchObject({ status: 409 });
      expect(h.readClosure).not.toHaveBeenCalled();
    }
  });
  it('revierte vínculo y evidencia si falla la auditoría', async () => {
    const h = await pending();
    const before = structuredClone(h.state.dispatches);
    h.state.failAuditOn = 'RECIBIR_CIERRE_BAJA_DESDE_TICKET_FSM';
    h.g3Replies.push(orderRead('COMPLETADA'));
    await expect(h.receive()).rejects.toThrow('AUDIT_FAILED');
    expect(h.state.dispatches).toEqual(before);
  });
  it('aplica la baja por el finalizador existente y conserva la deuda y los otros servicios', async () => {
    const h = await pending();
    const invoices = structuredClone(h.state.invoices);
    h.g3Replies.push(orderRead('COMPLETADA'), orderRead('COMPLETADA'));
    await h.receive();
    await h.service.finalizeApprovedBySystem(15);
    expect(h.state.services.find(s => s.idServicio === 62).estadoOperativo).toBe('Baja');
    expect(h.state.services.find(s => s.idServicio === 61).estadoOperativo).toBe('Suspendido');
    expect(h.state.invoices).toEqual(invoices);
    expect(h.state.forbiddenWrites).toEqual([]);
  });
  it('recupera un aviso por GET autorizado sin requerir reenvío del webhook', async () => {
    const h = await pending();
    h.g3Replies.push(orderRead('COMPLETADA'));
    expect(await h.service.reconcileTicketClosure(15, 930, { ...comercial(), roles: ['Administrador'] })).toMatchObject({ processed: true });
    expect(h.readClosure).toHaveBeenCalledTimes(2);
  });
  it('una OT derivada aprobada no se cancela localmente por tener cero intentos de envío', async () => {
    const h = await pending();
    h.g3Replies.push(orderRead('COMPLETADA'));
    await h.receive();
    await expect(h.service.cancel(15, 'Solicitud QA de cancelación', comercial())).rejects.toMatchObject({ response: { code: 'WITHDRAWAL_CANCEL_TOO_LATE' } });
    expect(h.state.requests[0].estado).toBe('EN_GESTION');
    expect(h.state.dispatches[0].estadoDespacho).toBe('ACEPTADA');
    expect(h.g3Calls.map(c => c.op)).toEqual(['read']);
  });
});

describe('HTTP: el aviso de FSM pasa por el guard S2S y el ValidationPipe reales', () => {
  let app: INestApplication;
  const receive = jest.fn(async () => ({ received: true, processed: true, aplicado: false }));
  beforeAll(async () => {
    const key = { keyId: 'qa-ticket-fsm', group: 'G3', companies: [1], active: true,
      sha256: createHash('sha256').update('synthetic-ticket-key').digest('hex') };
    const mod = await Test.createTestingModule({ controllers: [G3CanonicalWebhookController], providers: [
      IntegrationApiKeyGuard,
      { provide: ConfigService, useValue: new ConfigService({ G8_INTEGRATION_API_KEYS: JSON.stringify([key]) }) },
      { provide: G3ClosureProcessor, useValue: { process: jest.fn() } },
      { provide: WithdrawalWorkflowService, useValue: { receiveTicketWithdrawalClosure: receive, completeReceivedWithdrawal: async (result: unknown) => result } },
    ] }).compile();
    app = mod.createNestApplication();
    app.useLogger(false); app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => receive.mockClear());
  const route = '/api/integraciones/fsm/ordenes/930/cierre';
  it('acepta el cuerpo real con IDs externos null y devuelve 200', async () => {
    await request(app.getHttpServer()).post(route).set('X-API-KEY', 'synthetic-ticket-key').send(payload()).expect(200);
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ idTicket: 77, idOt: 930 }));
  });
  it('rechaza credencial ausente antes de llamar al motor', async () => {
    await request(app.getHttpServer()).post(route).send(payload()).expect(401);
    expect(receive).not.toHaveBeenCalled();
  });
  it('rechaza otra empresa aunque el cuerpo sea válido', async () => {
    await request(app.getHttpServer()).post(route).set('X-API-KEY', 'synthetic-ticket-key').send(payload({ id_empresa: 2 })).expect(403);
    expect(receive).not.toHaveBeenCalled();
  });
  it.each([{ id_ticket_externo: 'TK-INVALID' }, { campo_ajeno: true }, { id_ot: 931 }])('rechaza cuerpo inválido o ruta distinta: %j', async over => {
    await request(app.getHttpServer()).post(route).set('X-API-KEY', 'synthetic-ticket-key').send(payload(over)).expect(400);
    expect(receive).not.toHaveBeenCalled();
  });
});

describe('Baja efectiva disparada por el aviso aprobado, sin temporizador', () => {
  it('aplica el servicio, conserva otros contratos pendientes y recalcula el cliente', async () => {
    const h = await pending();
    h.state.services = h.state.services.filter(s => s.idServicio !== 61);
    h.state.customers[0].estado = 'Activo';
    h.state.contracts.push({ idContrato: 21, idCliente: 33, idEmpresa: 1, estado: 'Firmado' },
      { idContrato: 22, idCliente: 33, idEmpresa: 1, estado: 'Pendiente firma contrato' });
    const invoices = structuredClone(h.state.invoices);
    h.g3Replies.push(orderRead('COMPLETADA'), orderRead('COMPLETADA'));
    const result = await h.service.completeReceivedWithdrawal(await h.receive());
    expect(result).toMatchObject({ aplicado: true, finalizacion: 'APLICADA' });
    expect(h.service.trackingEnabled()).toBe(false);
    expect(h.state.services[0]).toMatchObject({ idServicio: 62, estadoOperativo: 'Baja' });
    expect(h.state.contracts.find(c => c.idContrato === 20).estado).toBe('Baja');
    expect(h.state.contracts.find(c => c.idContrato === 21).estado).toBe('Firmado');
    expect(h.state.contracts.find(c => c.idContrato === 22).estado).toBe('Pendiente firma contrato');
    expect(h.state.customers[0].estado).toBe('Pendiente Instalacion');
    expect(h.state.prospects).toHaveLength(0);
    expect(h.state.invoices).toEqual(invoices);
    expect(h.state.audits.find(a => a.accion === 'APLICAR_BAJA_POR_RETIRO_VOLUNTARIO')?.valorNuevo.actor).toBe(WITHDRAWAL_WEBHOOK_ACTOR);
  });
  it('la última contratación retorna a Prospectos una vez, manteniendo la deuda y los documentos', async () => {
    const h = await pending();
    h.state.services = h.state.services.filter(s => s.idServicio !== 61);
    h.state.customers[0].estado = 'Activo';
    const before = structuredClone(h.state.invoices);
    h.g3Replies.push(orderRead('COMPLETADA'), orderRead('COMPLETADA'));
    await h.service.completeReceivedWithdrawal(await h.receive());
    expect(h.state.customers[0].estado).toBe('Baja');
    expect(h.state.prospects).toHaveLength(1);
    expect(h.state.prospects[0]).toMatchObject({ idCliente: 33, estadoPipeline: 'Perdido' });
    expect(h.state.invoices).toEqual(before);
    h.g3Replies.push(orderRead('COMPLETADA'));
    expect(await h.service.completeReceivedWithdrawal(await h.receive())).toMatchObject({ duplicate: true, yaAplicado: true, finalizacion: 'YA_APLICADA' });
    expect(h.state.prospects).toHaveLength(1);
    expect(h.state.forbiddenWrites).toEqual([]);
  });
  it('si el finalizador está deshabilitado lo informa sin aplicar cambios comerciales', async () => {
    const h = await pending();
    h.config.set('WITHDRAWAL_FINALIZE_ENABLED', 'false');
    h.g3Replies.push(orderRead('COMPLETADA'));
    expect(await h.service.completeReceivedWithdrawal(await h.receive())).toMatchObject({ aplicado: false, finalizacion: 'DESHABILITADA' });
    expect(h.state.services.find(s => s.idServicio === 62).estadoOperativo).toBe('Activo');
  });
  it('conserva la evidencia y responde 503 si la comprobación final falla; el reintento aplica una sola baja', async () => {
    const h = await pending();
    h.g3Replies.push(orderRead('COMPLETADA'), { status: 503, body: null });
    const stored = await h.receive();
    await expect(h.service.completeReceivedWithdrawal(stored)).rejects.toMatchObject({ status: 503 });
    expect(h.state.dispatches[0].cierreClave).toBe('baja:930');
    expect(h.state.services.find(s => s.idServicio === 62).estadoOperativo).toBe('Activo');
    h.g3Replies.push(orderRead('COMPLETADA'), orderRead('COMPLETADA'));
    expect(await h.service.completeReceivedWithdrawal(await h.receive())).toMatchObject({ aplicado: true });
    expect(h.state.audits.filter(a => a.accion === 'APLICAR_BAJA_POR_RETIRO_VOLUNTARIO')).toHaveLength(1);
  });
});
