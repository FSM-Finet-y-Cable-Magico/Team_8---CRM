-- Additive only. No seed, account rewrite, ID replacement or role reassignment.
BEGIN;
ALTER TABLE usuario ADD COLUMN IF NOT EXISTS rut varchar(12);
ALTER TABLE usuario ADD COLUMN IF NOT EXISTS debe_cambiar_password boolean;
ALTER TABLE usuario ADD COLUMN IF NOT EXISTS bloqueado_hasta timestamptz;

CREATE TABLE g8_usuario_gestion_accesos (
  id_usuario integer PRIMARY KEY REFERENCES usuario(id_usuario) ON DELETE NO ACTION,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
CREATE TABLE g8_usuario_acceso_modulo (
  id_usuario integer NOT NULL REFERENCES g8_usuario_gestion_accesos(id_usuario) ON DELETE NO ACTION,
  modulo varchar(20) NOT NULL,
  perfil varchar(40) NOT NULL,
  id_empresa integer REFERENCES empresa(id_empresa) ON DELETE NO ACTION,
  PRIMARY KEY (id_usuario, modulo),
  CHECK ((modulo = 'CRM' AND perfil IN ('Administrador','Comercial','Soporte'))
      OR (modulo = 'INVENTARIO' AND perfil IN ('ADMIN','ADMIN_BODEGA','TECNICO_TERRENO'))
      OR (modulo = 'TERRENO' AND perfil IN ('ADMIN','JEFE_TECNICO','TECNICO'))),
  CHECK (id_empresa IS NOT NULL OR (modulo = 'CRM' AND perfil = 'Administrador'))
);
-- Consumer roles need SELECT on these tables, granted by the database owner
-- after reviewing actual runtime identities. Do not grant writes to other apps.
COMMIT;
