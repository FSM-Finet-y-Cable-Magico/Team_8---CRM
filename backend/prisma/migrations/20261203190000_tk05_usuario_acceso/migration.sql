BEGIN;

ALTER TABLE "usuario"
  ADD COLUMN IF NOT EXISTS "acceso_pendiente" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "enlace_acceso_hash" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "enlace_acceso_vence" TIMESTAMPTZ(6);

CREATE UNIQUE INDEX IF NOT EXISTS "usuario_enlace_acceso_hash_key" ON "usuario"("enlace_acceso_hash");

COMMIT;
