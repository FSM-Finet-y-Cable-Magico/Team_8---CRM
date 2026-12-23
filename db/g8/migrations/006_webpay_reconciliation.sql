-- SC-278. Esquema privado del CRM. Ejecutar como propietario antes del piloto.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE SCHEMA IF NOT EXISTS g8_webpay;
CREATE TABLE g8_webpay.evento (
  id_empresa integer NOT NULL REFERENCES public.empresa(id_empresa),
  id_evento varchar(100) NOT NULL,
  id_pago integer NOT NULL REFERENCES public.pago(id_pago),
  id_factura integer NOT NULL REFERENCES public.factura(id_factura),
  id_cliente integer NOT NULL REFERENCES public.cliente(id_cliente),
  huella char(64) NOT NULL,
  tipo varchar(20) NOT NULL CHECK (tipo IN ('CONFIRMACION','REVERSA')),
  monto integer NOT NULL CHECK (monto > 0),
  fecha timestamptz NOT NULL,
  estado_webpay varchar(32) NOT NULL,
  ambiente varchar(12) NOT NULL CHECK (ambiente IN ('simulate','sandbox')),
  decision varchar(40) NOT NULL,
  id_documento integer REFERENCES public.documento_tributario_externo(id_documento),
  id_intencion uuid REFERENCES public.tax_emission_intent(id_intencion),
  recibido_en timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id_empresa, id_evento)
);
CREATE UNIQUE INDEX webpay_confirmacion_pago ON g8_webpay.evento(id_pago) WHERE tipo='CONFIRMACION';
CREATE INDEX webpay_eventos_pago ON g8_webpay.evento(id_pago, tipo);
CREATE UNIQUE INDEX webpay_reserva_operacion ON g8_webpay.evento(id_empresa, ambiente, id_factura)
  WHERE decision='RECEIPT_CANDIDATE';
COMMIT;
