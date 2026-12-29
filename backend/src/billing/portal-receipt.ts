// Portal CU-52 stores a PDF in pago.comprobante_pdf_url, independently of the DTE.
const prefix = 'data:application/pdf;base64,';
const maxBytes = 500 * 1024;

export function portalReceipt(value: string | null | undefined): Buffer | null {
  if (!value?.startsWith(prefix) || value.length > prefix.length + 4 * Math.ceil(maxBytes / 3)) return null;
  const encoded = value.slice(prefix.length);
  const file = Buffer.from(encoded, 'base64');
  if (file.length > maxBytes || file.toString('base64') !== encoded ||
      file.subarray(0, 5).toString('latin1') !== '%PDF-' || !file.subarray(-1024).includes('%%EOF')) return null;
  return file;
}
