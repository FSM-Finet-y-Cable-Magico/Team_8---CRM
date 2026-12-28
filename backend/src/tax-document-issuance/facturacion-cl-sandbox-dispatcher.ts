import { BuiltTaxDocument, matchesIssuedFolio } from './facturacion-cl-document-builder';
import { FacturacionClReadClient, FacturacionClReadError, FacturacionClReadOptions, FacturacionClRequest } from './facturacion-cl-read-client';
import { TaxDispatchResult, TaxEmissionDispatchPort, TaxIntentStore, taxIntentFingerprint } from './tax-emission-intent.service';

import { canDispatchWebpay, WEBPAY_POLICY } from './webpay-pilot';

export type FacturacionClApprovedTestContract = {
  idEmpresa: number; approved: boolean; environment: 'sandbox'; policyVersion: string;
  allowedDteTypes: Array<33 | 34 | 39 | 41>;
};

export type FacturacionClApprovedContract = Omit<FacturacionClApprovedTestContract, 'environment'> & { environment: 'sandbox' | 'production' };

/** Environment-scoped dispatcher with durable claim and one-way processing marker. */
export class FacturacionClDispatcher extends FacturacionClReadClient implements TaxEmissionDispatchPort {
  private readonly contracts = new Map<number, FacturacionClApprovedContract>();
  private readonly emissionEnabled: boolean;

  constructor(
    options: FacturacionClReadOptions,
    private readonly store: TaxIntentStore,
    contracts: FacturacionClApprovedContract[] = [],
    emissionEnabled = false,
    request?: FacturacionClRequest,
  ) {
    super(options, request);
    if (typeof emissionEnabled !== 'boolean') throw new Error('EMISSION_CONFIGURATION_INVALID');
    this.emissionEnabled = emissionEnabled;
    for (const contract of contracts) {
      if (!['sandbox','production'].includes(contract.environment) ||
          options.companies.some(c => c.idEmpresa === contract.idEmpresa && c.environment !== contract.environment) || !Number.isSafeInteger(contract.idEmpresa) || contract.idEmpresa < 1 ||
          typeof contract.approved !== 'boolean' || typeof contract.policyVersion !== 'string' ||
          !/^[A-Za-z0-9:_-]{1,64}$/.test(contract.policyVersion) || !Array.isArray(contract.allowedDteTypes) || !contract.allowedDteTypes.length ||
          contract.allowedDteTypes.some(type => ![33, 34, 39, 41].includes(type)) || this.contracts.has(contract.idEmpresa)) {
        throw new Error('EMISSION_CONFIGURATION_INVALID');
      }
      this.contracts.set(contract.idEmpresa, Object.freeze({ ...contract, allowedDteTypes: [...contract.allowedDteTypes] }));
    }
  }

  canIssue(idEmpresa: number, environment?: 'sandbox' | 'production') {
    const contract = this.contracts.get(idEmpresa);
    return this.emissionEnabled && this.companyEnabled(idEmpresa) && contract?.approved === true &&
      (environment === undefined || contract.environment === environment);
  }

  async dispatch(input: { intentId: string; claimId: string; idEmpresa: number; document: BuiltTaxDocument }): Promise<TaxDispatchResult> {
    if (!this.canIssue(input.idEmpresa)) return { state: 'FALLIDO', code: 'CONFIRMED_NOT_SENT' };
    const document = { ...input.document, bytes: Buffer.from(input.document.bytes) };
    const contract = this.contracts.get(input.idEmpresa)!;
    const record = await this.store.find(input.idEmpresa, input.intentId);
    const policyAllowed = record.policyVersion === WEBPAY_POLICY
      ? contract.environment === 'sandbox' && canDispatchWebpay(input.idEmpresa) && [39,41].includes(record.tipoDte)
      : record.policyVersion === contract.policyVersion;
    if (record.idEmpresa !== input.idEmpresa || record.ambiente !== contract.environment || record.estado !== 'EN_PROCESO' || record.intentos < 1 ||
        record.claimId !== input.claimId || !input.claimId || !policyAllowed ||
        !contract.allowedDteTypes.includes(document.tipoDte) || record.tipoDte !== document.tipoDte ||
        record.formato !== document.formato || record.folioEsperado !== document.folio ||
        record.fingerprint !== taxIntentFingerprint({ idEmpresa: record.idEmpresa, idFactura: record.idFactura,
          idPago: record.idPago ?? undefined, businessKey: record.businessKey, policyVersion: record.policyVersion, ambiente: contract.environment, document })) {
      return { state: 'FALLIDO', code: 'CONFIRMED_NOT_SENT' };
    }
    // Authentication cannot issue a DTE. A failure here is provably before processing.
    try { await this.authenticate(input.idEmpresa); }
    catch (error) {
      if (error instanceof FacturacionClReadError) return { state: 'FALLIDO', code: 'CONFIRMED_NOT_SENT' };
      throw error;
    }
    // One-way durable marker also protects direct replays of this claimed job.
    try {
      if (!await this.store.beginDispatch(record, input.claimId)) return { state: 'RESULTADO_INDETERMINADO' };
    } catch { return { state: 'RESULTADO_INDETERMINADO' }; }
    const url = new URL('https://rest.facturacion.cl/wsds/procesar');
    url.searchParams.set('file', document.bytes.toString('base64'));
    url.searchParams.set('formato', String(document.formato));
    try {
      const response = await this.authorizedRequest(input.idEmpresa, url);
      if (!response.ok) return { state: 'RESULTADO_INDETERMINADO' };
      const body = await response.json() as { WSPLANO?: { Resultado?: unknown; Detalle?: { Documento?: unknown } } } | null;
      const raw = body?.WSPLANO?.Detalle?.Documento;
      const documents = Array.isArray(raw) ? raw : [raw];
      if (documents.length !== 1) return { state: 'RESULTADO_INDETERMINADO' };
      const issued = documents[0] as { Resultado?: unknown; Folio?: unknown; TipoDte?: unknown } | null;
      if (body?.WSPLANO?.Resultado !== 'True' || issued?.Resultado !== 'True' || typeof issued.Folio !== 'string' ||
          !matchesIssuedFolio(record.folioEsperado, issued.Folio, record.tipoDte) || String(issued.TipoDte) !== String(record.tipoDte)) {
        return { state: 'RESULTADO_INDETERMINADO' };
      }
      return { state: 'GENERADO', folio: issued.Folio, tipoDte: record.tipoDte };
    } catch {
      // Any failure after handing off a processing request remains uncertain.
      return { state: 'RESULTADO_INDETERMINADO' };
    }
  }
}


/** Legacy sandbox entry point must never accept a production contract. */
export class FacturacionClSandboxDispatcher extends FacturacionClDispatcher {
  constructor(options: FacturacionClReadOptions, store: TaxIntentStore,
    contracts: FacturacionClApprovedTestContract[] = [], emissionEnabled = false, request?: FacturacionClRequest) {
    if (options.companies.some(c => c.environment !== 'sandbox') || contracts.some(c => c.environment !== 'sandbox')) {
      throw new Error('EMISSION_CONFIGURATION_INVALID');
    }
    super(options, store, contracts, emissionEnabled, request);
  }
}
