export const WEBPAY_POLICY = 'WEBPAY_SANDBOX_V1';
export type PilotMode = 'simulate' | 'sandbox';
const rules = ['VOUCHER', 'RECEIPT_ON_FULL_PAYMENT', 'PERIODIC'] as const;
export type PilotRule = typeof rules[number];

// A pilot enrollment controls the environment, not the issuer's business rule.
export function pilotRules(): Record<number, PilotRule> {
  const raw = process.env.G8_WEBPAY_RULES?.trim();
  if (!raw) return {};
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error('G8_WEBPAY_RULES_INVALID'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([id, rule]) => !/^[1-9]\d*$/.test(id) || Number(id) > 2147483647 ||
        !rules.includes(rule as PilotRule))) throw new Error('G8_WEBPAY_RULES_INVALID');
  return value;
}

export function canDispatchWebpay(company: number) {
  return webpayMode(company) === 'sandbox' && pilotRules()[company] === 'RECEIPT_ON_FULL_PAYMENT';
}

// Explicit allowlist. No production mode. Reject malformed settings rather than
// falling back to the previous per-payment issuer for an enrolled company.
export function pilotCompanies(): Record<number, PilotMode> {
  const raw = process.env.G8_WEBPAY_PILOT?.trim();
  if (!raw) return {};
  let modes;
  try { modes = JSON.parse(raw); } catch { throw new Error('G8_WEBPAY_PILOT_INVALID'); }
  if (!modes || typeof modes !== 'object' || Array.isArray(modes) ||
      Object.entries(modes).some(([key, value]) => !/^[1-9]\d*$/.test(key) ||
        Number(key) > 2147483647 || (value !== 'simulate' && value !== 'sandbox'))) {
    throw new Error('G8_WEBPAY_PILOT_INVALID');
  }
  return modes;
}

export function webpayMode(company: number): PilotMode | undefined {
  return pilotCompanies()[company];
}
