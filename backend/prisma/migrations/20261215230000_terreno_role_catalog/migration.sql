BEGIN;

-- Keep the technical role's existing name and ID for G1 and G3.
-- G3 already recognizes JEFE_TECNICO and grants it the supervisory dashboard.
INSERT INTO public.rol (nombre_rol, descripcion)
VALUES
  ('Terreno', 'Trabajo tecnico en terreno'),
  ('JEFE_TECNICO', 'Supervision de terreno y acceso a su dashboard')
ON CONFLICT (nombre_rol) DO NOTHING;

COMMIT;
