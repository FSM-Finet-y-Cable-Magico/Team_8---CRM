export const WEBPAY_POLICY = 'WEBPAY_SANDBOX_V1';
export type PilotMode = 'simulate' | 'sandbox';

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
