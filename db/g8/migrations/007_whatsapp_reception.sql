-- SC-290. Only reception evidence. No message content, sender, phone or attachment.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE SCHEMA IF NOT EXISTS g8_whatsapp;
CREATE TABLE g8_whatsapp.recepcion (
  id_empresa integer NOT NULL REFERENCES public.empresa(id_empresa),
  huella char(64) NOT NULL CHECK (huella ~ '^[0-9a-f]{64}$'),
  tipo varchar(12) NOT NULL CHECK (tipo IN ('text','image','document','other')),
  recibido_en timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id_empresa, huella)
);
COMMIT;
