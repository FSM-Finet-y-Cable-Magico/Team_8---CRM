import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, TaxPaymentJob } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { portalReceipt } from '../billing/portal-receipt';
import { AuthUser } from '../common/auth.types';
import { todayDateOnly } from '../common/date-rules';
import { hasRole, isAdministrator } from '../common/roles';
import { MailDeliveryError, validSmtpAddress } from '../mail/smtp.config';
import { TAX_DOCUMENT_DELIVERY, TaxDocumentDeliveryPort } from '../mail/tax-document-delivery.port';
import { PrismaService } from '../prisma/prisma.service';
import { validateRut } from '../rut/rut.util';
import { BuiltTaxDocument, buildInvoiceDocument, buildReceiptDocument, matchesIssuedFolio } from './facturacion-cl-document-builder';
import { FacturacionClArtifactsClient } from './facturacion-cl-artifacts.client';
import { FacturacionClPaymentConfig, PAYMENT_TAX_POLICY, PaymentTaxProfile } from './facturacion-cl-payment.config';
import { FacturacionClDispatcher } from './facturacion-cl-sandbox-dispatcher';
import { PrismaTaxIntentStore } from './prisma-tax-intent.store';
import { TaxEmissionIntentService, TaxIntentInput } from './tax-emission-intent.service';
import { PaymentTaxContext, TaxDocumentIssuer, TaxDocumentIssuerReadiness, TaxDocumentIssuerState } from './tax-document-issuer.types';

import { canDispatchWebpay, pilotCompanies, pilotRules, WEBPAY_POLICY, webpayMode } from './webpay-pilot';
import { readWebpayLink } from './webpay-coverage';

const MAX_EMAIL_ATTEMPTS = 3;

@Injectable()
export class FacturacionClIssuer implements TaxDocumentIssuer, OnModuleInit, OnModuleDestroy {
  private databaseReady = false;
  private productionDatabaseReady = false;
  private timer?: ReturnType<typeof setInterval>;
  private draining = false;
  readonly store: PrismaTaxIntentStore;
  readonly intents: TaxEmissionIntentService;
  readonly artifacts: FacturacionClArtifactsClient;

  constructor(private readonly prisma: PrismaService, private readonly config: FacturacionClPaymentConfig,
    @Inject(TAX_DOCUMENT_DELIVERY) private readonly mail: TaxDocumentDeliveryPort, private readonly audit: AuditService) {
    this.store = new PrismaTaxIntentStore(prisma);
    const snapshot = config.base.snapshot();
    const companies = snapshot.companies.filter(c => c.environment === 'sandbox' || snapshot.productionEnabled)
      .map(c => ({ idEmpresa:c.idEmpresa, enabled:c.enabled, environment:c.environment }));
    const options = { enabled: snapshot.enabled, productionEnabled: snapshot.productionEnabled, companies,
      credentials:async (id:number) => config.credentials(id) };
    const contracts = config.profiles.flatMap(p => {
      const company = companies.find(c => c.idEmpresa === p.idEmpresa);
      return company ? [{idEmpresa:p.idEmpresa, approved:true, environment:company.environment,
        policyVersion:PAYMENT_TAX_POLICY, allowedDteTypes:[p.receipt.tipoDte, ...(p.invoice ? [p.invoice.tipoDte] : [])]}] : [];
    });
    this.intents = new TaxEmissionIntentService(this.store, new FacturacionClDispatcher(options,this.store,contracts,snapshot.enabled));
    this.artifacts = new FacturacionClArtifactsClient(options);
  }

  async onModuleInit() {
    const companies = pilotCompanies();
    pilotRules(); // Reject invalid policy settings before starting the worker.
    if (Object.keys(companies).length) {
      const [probe] = await this.prisma.$queryRaw<{ready:boolean}[]>`
        SELECT has_table_privilege(current_user, 'g8_webpay.evento', 'SELECT')
          AND has_table_privilege(current_user, 'g8_webpay.evento', 'INSERT')
          AND has_schema_privilege(current_user,'g8_webpay','USAGE') AS ready`;
      if (!probe?.ready) throw new Error('WEBPAY_MIGRATION_OR_GRANTS_REQUIRED');
    }
    const rows = await this.prisma.$queryRaw<Array<{ ready:boolean; productionReady?:boolean }>>`SELECT
      NOT EXISTS (SELECT 1 FROM (VALUES
        ('tax_payment_job','id_trabajo'),('tax_payment_job','id_empresa'),('tax_payment_job','id_factura'),('tax_payment_job','id_pago'),
        ('tax_payment_job','id_cliente'),('tax_payment_job','monto'),('tax_payment_job','ambiente'),('tax_payment_job','policy_version'),
        ('tax_payment_job','profile_hash'),('tax_payment_job','documento'),('tax_payment_job','tipo_dte'),('tax_payment_job','formato'),
        ('tax_payment_job','folio_esperado'),('tax_payment_job','email'),('tax_payment_job','nombre_cliente'),('tax_payment_job','estado'),
        ('tax_payment_job','ultimo_error'),('tax_payment_job','fecha_creacion'),
        ('tax_emission_intent','id_intencion'),('tax_emission_intent','id_empresa'),('tax_emission_intent','id_factura'),('tax_emission_intent','id_pago'),
        ('tax_emission_intent','business_key'),('tax_emission_intent','policy_version'),('tax_emission_intent','ambiente'),('tax_emission_intent','proveedor'),
        ('tax_emission_intent','tipo_dte'),('tax_emission_intent','formato'),('tax_emission_intent','fingerprint'),('tax_emission_intent','folio_esperado'),
        ('tax_emission_intent','estado'),('tax_emission_intent','intentos'),('tax_emission_intent','claim_id'),('tax_emission_intent','folio'),
        ('tax_emission_intent','ultimo_error'),('tax_emission_intent','fecha_creacion'),('tax_emission_intent','fecha_inicio'),
        ('tax_emission_intent','fecha_envio'),('tax_emission_intent','fecha_actualizacion'),('tax_emission_intent','artefacto_url'),
        ('tax_emission_intent','artefacto_estado'),('tax_emission_intent','email_estado'),('tax_emission_intent','fecha_email_inicio'),
        ('tax_emission_intent','email_intentos'),('tax_emission_intent','fecha_proximo_email'),('tax_emission_intent','ultimo_error_email')
      ) AS required(table_name,column_name) LEFT JOIN information_schema.columns c
      ON c.table_schema='public' AND c.table_name=required.table_name AND c.column_name=required.column_name
      WHERE c.column_name IS NULL)
      AND EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        WHERE n.nspname='public' AND t.relname='tax_emission_intent' AND c.conname='tax_intent_email_check'
          AND position('SIMULADO' in pg_get_constraintdef(c.oid)) > 0) AS ready,
      EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        WHERE n.nspname='public' AND t.relname='tax_payment_job' AND c.conname='tax_job_environment_check'
          AND c.convalidated AND position('production' in pg_get_constraintdef(c.oid)) > 0
          AND position('sandbox' in pg_get_constraintdef(c.oid)) > 0)
      AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_namespace n ON n.oid=x.relnamespace
        WHERE n.nspname='public' AND x.relname='tax_job_reserved_folio_key' AND i.indisunique AND i.indisvalid
          AND i.indnkeyatts=4 AND pg_get_indexdef(i.indexrelid,1,true)='id_empresa'
          AND pg_get_indexdef(i.indexrelid,2,true)='ambiente' AND pg_get_indexdef(i.indexrelid,3,true)='tipo_dte'
          AND pg_get_indexdef(i.indexrelid,4,true)='folio_esperado') AS "productionReady" `;
    this.databaseReady = rows[0]?.ready === true;
    this.productionDatabaseReady = rows[0]?.productionReady === true;
    if (!this.config.base.snapshot().enabled) return;
    if (!this.databaseReady) throw new Error('FACTURACION_CL_MIGRATION_REQUIRED');
    if (this.config.base.snapshot().companies.some(c => c.enabled && c.environment === 'production')) {
      if (!this.config.base.snapshot().productionEnabled) throw new Error('FACTURACION_CL_PRODUCTION_NOT_CERTIFIED');
      if (!this.productionDatabaseReady) throw new Error('FACTURACION_CL_PRODUCTION_MIGRATION_REQUIRED');
    }
    this.timer = setInterval(() => { void this.drain().catch(() => undefined); }, 15000);
    this.timer.unref();
    // No provider call during startup: recovery runs only from persisted pending work.
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  readinessSummary() {
    const snapshot=this.config.base.snapshot();
    const companies=snapshot.companies.filter(c=>c.enabled).map(c=>({idEmpresa:c.idEmpresa,state:this.getReadiness(c.idEmpresa).state}));
    return {enabled:snapshot.enabled,ready:!snapshot.enabled || companies.length>0 && companies.every(c=>['READY_SANDBOX','READY_PRODUCTION'].includes(c.state)),companies};
  }

  getReadiness(idEmpresa:number): TaxDocumentIssuerReadiness {
    const snapshot = this.config.base.snapshot(), company = snapshot.companies.find(c => c.idEmpresa === idEmpresa);
    let state:TaxDocumentIssuerState = company?.environment === 'production' ? 'READY_PRODUCTION' : 'READY_SANDBOX';
    if (!snapshot.valid) state='CONFIGURATION_INVALID';
    else if (!snapshot.enabled) state='DISABLED';
    else if (!company) state='COMPANY_NOT_CONFIGURED';
    else if (!company.enabled) state='COMPANY_DISABLED';
    else if (company.environment === 'production' && !snapshot.productionEnabled) state='PRODUCTION_NOT_CERTIFIED';
    else if (!this.config.profile(idEmpresa)) state='PENDIENTE_CONTRATO_FACTURACION_CL';
    else if (!this.databaseReady || company.environment === 'production' && !this.productionDatabaseReady) state='MIGRATION_REQUIRED';
    else { try { this.config.credentials(idEmpresa); } catch { state='CREDENTIALS_MISSING'; } }
    return { provider:'FACTURACION_CL', idEmpresa, companyAlias:company?.alias ?? null,
      environment:company?.environment ?? null, state, canIssue:['READY_SANDBOX','READY_PRODUCTION'].includes(state), canRetry:false };
  }

  /** Called inside the payment transaction: local writes only, no auth/HTTP/SMTP. */
  async enqueuePayment(tx:Prisma.TransactionClient, input:PaymentTaxContext) {
    const snapshot = this.config.base.snapshot();
    const company = snapshot.companies.find(c => c.idEmpresa === input.idEmpresa);
    if (!snapshot.enabled || !company?.enabled || company.environment === 'production' && !snapshot.productionEnabled) return;
    if (input.webpaySandbox && (company.environment !== 'sandbox' || !canDispatchWebpay(input.idEmpresa)
      || input.tipoDocumento?.trim().toUpperCase() !== 'BOLETA')) throw new Error('WEBPAY_SANDBOX_REQUIRED');
    const profile = this.config.profile(input.idEmpresa);
    let document:BuiltTaxDocument | undefined; let code:string | null = null;
    try {
      if (!profile) throw new Error('FISCAL_PROFILE_MISSING');
      if (company.environment === 'production' && !validateRut(profile.issuerRut).valid) throw new Error('FISCAL_IDENTITY_INVALID');
      if (input.folioExterno || await tx.documentoTributarioExterno.count({ where:{ idEmpresa:input.idEmpresa,idFactura:input.idFactura,estado:'REGISTRADO' } })) {
        throw new Error('EXISTING_TAX_DOCUMENT_REVIEW_REQUIRED');
      }
      document = await this.buildPaymentDocument(tx,input,profile,company.environment);
    } catch (error) {
      const candidate = (error as Error)?.message;
      const known = ['FISCAL_PROFILE_MISSING','EXISTING_TAX_DOCUMENT_REVIEW_REQUIRED','FISCAL_FOLIOS_REQUIRED','FISCAL_ROUNDING_REQUIRED','FISCAL_IDENTITY_INVALID','DOCUMENT_TYPE_UNSUPPORTED','FISCAL_DATA_INVALID','DTE_INPUT_INVALID_OR_UNSUPPORTED'];
      if (!known.includes(candidate)) throw error; // DB failure cannot be disguised as invalid fiscal data.
      code = candidate === 'DTE_INPUT_INVALID_OR_UNSUPPORTED' ? 'FISCAL_DATA_INVALID' : candidate;
    }
    await tx.taxPaymentJob.create({ data:{ idEmpresa:input.idEmpresa,idFactura:input.idFactura,idPago:input.idPago,idCliente:input.idCliente,
      monto:input.monto, ambiente:company.environment, policyVersion:input.webpaySandbox ? WEBPAY_POLICY : PAYMENT_TAX_POLICY,
      profileHash:profile ? this.config.profileHash(profile) : '0'.repeat(64),
      documento:document?.bytes, tipoDte:document?.tipoDte, formato:document?.formato, folioEsperado:document?.folio,
      email:input.receiver.email, nombreCliente:input.receiver.name, estado:document ? 'PENDIENTE' : 'DATOS_REQUERIDOS', ultimoError:code } });
  }

  private async buildPaymentDocument(tx:Prisma.TransactionClient, input:PaymentTaxContext, profile:PaymentTaxProfile, environment:'sandbox' | 'production') {
    const receiverRut = validateRut(input.receiver.rut);
    if (!receiverRut.valid) throw new Error('FISCAL_IDENTITY_INVALID');
    const receiver = { ...input.receiver, rut:receiverRut.normalized! };
    const paid = new Prisma.Decimal(input.monto);
    if (!paid.isInteger() || paid.lte(0)) throw new Error('FISCAL_ROUNDING_REQUIRED');
    const total = paid.toFixed(0), issueDate=todayDateOnly();
    const family = input.tipoDocumento?.trim().toUpperCase() || profile.defaultDocumentType;
    const description = `Pago CRM ${input.idPago} - documento de cobro ${input.idFactura}`;
    if (family === 'BOLETA') {
      if (!Number.isInteger(input.periodoMes) || input.periodoMes < 1 || input.periodoMes > 12 || !Number.isInteger(input.periodoAnio) || input.periodoAnio < 2000 || input.periodoAnio > 9999) throw new Error('FISCAL_DATA_INVALID');
      const periodFrom = `${input.periodoAnio}-${String(input.periodoMes).padStart(2,'0')}-01`;
      const periodTo = new Date(Date.UTC(input.periodoAnio,input.periodoMes,0)).toISOString().slice(0,10);
      return buildReceiptDocument({ ...profile.receipt, folio:'0', folioMode:'provider_auto', issueDate, receiver,
        items:[{ description,quantity:'1',unitPrice:total,amount:total }], total,
        ...(profile.receipt.serviceIndicator !== 3 ? { periodFrom,periodTo,dueDate:input.fechaLimitePago.toISOString().slice(0,10) } : {}) });
    }
    if (family !== 'FACTURA') throw new Error('DOCUMENT_TYPE_UNSUPPORTED');
    if (!profile.invoice) throw new Error('FISCAL_FOLIOS_REQUIRED');
    const invoice = profile.invoice;
    // Only an explicitly authorized, exclusively reserved local folio range is used.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${input.idEmpresa},${invoice.tipoDte})`;
    const used = await tx.$queryRaw<Array<{ maximum:bigint | null }>>`SELECT MAX(folio_esperado::BIGINT) AS maximum
      FROM tax_payment_job WHERE id_empresa=${input.idEmpresa} AND ambiente=${environment} AND tipo_dte=${invoice.tipoDte} AND folio_esperado <> '0'`;
    const start=BigInt(invoice.folioFrom), next=used[0]?.maximum === null || !used[0] ? start : (BigInt(used[0].maximum!) + 1n > start ? BigInt(used[0].maximum!) + 1n : start);
    if (next > BigInt(invoice.folioTo)) throw new Error('FISCAL_FOLIOS_REQUIRED');
    const divisor = new Prisma.Decimal(100).plus(invoice.vatRate || 0);
    const net = invoice.tipoDte === 33 ? paid.mul(100).div(divisor) : new Prisma.Decimal(0);
    if (!net.isInteger()) throw new Error('FISCAL_ROUNDING_REQUIRED');
    const itemAmount=invoice.tipoDte === 33 ? net.toFixed(0) : total;
    return buildInvoiceDocument({ tipoDte:invoice.tipoDte,folio:String(next),issueDate,receiver,issuerRut:profile.issuerRut,paymentForm:1,
      net:net.toFixed(0),exempt:invoice.tipoDte === 34 ? total : '0',vat:invoice.tipoDte === 33 ? paid.minus(net).toFixed(0) : '0',
      ...(invoice.vatRate ? { vatRate:invoice.vatRate } : {}),total,items:[{description,quantity:'1',unitPrice:itemAmount,amount:itemAmount}] });
  }

  private intentInput(job:TaxPaymentJob): TaxIntentInput {
    if (!job.documento || !job.tipoDte || !job.formato || !job.folioEsperado) throw new Error('TAX_JOB_DOCUMENT_MISSING');
    return { idEmpresa:job.idEmpresa,idFactura:job.idFactura,idPago:job.idPago,businessKey:`PAYMENT:${job.idPago}`,
      policyVersion:job.policyVersion,ambiente:job.ambiente as 'sandbox' | 'production',document:{ bytes:Buffer.from(job.documento),
        tipoDte:job.tipoDte as BuiltTaxDocument['tipoDte'],formato:job.formato as 1|2,folio:job.folioEsperado,
        ...(job.folioEsperado==='0' ? { folioMode:'provider_auto' as const } : {}) } };
  }

  /** Runs after commit; never changes Pago/Factura or retries a processing request. */
  async processPayment(idPago:number, explicitRetry=false) {
    if (!this.config.base.snapshot().enabled || !this.databaseReady) return { state:'DISABLED' };
    const job=await this.prisma.taxPaymentJob.findUnique({ where:{idPago} });
    if (!job) return { state:'NOT_QUEUED' };
    if (job.policyVersion === WEBPAY_POLICY && (job.ambiente !== 'sandbox' || !canDispatchWebpay(job.idEmpresa))) {
      return { state: 'DISABLED' };
    }
    if (job.ambiente !== this.environment(job.idEmpresa)) return {state:'DATOS_REQUERIDOS',code:'ENVIRONMENT_CHANGED'};
    if (job.estado==='DATOS_REQUERIDOS') return { state:job.estado,code:job.ultimoError };
    const profile=this.config.profile(job.idEmpresa);
    if (!profile || this.config.profileHash(profile)!==job.profileHash) {
      await this.prisma.taxPaymentJob.update({where:{idPago},data:{estado:'DATOS_REQUERIDOS',ultimoError:'CONFIGURATION_CHANGED'}});
      return { state:'DATOS_REQUERIDOS',code:'CONFIGURATION_CHANGED' };
    }
    if (!this.getReadiness(job.idEmpresa).canIssue) return {state:this.getReadiness(job.idEmpresa).state};
    const existing=await this.prisma.taxEmissionIntent.findUnique({ where:{idEmpresa_ambiente_businessKey:{ idEmpresa:job.idEmpresa,ambiente:job.ambiente,businessKey:`PAYMENT:${idPago}` }} });
    if (existing?.estado==='FALLIDO' && !explicitRetry) return { state:existing.estado,code:existing.ultimoError };
    const record=await this.intents.execute(this.intentInput(job));
    if (['GENERADO','FALLIDO','RESULTADO_INDETERMINADO'].includes(record.estado)) {
      await this.prisma.taxPaymentJob.update({where:{idPago},data:{estado:'PROCESADO'}});
    }
    if (record.estado==='GENERADO') await this.finishArtifactsAndDelivery(job,record.idIntencion);
    return {state:record.estado,idIntencion:record.idIntencion,folio:record.folio};
  }

  private async finishArtifactsAndDelivery(job:TaxPaymentJob, idIntencion:string, explicitEmailRetry=false, refreshArtifact=false) {
    if (!this.jobMatchesCurrentProfile(job) || !this.getReadiness(job.idEmpresa).canIssue) return;
    const record=await this.prisma.taxEmissionIntent.findFirst({ where:{idIntencion,idEmpresa:job.idEmpresa,ambiente:job.ambiente,estado:'GENERADO'} });
    if (!record?.folio) return;
    let link=record.artefactoUrl;
    // Explicit recovery renews the existing folio link even after email delivery.
    if (refreshArtifact || !link || record.artefactoEstado==='FALLIDO') {
      try { link=await this.artifacts.getLink(job.idEmpresa,record.tipoDte,record.folio);
        await this.prisma.taxEmissionIntent.update({where:{idIntencion},data:{artefactoUrl:link,artefactoEstado:'PENDIENTE'}});
      } catch { await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,idEmpresa:job.idEmpresa,estado:'GENERADO',artefactoUrl:record.artefactoUrl},data:{artefactoEstado:'FALLIDO'}}); return; }
    }
    if (!refreshArtifact && record.artefactoEstado==='DISPONIBLE' && ['ENVIADO','SIMULADO','RESULTADO_INDETERMINADO','EN_PROCESO','SIN_DESTINATARIO'].includes(record.emailEstado)) return;
    let pdf:Buffer;
    try { pdf=await this.artifacts.downloadPdf(link);
      await this.prisma.taxEmissionIntent.update({where:{idIntencion},data:{artefactoEstado:'DISPONIBLE'}});
    } catch { await this.prisma.taxEmissionIntent.update({where:{idIntencion},data:{artefactoEstado:'FALLIDO'}}); return; }
    if (job.policyVersion === WEBPAY_POLICY) {
      await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,emailEstado:'PENDIENTE'},data:{emailEstado:'SIMULADO'}});
      return;
    }
    if (!this.config.deliveryEnabled() || !this.mail.isConfigured(job.idEmpresa)) {
      await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,emailEstado:{in:['PENDIENTE','NO_CONFIGURADO']}},data:{emailEstado:'NO_CONFIGURADO'}}); return;
    }
    if (!job.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(job.email)) {
      await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,emailEstado:{in:['PENDIENTE','NO_CONFIGURADO']}},data:{emailEstado:'SIN_DESTINATARIO'}}); return;
    }
    const eligible = ['PENDIENTE','NO_CONFIGURADO','REINTENTO_PENDIENTE', ...(explicitEmailRetry ? ['FALLIDO'] : [])];
    if (!eligible.includes(record.emailEstado) || (!explicitEmailRetry &&
        (record.emailIntentos >= MAX_EMAIL_ATTEMPTS || (record.fechaProximoEmail && record.fechaProximoEmail > new Date())))) return;
    // Claim immediately before SMTP. A timeout after DATA must not resend on replay.
    const claimed=await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,idEmpresa:job.idEmpresa,emailEstado:{in:eligible},
      ...(!explicitEmailRetry ? {emailIntentos:{lt:MAX_EMAIL_ATTEMPTS},OR:[{fechaProximoEmail:null},{fechaProximoEmail:{lte:new Date()}}]} : {})},
      data:{emailEstado:'EN_PROCESO',fechaEmailInicio:new Date(),emailIntentos:{increment:1},fechaProximoEmail:null,ultimoErrorEmail:null}});
    if (!claimed.count) return;
    try {
      const result=await this.mail.sendTaxDocument({idEmpresa:job.idEmpresa,to:job.email,customerName:job.nombreCliente,tipoDte:record.tipoDte,folio:record.folio,idPago:job.idPago,pdf,filename:`dte-${record.tipoDte}-${record.folio}.pdf`,deliveryKey:`tax:${record.idIntencion}`});
      await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,emailEstado:'EN_PROCESO'},data:{emailEstado:result.status==='sent' ? 'ENVIADO' : result.status==='simulated' ? 'SIMULADO' : 'NO_CONFIGURADO'}});
    } catch (error) {
      const attempts = record.emailIntentos + 1;
      const safe = error instanceof MailDeliveryError && error.confirmedNotAccepted;
      const retry = safe && error.retryable && attempts < MAX_EMAIL_ATTEMPTS && !explicitEmailRetry;
      await this.prisma.taxEmissionIntent.updateMany({where:{idIntencion,emailEstado:'EN_PROCESO'},data:{
        emailEstado: retry ? 'REINTENTO_PENDIENTE' : safe ? 'FALLIDO' : 'RESULTADO_INDETERMINADO',
        ultimoErrorEmail: error instanceof MailDeliveryError ? error.code : 'SMTP_RESULT_UNCERTAIN',
        fechaProximoEmail: retry ? new Date(Date.now() + (attempts === 1 ? 60000 : 300000)) : null }});
    }
  }

  private async drain() {
    if (this.draining) return; this.draining=true;
    try {
      for (const company of this.config.base.snapshot().companies.filter(c=>c.enabled && (c.environment==='sandbox' || this.config.base.snapshot().productionEnabled))) {
        await this.store.quarantineStale(company.idEmpresa,new Date(Date.now()-5*60*1000),company.environment);
        await this.prisma.taxEmissionIntent.updateMany({where:{idEmpresa:company.idEmpresa,ambiente:company.environment,emailEstado:'EN_PROCESO',fechaEmailInicio:{lt:new Date(Date.now()-5*60*1000)}},data:{emailEstado:'RESULTADO_INDETERMINADO',ultimoErrorEmail:'SMTP_STALE_RESULT_UNCERTAIN',fechaProximoEmail:null}});
      }
      const companyIds=this.config.base.snapshot().companies.filter(c=>c.enabled && (c.environment==='sandbox' || this.config.base.snapshot().productionEnabled)).map(c=>c.idEmpresa);
      const jobs=await this.prisma.taxPaymentJob.findMany({where:{estado:'PENDIENTE',OR:companyIds.map(idEmpresa=>({
        idEmpresa, ambiente:this.environment(idEmpresa),
        ...(this.environment(idEmpresa) === 'sandbox' && !canDispatchWebpay(idEmpresa)
          ? {policyVersion:{not:WEBPAY_POLICY}} : {}),
      }))},orderBy:{fechaCreacion:'asc'},take:10});
      for (const job of jobs) { try { await this.processPayment(job.idPago); } catch { /* Persisted work remains; no raw errors/PII logged. */ } }
      const deliveryCompanyIds = companyIds.filter(idEmpresa => this.mail.isConfigured(idEmpresa));
      if (this.config.deliveryEnabled() && deliveryCompanyIds.length) {
        const pending = await this.prisma.taxEmissionIntent.findMany({where:{OR:deliveryCompanyIds.map(idEmpresa=>({idEmpresa,ambiente:this.environment(idEmpresa)})),estado:'GENERADO',
          idPago:{not:null},artefactoEstado:'DISPONIBLE',emailEstado:{in:['PENDIENTE','NO_CONFIGURADO','REINTENTO_PENDIENTE']},
          emailIntentos:{lt:MAX_EMAIL_ATTEMPTS},AND:[{OR:[{fechaProximoEmail:null},{fechaProximoEmail:{lte:new Date()}}]}]},
          orderBy:{fechaActualizacion:'asc'},take:10});
        for (const record of pending) {
          try {
            const job=await this.prisma.taxPaymentJob.findUnique({where:{idPago:record.idPago!}});
            const profile=this.config.profile(record.idEmpresa);
            if (job?.idEmpresa===record.idEmpresa && job.ambiente===record.ambiente && profile && this.getReadiness(record.idEmpresa).canIssue &&
                this.config.profileHash(profile)===job.profileHash) await this.finishArtifactsAndDelivery(job,record.idIntencion);
          } catch { /* Delivery remains separate from issuance. Never emit from this recovery path. */ }
        }
      }
    } finally { this.draining=false; }
  }

  private jobMatchesCurrentProfile(job:TaxPaymentJob) {
    const profile = this.config.profile(job.idEmpresa);
    return job.ambiente === this.environment(job.idEmpresa) && Boolean(profile) &&
      this.config.profileHash(profile!) === job.profileHash;
  }
  private environment(idEmpresa:number) {
    return this.config.base.snapshot().companies.find(c=>c.idEmpresa===idEmpresa)?.environment ?? 'sandbox';
  }
  async assertPaymentAccess(idPago:number,user:AuthUser) {
    const payment = await this.paymentContext(idPago,user);
    return payment.factura!.contrato!.idEmpresa!;
  }
  private async paymentContext(idPago:number,user:AuthUser,db:Pick<Prisma.TransactionClient,'pago'>=this.prisma) {
    if (!isAdministrator(user.roles) && !hasRole(user.roles,'Comercial') && !hasRole(user.roles,'Soporte')) throw new ForbiddenException('Sin permiso de cobranza');
    const payment=await db.pago.findUnique({where:{idPago},select:{idPago:true,idFactura:true,idCliente:true,pasarela:true,
      comprobanteEstado:true,comprobantePdfUrl:true,
      factura:{select:{idFactura:true,idContrato:true,monto:true,folioExterno:true,tipoDocumento:true,contrato:{select:{idContrato:true,idCliente:true,idEmpresa:true,
        cliente:{select:{idCliente:true,email:true}}}}}}}});
    const contract=payment?.factura?.contrato;
    // Identity can be shared. Authority comes from the payment's own invoice and contract, never Cliente.idEmpresa or RUT.
    if (!payment || payment.idPago!==idPago || payment.idFactura!==payment.factura?.idFactura ||
        !contract?.idEmpresa || payment.factura?.idContrato!==contract.idContrato || !contract.idCliente ||
        contract.cliente?.idCliente!==contract.idCliente || contract.idCliente!==payment.idCliente ||
        (!isAdministrator(user.roles) && user.idEmpresa!==contract.idEmpresa) ||
        (payment.pasarela?.trim().toLowerCase() === 'webpay' && webpayMode(contract.idEmpresa) &&
          user.idEmpresa != null && user.idEmpresa !== contract.idEmpresa)) throw new NotFoundException('Pago no encontrado en este alcance');
    return payment;
  }
  async receiptPdf(idPago: number, user: AuthUser) {
    const payment = await this.paymentContext(idPago, user);
    if (user.idEmpresa != null && payment.factura!.contrato!.idEmpresa !== user.idEmpresa)
      throw new NotFoundException('Comprobante no disponible');
    const file = payment.comprobanteEstado === 'GENERADO' && portalReceipt(payment.comprobantePdfUrl);
    if (!file) throw new NotFoundException('Comprobante no disponible');
    return file;
  }
  async paymentState(idPago:number,user:AuthUser) {
    const payment = await this.paymentContext(idPago,user);
    const receipt = (user.idEmpresa == null || payment.factura!.contrato!.idEmpresa === user.idEmpresa)
      && payment.comprobanteEstado === 'GENERADO' && !!portalReceipt(payment.comprobantePdfUrl);
    const invoice = payment.factura!, idEmpresa = invoice.contrato!.idEmpresa!, readiness=this.getReadiness(idEmpresa);
    const pilot = webpayMode(idEmpresa) && payment.pasarela?.trim().toLowerCase() === 'webpay';
    const webpay = pilot ? await readWebpayLink(this.prisma, { idEmpresa, idCliente: payment.idCliente!,
      idFactura: invoice.idFactura, idContrato: invoice.idContrato! }, idPago, invoice) : undefined;
    if (!this.databaseReady) return {readiness,intention:null,job:null,webpay,receipt};
    const job=await this.prisma.taxPaymentJob.findFirst({where:{idPago,idEmpresa},select:{estado:true,ultimoError:true,ambiente:true}});
    const where = webpay?.idIntencion ? {idIntencion:webpay.idIntencion,idEmpresa,ambiente:'production',idFactura:invoice.idFactura}
      : job ? {idEmpresa_ambiente_businessKey:{idEmpresa,ambiente:job.ambiente,businessKey:`PAYMENT:${idPago}`}} : null;
    const intention=where ? await this.prisma.taxEmissionIntent.findUnique({where,
      select:{idIntencion:true,estado:true,tipoDte:true,ambiente:true,folio:true,fingerprint:true,intentos:true,ultimoError:true,artefactoUrl:true,artefactoEstado:true,emailEstado:true,emailIntentos:true,fechaProximoEmail:true,ultimoErrorEmail:true}}) : null;
    return {readiness,job,intention,webpay,receipt};
  }
  async retryPayment(idPago:number,user:AuthUser) {
    await this.assertPaymentAccess(idPago,user);
    const status=await this.paymentState(idPago,user);
    if (status.intention?.estado!=='FALLIDO' || status.intention.ultimoError!=='CONFIRMED_NOT_SENT') throw new BadRequestException('Solo se reintenta un fallo confirmado anterior al envio');
    return this.processPayment(idPago,true);
  }
  /** Rebuild only a blocked, never-dispatched job from authoritative current G8 data. */
  async repreparePayment(idPago:number, observation:string, user:AuthUser) {
    const idEmpresa = await this.assertPaymentAccess(idPago,user);
    this.assertRecoveryWriter(user, observation);
    const profile = this.config.profile(idEmpresa);
    if (!profile || !this.getReadiness(idEmpresa).canIssue) throw new BadRequestException('Completa la configuracion tributaria antes de preparar el documento');
    await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(81003, ${idPago})`;
      const job = await tx.taxPaymentJob.findUnique({where:{idPago}});
      const intent = await tx.taxEmissionIntent.findUnique({where:{idEmpresa_ambiente_businessKey:{idEmpresa,ambiente:this.environment(idEmpresa),businessKey:`PAYMENT:${idPago}`}}});
      if (!job || job.idEmpresa !== idEmpresa || job.ambiente !== this.environment(idEmpresa) || job.estado !== 'DATOS_REQUERIDOS' || intent) {
        throw new BadRequestException('Solo se preparan trabajos bloqueados sin intencion de emision previa');
      }
      const payment = await tx.pago.findUnique({where:{idPago},include:{factura:{include:{contrato:{include:{cliente:true}}}}}});
      const invoice = payment?.factura, contract = invoice?.contrato, customer = contract?.cliente;
      if (!payment || !invoice || !contract || !customer || contract.idEmpresa !== idEmpresa || contract.idCliente !== customer.idCliente ||
          payment.idPago !== idPago || payment.idFactura !== invoice.idFactura || invoice.idContrato !== contract.idContrato ||
          payment.idCliente !== customer.idCliente || job.idFactura !== invoice.idFactura || job.idCliente !== customer.idCliente || !payment.monto.eq(job.monto)) {
        throw new BadRequestException('La identidad financiera cambio; requiere revision');
      }
      if (invoice.folioExterno || await tx.documentoTributarioExterno.count({where:{idEmpresa,idFactura:invoice.idFactura,estado:'REGISTRADO'}})) {
        throw new BadRequestException('Existe un documento externo; requiere revision');
      }
      const technical = customer.datosTecnicos;
      const giro = technical && typeof technical === 'object' && !Array.isArray(technical) && typeof technical.giroTributario === 'string' ? technical.giroTributario : '';
      let document: BuiltTaxDocument;
      try { document = await this.buildPaymentDocument(tx, {idEmpresa,idFactura:invoice.idFactura,idPago,idCliente:customer.idCliente,
        monto:payment.monto.toFixed(2),periodoMes:invoice.periodoMes,periodoAnio:invoice.periodoAnio,fechaLimitePago:invoice.fechaLimitePago,
        tipoDocumento:invoice.tipoDocumento,folioExterno:invoice.folioExterno,
        receiver:{rut:customer.rut ?? '',name:customer.nombreCompleto,giro,address:contract.direccionInstalacion ?? '',
          comuna:contract.comunaInstalacion ?? '',city:contract.ciudadInstalacion ?? '',email:customer.email}},profile,job.ambiente as 'sandbox' | 'production');
      } catch (error) {
        if (/^(FISCAL_|DTE_INPUT_|DOCUMENT_TYPE_)/.test((error as Error)?.message ?? '')) throw new BadRequestException('Los datos fiscales siguen incompletos o no soportados');
        throw error;
      }
      const changed = await tx.taxPaymentJob.updateMany({where:{idPago,idEmpresa,estado:'DATOS_REQUERIDOS',profileHash:job.profileHash},
        data:{documento:document.bytes,tipoDte:document.tipoDte,formato:document.formato,folioEsperado:document.folio,
          profileHash:this.config.profileHash(profile),policyVersion:job.policyVersion,email:job.policyVersion === WEBPAY_POLICY ? null : customer.email,
          nombreCliente:customer.nombreCompleto,estado:'PENDIENTE',ultimoError:null}});
      if (changed.count !== 1) throw new BadRequestException('El trabajo cambio; vuelve a consultar');
      await this.audit.record({idUsuario:user.idUsuario,accion:'PREPARAR_DTE_DATOS_CORREGIDOS',entidadAfectada:'tax_payment_job',
        valorNuevo:{idEmpresa,idPago,observation:observation.trim()}},tx);
    }, {isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    // The normal worker owns dispatch after this transaction commits.
    return this.paymentState(idPago,user);
  }
  private assertRecoveryWriter(user:AuthUser, observation:string) {
    if (!isAdministrator(user.roles) && !hasRole(user.roles,'Comercial')) throw new ForbiddenException('Sin permiso de cobranza');
    if (!observation?.trim() || observation.length > 1000) throw new BadRequestException('Informa el motivo de la correccion');
  }
  async correctRecipient(idPago:number, observation:string, user:AuthUser) {
    const idEmpresa = await this.assertPaymentAccess(idPago,user);
    this.assertRecoveryWriter(user,observation);
    await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(81003, ${idPago})`;
      const job = await tx.taxPaymentJob.findUnique({where:{idPago}});
      const record = await tx.taxEmissionIntent.findUnique({where:{idEmpresa_ambiente_businessKey:{idEmpresa,ambiente:this.environment(idEmpresa),businessKey:`PAYMENT:${idPago}`}}});
      if (!job || job.idEmpresa !== idEmpresa || job.ambiente !== this.environment(idEmpresa) || record?.estado !== 'GENERADO' || record.emailEstado !== 'SIN_DESTINATARIO' || record.emailIntentos !== 0) {
        throw new BadRequestException('Solo se corrige un destinatario faltante sin envios previos');
      }
      const payment = await this.paymentContext(idPago,user,tx);
      const customer = payment.factura!.contrato!.cliente!;
      if (payment.factura!.contrato!.idEmpresa !== idEmpresa || payment.idFactura !== job.idFactura || customer.idCliente !== job.idCliente) {
        throw new BadRequestException('La identidad financiera cambio; requiere revision');
      }
      if (!customer.email || !validSmtpAddress(customer.email)) throw new BadRequestException('Corrige primero el correo del cliente');
      await tx.taxPaymentJob.update({where:{idPago},data:{email:customer.email}});
      const changed = await tx.taxEmissionIntent.updateMany({where:{idIntencion:record.idIntencion,idEmpresa,emailEstado:'SIN_DESTINATARIO',emailIntentos:0},
        data:{emailEstado:'PENDIENTE',ultimoErrorEmail:null,fechaProximoEmail:null}});
      if (changed.count !== 1) throw new BadRequestException('El correo cambio; vuelve a consultar');
      await this.audit.record({idUsuario:user.idUsuario,accion:'CORREGIR_DESTINATARIO_DTE',entidadAfectada:'tax_emission_intent',
        valorNuevo:{idEmpresa,idPago,observation:observation.trim()}},tx);
    }, {isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    return this.paymentState(idPago,user);
  }
  async recoverArtifacts(idPago:number,user:AuthUser) {
    const idEmpresa=await this.assertPaymentAccess(idPago,user);
    const job=await this.prisma.taxPaymentJob.findFirst({where:{idPago,idEmpresa}});
    const record=await this.prisma.taxEmissionIntent.findUnique({where:{idEmpresa_ambiente_businessKey:{idEmpresa,ambiente:this.environment(idEmpresa),businessKey:`PAYMENT:${idPago}`}}});
    if (!job || job.ambiente !== this.environment(idEmpresa) || record?.estado!=='GENERADO') throw new BadRequestException('El documento no esta confirmado como generado');
    if (!this.jobMatchesCurrentProfile(job)) throw new BadRequestException('La configuracion tributaria cambio; revisa el documento antes de continuar');
    await this.finishArtifactsAndDelivery(job,record.idIntencion,true,true);
    return this.paymentState(idPago,user);
  }
  /** An operator checks SMTP logs/inbox. This operation itself never sends mail or emits a DTE. */
  async reconcileEmail(idPago:number,input:{fingerprint:string;outcome:'accepted'|'not_accepted';verified:boolean;observation:string},user:AuthUser) {
    const idEmpresa=await this.assertPaymentAccess(idPago,user);
    if (!isAdministrator(user.roles)) throw new ForbiddenException('La conciliacion requiere Administrador');
    if (input.verified!==true || !['accepted','not_accepted'].includes(input.outcome) || !input.observation?.trim() || input.observation.length>1000) {
      throw new BadRequestException('Verifica el envio con el servidor de correo e informa la comprobacion');
    }
    const record=await this.prisma.taxEmissionIntent.findUnique({where:{idEmpresa_ambiente_businessKey:{idEmpresa,ambiente:this.environment(idEmpresa),businessKey:`PAYMENT:${idPago}`}}});
    if (record?.estado!=='GENERADO' || record.emailEstado!=='RESULTADO_INDETERMINADO' || record.fingerprint!==input.fingerprint) {
      throw new BadRequestException('La identidad o el estado no permiten conciliar el correo');
    }
    const emailEstado=input.outcome==='accepted' ? 'ENVIADO' : 'FALLIDO';
    await this.prisma.$transaction(async tx=>{
      const changed=await tx.taxEmissionIntent.updateMany({where:{idIntencion:record.idIntencion,idEmpresa,estado:'GENERADO',
        emailEstado:'RESULTADO_INDETERMINADO',emailIntentos:record.emailIntentos,fingerprint:input.fingerprint},
        data:{emailEstado,ultimoErrorEmail:input.outcome==='accepted' ? null : 'SMTP_MANUAL_NOT_ACCEPTED',fechaProximoEmail:null}});
      if(changed.count!==1)throw new BadRequestException('El estado cambio; vuelve a consultar');
      await this.audit.record({idUsuario:user.idUsuario,accion:'CONCILIAR_CORREO_DTE_MANUAL',entidadAfectada:'tax_emission_intent',
        valorAnterior:{emailEstado:record.emailEstado},valorNuevo:{idEmpresa,idPago,emailEstado,emailIntentos:record.emailIntentos,observation:input.observation.trim()}},tx);
    });
    return this.paymentState(idPago,user);
  }
  /** Manual reconciliation: operator verifies the document; the API only reads its artifact. */
  async reconcilePayment(idPago:number, input:{folio:string;fingerprint:string;confirmSameDocument:boolean;observation:string}, user:AuthUser) {
    const idEmpresa=await this.assertPaymentAccess(idPago,user);
    if (!isAdministrator(user.roles)) throw new ForbiddenException('La conciliacion requiere Administrador');
    if (input.confirmSameDocument!==true || !input.observation?.trim() || input.observation.length>1000) throw new BadRequestException('Revisa el documento remoto e informa la comprobacion');
    const record=await this.prisma.taxEmissionIntent.findUnique({where:{idEmpresa_ambiente_businessKey:{idEmpresa,ambiente:this.environment(idEmpresa),businessKey:`PAYMENT:${idPago}`}}});
    if (record?.estado!=='RESULTADO_INDETERMINADO' || record.fingerprint!==input.fingerprint || !matchesIssuedFolio(record.folioEsperado,input.folio,record.tipoDte)) throw new BadRequestException('La identidad o el estado no permiten conciliar');
    const job=await this.prisma.taxPaymentJob.findFirst({where:{idPago,idEmpresa}});
    if (!job || !this.jobMatchesCurrentProfile(job)) throw new BadRequestException('La configuracion tributaria cambio; revisa el documento antes de continuar');
    const link=await this.artifacts.getLink(idEmpresa,record.tipoDte,input.folio);
    await this.artifacts.downloadPdf(link); // Reject HTML/error representations even with a valid host.
    await this.prisma.$transaction(async tx=>{
      const changed=await tx.taxEmissionIntent.updateMany({where:{idIntencion:record.idIntencion,idEmpresa,estado:'RESULTADO_INDETERMINADO',fingerprint:input.fingerprint},data:{estado:'GENERADO',folio:input.folio,ultimoError:null,artefactoUrl:link,artefactoEstado:'DISPONIBLE'}});
      if (changed.count!==1) throw new BadRequestException('La conciliacion cambio; vuelve a consultar');
      await this.audit.record({idUsuario:user.idUsuario,accion:'CONCILIAR_DTE_MANUAL',entidadAfectada:'tax_emission_intent',valorNuevo:{idEmpresa,idPago,folio:input.folio,tipoDte:record.tipoDte,observation:input.observation.trim()}},tx);
    });
    return this.recoverArtifacts(idPago,user);
  }
}
