'use strict';
require('./qa-loopback-only.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { ConfigService } = require('@nestjs/config');
const { createCluster, verifyDatabase } = require('./g8-morosidad-qa-isolation.cjs');
const { MessagingConfig } = require('../backend/dist/messaging/messaging.config');
const { MessagingService } = require('../backend/dist/messaging/messaging.service');
const { MetaWebhookController } = require('../backend/dist/messaging/meta-webhook.controller');

let cluster, db, peer;
async function main() {
  cluster = await createCluster();
  const options = { datasources:{db:{url:cluster.capability.url}} };
  db = new PrismaClient(options);
  peer = new PrismaClient(options);
  await verifyDatabase(db,cluster.capability);
  await verifyDatabase(peer,cluster.capability);
  const sql = cluster.sql;
  assert.equal(sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'").trim(),'0');
  const file = relative => sql(fs.readFileSync(path.join(__dirname,'../db',relative),'utf8'));
  file('global/init-global.sql');
  file('g8/migrations/007_whatsapp_reception.sql');
  sql('CREATE ROLE g8_app NOLOGIN; GRANT USAGE ON SCHEMA public TO g8_app; GRANT SELECT ON public.log_notificacion TO g8_app;');
  file('g8/migrations/007_whatsapp_reception.grants.sql');
  const companies = [];
  const env = { WHATSAPP_PROVIDER:'meta',WHATSAPP_API_VERSION:'v99.0' };
  for (const [alias,phoneNumberId] of [['ONE','11111'],['TWO','22222']]) {
    const {idEmpresa} = await db.empresa.create({data:{nombre:'SC290 QA '+alias}});
    companies.push({idEmpresa,alias,phoneNumberId,wabaId:'12345',templates:{}});
    env['WHATSAPP_'+alias+'_ACCESS_TOKEN']='';
    for (const suffix of ['APP_SECRET','VERIFY_TOKEN']) env['WHATSAPP_'+alias+'_'+suffix]='QA_'+suffix;
  }
  env.WHATSAPP_COMPANIES=JSON.stringify(companies);
  env.WHATSAPP_INBOUND_COMPANIES=env.WHATSAPP_OUTBOUND_PAUSED_COMPANIES=JSON.stringify(companies.map(c=>c.idEmpresa));
  const config = new MessagingConfig(new ConfigService(env));
  const endpoints=[];
  for(const client of [db,peer]) {
    await client.$executeRawUnsafe('SET ROLE g8_app');
    assert.equal((await client.$queryRaw`SELECT current_user AS role`)[0].role,'g8_app');
    const service = new MessagingService(client,config);
    try { await service.onModuleInit(); } finally { service.onModuleDestroy(); }
    endpoints.push(new MetaWebhookController(service));
  }
  function send(controller,phone_number_id,type='text') {
    const rawBody=Buffer.from(JSON.stringify({object:'whatsapp_business_account',entry:[{id:'12345',changes:[{
      field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id},messages:[{
        id:'wamid.TEST_'+type,from:'56900000000',timestamp:'1700000000',type,text:{body:'QA_PRIVATE'},
      }]},
    }]}]}));
    return controller.receive('sha256='+createHmac('sha256','QA_APP_SECRET').update(rawBody).digest('hex'),{rawBody});
  }
  await Promise.all(endpoints.map(c=>send(c,'11111')));
  await send(endpoints[0],'11111');
  assert.equal(sql('SELECT count(*) FROM g8_whatsapp.recepcion').trim(),'1');
  console.log('PASS two CRM instances, one persistent receipt on retry');
  await send(endpoints[1],'22222');
  await send(endpoints[1],'11111','image');
  await send(endpoints[1],'22222','document');
  await assert.rejects(send(endpoints[0],'99999'),err=>err.getStatus()===403);
  assert.equal(sql('SELECT count(DISTINCT huella) FROM g8_whatsapp.recepcion').trim(),'4');
  assert.equal(sql('SELECT count(*) FROM g8_whatsapp.recepcion GROUP BY id_empresa').trim().replace(/\r/g,''),'2\n2');
  const data=sql('SELECT row_to_json(r) FROM g8_whatsapp.recepcion r');
  assert.doesNotMatch(data,/QA_PRIVATE|wamid|56900000000/);
  assert.equal(sql('SELECT count(*) FROM public.log_notificacion').trim(),'0');
  assert.equal(sql('SELECT count(*) FROM public.pago').trim(),'0');
  console.log('PASS company isolation, unknown line, minimal storage, no sends or payments');
  sql('REVOKE INSERT ON g8_whatsapp.recepcion FROM g8_app');
  await assert.rejects(send(endpoints[0],'11111'),err=>err.getStatus()===503);
  console.log('PASS failure to persist requests redelivery');
}
main().catch(e=>{ console.error(e.message); process.exitCode=1; }).finally(async()=>{
  try { await Promise.all([db?.$disconnect(),peer?.$disconnect()]); } finally {cluster?.stop();}
});
