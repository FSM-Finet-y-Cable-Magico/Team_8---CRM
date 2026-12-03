BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- La solicitud simplificada conserva la ausencia de evidencia como NULL.
-- Las evidencias existentes permanecen disponibles.
ALTER TABLE g8_retiros.termino_servicio ALTER COLUMN evidencia DROP NOT NULL;
ALTER TABLE g8_retiros.termino_servicio DROP CONSTRAINT termino_servicio_evidencia_check;
ALTER TABLE g8_retiros.termino_servicio ADD CONSTRAINT termino_servicio_evidencia_check
  CHECK (evidencia IS NULL OR length(btrim(evidencia)) >= 5);
COMMIT;
