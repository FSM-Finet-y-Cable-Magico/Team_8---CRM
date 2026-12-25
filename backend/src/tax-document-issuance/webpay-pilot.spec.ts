import { canDispatchWebpay, pilotRules } from './webpay-pilot';

describe('Reglas de prueba de Webpay por empresa', () => {
  const initial = { ...process.env };
  beforeEach(() => {
    process.env.G8_WEBPAY_PILOT = '{"1":"sandbox","2":"simulate","3":"sandbox"}';
    delete process.env.G8_WEBPAY_RULES;
  });
  afterEach(() => { process.env = { ...initial }; });
  it('exige una decisión explícita y un ambiente de pruebas de la misma empresa', () => {
    expect(canDispatchWebpay(1)).toBe(false);
    process.env.G8_WEBPAY_RULES = JSON.stringify({
      1:'RECEIPT_ON_FULL_PAYMENT', 2:'RECEIPT_ON_FULL_PAYMENT', 3:'PERIODIC', 4:'RECEIPT_ON_FULL_PAYMENT',
    });
    expect([1,2,3,4].map(canDispatchWebpay)).toEqual([true,false,false,false]);
    process.env.G8_WEBPAY_RULES = '{"1":"VOUCHER"}';
    expect(canDispatchWebpay(1)).toBe(false);
  });
  it.each(['{', '[]', 'null', '{"0":"VOUCHER"}', '{"01":"PERIODIC"}', '{"1":"production"}', '{"1":true}'])(
    'rechaza configuración inválida %s', value => {
      process.env.G8_WEBPAY_RULES = value;
      expect(pilotRules).toThrow('G8_WEBPAY_RULES_INVALID');
    });
});
