-- Additive only. No seed, account rewrite, ID replacement or role reassignment.
BEGIN;
ALTER TABLE usuario ADD COLUMN IF NOT EXISTS rut varchar(12);
ALTER TABLE usuario ADD COLUMN IF NOT EXISTS debe_cambiar_password boolean;
ALTER TABLE usuario ADD COLUMN IF NOT EXISTS bloqueado_hasta timestamptz;

CREATE TABLE g8_usuario_gestion_accesos (
  id_usuario integer PRIMARY KEY,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT g8_usuario_gestion_accesos_version_check CHECK (version > 0)
);
CREATE TABLE g8_usuario_acceso_modulo (
  id_usuario integer NOT NULL,
  modulo varchar(20) NOT NULL,
  perfil varchar(40) NOT NULL,
  id_empresa integer,
  PRIMARY KEY (id_usuario, modulo),
  CONSTRAINT g8_usuario_acceso_modulo_perfil_check CHECK ((modulo = 'CRM' AND perfil IN ('Administrador','Comercial','Soporte'))
      OR (modulo = 'INVENTARIO' AND perfil IN ('ADMIN','ADMIN_BODEGA','TECNICO_TERRENO'))
      OR (modulo = 'TERRENO' AND perfil IN ('ADMIN','JEFE_TECNICO','TECNICO'))),
  CONSTRAINT g8_usuario_acceso_modulo_empresa_check CHECK (id_empresa IS NOT NULL OR (modulo = 'CRM' AND perfil = 'Administrador'))
);
ALTER TABLE g8_usuario_gestion_accesos ADD CONSTRAINT g8_usuario_gestion_accesos_id_usuario_fkey FOREIGN KEY (id_usuario) REFERENCES usuario (id_usuario) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE g8_usuario_acceso_modulo ADD CONSTRAINT g8_usuario_acceso_modulo_id_usuario_fkey FOREIGN KEY (id_usuario) REFERENCES g8_usuario_gestion_accesos (id_usuario) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE g8_usuario_acceso_modulo ADD CONSTRAINT g8_usuario_acceso_modulo_id_empresa_fkey FOREIGN KEY (id_empresa) REFERENCES empresa (id_empresa) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- Consumer roles need SELECT on these tables, granted by the database owner
-- after reviewing actual runtime identities. Do not grant writes to other apps.
COMMIT;
