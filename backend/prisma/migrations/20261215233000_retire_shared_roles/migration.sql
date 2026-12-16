BEGIN;

-- Assigned roles stay available to their existing accounts. The CRM no longer
-- offers them for new assignments and does not promote their holders to admin.
DELETE FROM public.rol AS role
WHERE upper(btrim(role.nombre_rol)) IN ('SUPERUSUARIO', 'JEFE_TECNICO')
  AND NOT EXISTS (
    SELECT 1 FROM public.usuario_rol AS assignment
    WHERE assignment.id_rol = role.id_rol
  );

COMMIT;
