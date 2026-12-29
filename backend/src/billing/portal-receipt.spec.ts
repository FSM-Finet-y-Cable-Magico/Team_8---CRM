import { portalReceipt } from './portal-receipt';

describe('Comprobantes CU-52 del Portal', () => {
  const prefix = 'data:application/pdf;base64,';
  const encode = (s: string) => prefix + Buffer.from(s).toString('base64');
  const file = '%PDF-1.4\ncontenido\n%%EOF\n';
  it('entrega los bytes del archivo guardado', () => {
    expect(portalReceipt(encode(file))).toEqual(Buffer.from(file));
  });
  it.each([null, undefined, 'https://example.invalid/file.pdf', encode('otro formato'),
    encode('%PDF-1.4\ntruncado'), encode(file) + '!', encode('%PDF-' + 'a'.repeat(512000) + '%%EOF')])
  ('descarta valores ajenos al formato o tamaño permitido %#', value => {
    expect(portalReceipt(value)).toBeNull();
  });
});
