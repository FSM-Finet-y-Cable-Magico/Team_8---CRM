import { BadRequestException, Controller, ForbiddenException, Get, Headers, HttpCode, Post, Query, RawBodyRequest, Req, Res, UnauthorizedException } from '@nestjs/common';
import { Request,Response } from 'express';
import { createHash,createHmac,timingSafeEqual } from 'node:crypto';
import { MessagingService } from './messaging.service';

function equalSecret(a:string,b:string) {
  return timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());
}
type Status = {id:string;status:string;errors?:Array<{code?:number}>};
type Incoming = {id?:string; type?:string; from?:string; timestamp?:string; text?:{body?:string}};
type Envelope={object?:string;entry?:Array<{id?:string;changes?:Array<{field?:string;value?:{
  messaging_product?:string; metadata?:{phone_number_id?:string}; statuses?:Status[]; messages?:Incoming[];
}}>} >};

function receipt(idEmpresa:number, message:Incoming) {
  if (typeof message?.id !== 'string' || !/^wamid\.[A-Za-z0-9_+/=-]{1,500}$/.test(message.id)
      || typeof message.from !== 'string' || !/^[1-9]\d{7,14}$/.test(message.from)
      || typeof message.timestamp !== 'string' || !/^[1-9]\d{0,10}$/.test(message.timestamp)
      || typeof message.type !== 'string' || !/^[a-z_]{1,48}$/.test(message.type)
      || (message.type === 'text' && typeof message.text?.body !== 'string')) {
    throw new BadRequestException('WEBHOOK_MESSAGE_INVALID');
  }
  return {idEmpresa, messageId:message.id, type:message.type};
}

@Controller('webhooks/whatsapp')
export class MetaWebhookController {
  constructor(private readonly messaging:MessagingService) {}
  private companies() {
    if(this.messaging.config.mode!=='meta')throw new UnauthorizedException('WEBHOOK_NOT_CONFIGURED');
    return this.messaging.config.companies;
  }
  @Get()
  verify(@Query() query:Record<string,string>,@Res() res:Response) {
    const companies=this.companies();
    if(query['hub.mode']!=='subscribe' || typeof query['hub.verify_token']!=='string' ||
      !companies.some(c=>equalSecret(query['hub.verify_token'],this.messaging.config.webhookCredentials(c).verifyToken)) ||
      typeof query['hub.challenge']!=='string' || !/^\d{1,100}$/.test(query['hub.challenge']))throw new UnauthorizedException('WEBHOOK_VERIFICATION_FAILED');
    res.type('text/plain').send(query['hub.challenge']);
  }
  @Post() @HttpCode(200)
  async receive(@Headers('x-hub-signature-256') signature:string,@Req() req:RawBodyRequest<Request>) {
    const companies=this.companies();
    if(!req.rawBody || !/^sha256=[a-f0-9]{64}$/.test(signature ?? '')) {
      throw new UnauthorizedException('WEBHOOK_SIGNATURE_INVALID');
    }
    const signed=companies.filter(c=>timingSafeEqual(createHmac('sha256',this.messaging.config.webhookCredentials(c).appSecret)
      .update(req.rawBody!).digest(),Buffer.from(signature.slice(7),'hex')));
    if(!signed.length)throw new UnauthorizedException('WEBHOOK_SIGNATURE_INVALID');
    let body:Envelope;
    try {body=JSON.parse(req.rawBody.toString('utf8'));}catch{throw new BadRequestException('WEBHOOK_BODY_INVALID');}
    if(body?.object!=='whatsapp_business_account' || !Array.isArray(body.entry))throw new BadRequestException('WEBHOOK_BODY_INVALID');
    const receipts: ReturnType<typeof receipt>[] = [];
    const statuses: Array<{idEmpresa:number; status:Status}> = [];
    const strict = this.messaging.config.inbound.size > 0;
    if (!body.entry.length) throw new BadRequestException('WEBHOOK_BODY_INVALID');
    // Validate routing for the entire batch before persisting any side effects.
    for(const entry of body.entry) {
      if(!Array.isArray(entry?.changes) || !entry.changes.length) throw new BadRequestException('WEBHOOK_BODY_INVALID');
      for(const change of entry.changes) {
        if (change?.field !== 'messages') continue;
        const value = change.value;
        const company = signed.find(c=>c.wabaId===entry.id && c.phoneNumberId===value?.metadata?.phone_number_id);
        if (!company) {
          if (strict) throw new ForbiddenException('WEBHOOK_LINE_NOT_AUTHORIZED');
          continue;
        }
        if (!value || (value.messaging_product !== undefined && value.messaging_product !== 'whatsapp') ||
            (value.statuses !== undefined && !Array.isArray(value.statuses)) ||
            (value.messages !== undefined && !Array.isArray(value.messages))) throw new BadRequestException('WEBHOOK_BODY_INVALID');
        if (this.messaging.config.inbound.has(company.idEmpresa) && value.messages !== undefined) {
          if (value.messaging_product !== 'whatsapp' || !value.messages.length) throw new BadRequestException('WEBHOOK_BODY_INVALID');
          for (const message of value.messages) receipts.push(receipt(company.idEmpresa, message));
        }
        for (const status of value.statuses ?? []) {
          if (typeof status?.id !== 'string' || typeof status.status !== 'string' ||
              (strict && (!/^wamid\.[A-Za-z0-9_+/=-]{1,500}$/.test(status.id) ||
                !['sent','delivered','read','failed'].includes(status.status)))) throw new BadRequestException('WEBHOOK_STATUS_INVALID');
          statuses.push({idEmpresa:company.idEmpresa,status});
        }
      }
    }
    if (receipts.length) await this.messaging.recordReceipts(receipts);
    for (const {idEmpresa,status} of statuses) {
      await this.messaging.acceptStatus(idEmpresa,status.id,status.status,status.errors?.[0]?.code);
    }
    return {received:true};
  }
}
