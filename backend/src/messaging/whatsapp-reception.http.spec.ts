import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { MessagingConfig } from './messaging.config';
import { MessagingService } from './messaging.service';
import { MetaWebhookController } from './meta-webhook.controller';

const env = {
  WHATSAPP_PROVIDER:'meta', WHATSAPP_API_VERSION:'v99.0',
  WHATSAPP_COMPANIES: JSON.stringify([
    {idEmpresa:1, alias:'ONE', phoneNumberId:'11111', wabaId:'12345', templates:{}},
    {idEmpresa:2, alias:'TWO', phoneNumberId:'22222', wabaId:'12345', templates:{}},
    {idEmpresa:3, alias:'THREE', phoneNumberId:'33333', wabaId:'67890', templates:{}},
  ]),
  WHATSAPP_ONE_ACCESS_TOKEN:'', WHATSAPP_ONE_APP_SECRET:'APP_A', WHATSAPP_ONE_VERIFY_TOKEN:'VERIFY',
  WHATSAPP_TWO_ACCESS_TOKEN:'TEST', WHATSAPP_TWO_APP_SECRET:'APP_A', WHATSAPP_TWO_VERIFY_TOKEN:'VERIFY',
  WHATSAPP_THREE_ACCESS_TOKEN:'TEST', WHATSAPP_THREE_APP_SECRET:'APP_B', WHATSAPP_THREE_VERIFY_TOKEN:'VERIFY_B',
  WHATSAPP_INBOUND_COMPANIES:'[1,3]', WHATSAPP_OUTBOUND_PAUSED_COMPANIES:'[1]',
};
const config = new MessagingConfig(new ConfigService(env));
const incoming = {id:'wamid.QA1',timestamp:'1700000000',from:'56900000000',type:'text',text:{body:'PRIVATE_TEST_TEXT'}};
function envelope(phone='11111', message:unknown=incoming, waba='12345') {
  return {id:waba, changes:[{field:'messages',value:{messaging_product:'whatsapp',
    metadata:{phone_number_id:phone}, messages:[message], statuses:[{id:'wamid.QA2',status:'read'}]}}]};
}

describe('SC-290 · recepción por empresa',()=>{
  let app:INestApplication;
  const recordReceipts=jest.fn(),acceptStatus=jest.fn();
  beforeAll(async()=>{
    const module=await Test.createTestingModule({controllers:[MetaWebhookController],providers:[
      {provide:MessagingService,useValue:{config,recordReceipts,acceptStatus}},
    ]}).compile();
    app=module.createNestApplication({rawBody:true});
    await app.init();
  });
  afterAll(async()=>{await app.close();});
  beforeEach(()=>jest.clearAllMocks());
  const send=(entry:unknown[],secret='APP_A')=>{
    const raw=JSON.stringify({object:'whatsapp_business_account',entry});
    const signature='sha256='+createHmac('sha256',secret).update(raw).digest('hex');
    return request(app.getHttpServer()).post('/webhooks/whatsapp').set('X-Hub-Signature-256',signature)
      .set('Content-Type','application/json').send(raw);
  };
  it('verifica la suscripción y recibe sin token de envío si la salida está pausada',async()=>{
    await request(app.getHttpServer()).get('/webhooks/whatsapp')
      .query({'hub.mode':'subscribe','hub.challenge':'7654321','hub.verify_token':'VERIFY'}).expect(200,'7654321');
    await send([envelope()]).expect(200);
    expect(recordReceipts).toHaveBeenCalledTimes(1);
    expect(()=>config.outboundToken(config.company(1)!)).toThrow('WHATSAPP_OUTBOUND_PAUSED');
    expect(config.outboundToken(config.company(2)!)).toBe('TEST');
  });
  it.each([{WHATSAPP_ONE_VERIFY_TOKEN:''},{WHATSAPP_ONE_APP_SECRET:''},
    {WHATSAPP_OUTBOUND_PAUSED_COMPANIES:'[]'},{WHATSAPP_TWO_ACCESS_TOKEN:''}])(
    'rechaza al iniciar si faltan las credenciales del webhook o de una empresa con envío habilitado',override=>{
      expect(()=>new MessagingConfig(new ConfigService({...env,...override}))).toThrow('WHATSAPP_CREDENTIALS_MISSING');
    });
  it('solo entrega el identificador, tipo y empresa a la capa de registro',async()=>{
    await send([envelope(),envelope('22222')]).expect(200,{received:true});
    expect(recordReceipts).toHaveBeenCalledWith([{idEmpresa:1,messageId:incoming.id,type:'text'}]);
    expect(acceptStatus).toHaveBeenCalledTimes(2);
    expect(acceptStatus).toHaveBeenCalledWith(2,'wamid.QA2','read',undefined);
  });
  it('rechaza lotes mixtos antes de escribir y exige la firma de la aplicación correcta',async()=>{
    await send([envelope(),envelope('99999')]).expect(403);
    await send([envelope('11111',incoming,'67890')]).expect(403);
    await send([envelope('33333',incoming,'67890')]).expect(403);
    await send([envelope()],'VERIFY').expect(401);
    expect(recordReceipts).not.toHaveBeenCalled();
    expect(acceptStatus).not.toHaveBeenCalled();
    await send([envelope('33333',incoming,'67890')],'APP_B').expect(200);
    expect(recordReceipts).toHaveBeenCalledWith([{idEmpresa:3,messageId:incoming.id,type:'text'}]);
  });
  it.each([null,{...incoming,id:'invalid'},{...incoming,timestamp:'NaN'},{...incoming,from:'invalid'},
    {...incoming,text:null},{...incoming,type:'TEXT\r\n'}])('no acepta un mensaje inválido',async message=>{
    await send([envelope(),envelope('11111',message)]).expect(400);
    expect(recordReceipts).not.toHaveBeenCalled();
    expect(acceptStatus).not.toHaveBeenCalled();
  });
  it('guarda solo la huella y pide reentrega si falla la escritura',async()=>{
    const db={$executeRaw:jest.fn().mockRejectedValueOnce(new Error('PRIVATE_ERROR')).mockResolvedValue(1)};
    const service=new MessagingService(db as never,config);
    const batch=[{idEmpresa:1,messageId:incoming.id,type:'document'}];
    await expect(service.recordReceipts(batch)).rejects.toThrow('WHATSAPP_RECEPTION_UNAVAILABLE');
    await service.recordReceipts(batch);
    expect(JSON.stringify(db.$executeRaw.mock.calls)).not.toContain(incoming.id);
    await expect(service.recordReceipts([{...batch[0],idEmpresa:2}])).rejects.toThrow('WHATSAPP_COMPANY_NOT_ENABLED');
    expect(db.$executeRaw).toHaveBeenCalledTimes(2);
  });
  it('la pausa impide reclamar mensajes anteriores y rechaza encolar nuevos envíos',async()=>{
    const row={idEmpresa:1,proveedor:'meta',estadoEnvio:'PENDIENTE',intentos:0};
    const logNotificacion={findUnique:jest.fn().mockResolvedValue(row),updateMany:jest.fn()};
    const service=new MessagingService({logNotificacion} as never,config);
    await service.dispatch(1n);
    expect(logNotificacion.updateMany).not.toHaveBeenCalled();
    await expect(service.enqueue({} as never,{idEmpresa:1} as never,1)).rejects.toThrow('WHATSAPP_CONFIGURATION_OR_INPUT_INVALID');
  });
  it.each(['[4]','[1,1]','["1"]','null','true','invalid'])('comprueba la lista %s al iniciar',value=>{
    for (const key of ['WHATSAPP_INBOUND_COMPANIES','WHATSAPP_OUTBOUND_PAUSED_COMPANIES']) {
      expect(()=>new MessagingConfig(new ConfigService({...env,[key]:value}))).toThrow('WHATSAPP_CONFIGURATION_INVALID');
    }
  });
});
