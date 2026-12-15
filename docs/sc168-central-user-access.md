# SC-168: administración central de cuentas, login por aplicación

## Implementación CRM

La rama añade concesiones por módulo independientes de `usuario_rol`. No recrea usuarios ni modifica IDs, OT, equipos, movimientos o cuentas de clientes del Portal. No implementa SSO, redirección común, chatbot ni WhatsApp.

`g8_usuario_gestion_accesos` distingue las cuentas gestionadas de las heredadas. Su versión controla ediciones concurrentes. `g8_usuario_acceso_modulo` contiene una concesión explícita por usuario/módulo y su empresa; cero concesiones significa cero accesos, no retorno a los roles globales. Las cuentas heredadas mantienen su interpretación hasta una migración revisada; no se adoptan automáticamente ni se reduce su lista de roles.

Los perfiles aceptados son CRM: Administrador/Comercial/Soporte; Inventario: ADMIN/ADMIN_BODEGA/TECNICO_TERRENO; Terreno: ADMIN/JEFE_TECNICO/TECNICO. No se ofrece COORDINADOR/COMERCIAL de FSM ni se traduce Soporte a JEFE_TECNICO. Una concesión ADMIN de un módulo no concede administración de otro.

Los endpoints de administración conservan los guards de Administrador CRM y limitan a la empresa del actor cuando tiene una asignada. La administración delegada con permisos más finos no se añade en esta entrega.

## API

- `GET /users/module-catalog`: catálogo y disponibilidad para el formulario.
- `POST /users`: nombre, correo, empresa, `accesos`, alias y RUT cuando correspondan; cuenta pendiente y envío TK05.
- `PATCH /users/:id`: cuentas gestionadas envían `accesos` y `accessVersion`; modifica los módulos incluidos, conserva los omitidos. Cambiar empresa, correo o identificadores existentes está bloqueado. No regenera contraseña al conceder un acceso.
- `DELETE /users/:id/accesses/:module`: cuerpo `{ "accessVersion": 1 }`; revocación explícita del módulo. No se interpreta la omisión de una fila como borrado.
- Invitación, estado y eliminación lógica siguen usando sus endpoints existentes. La protección del último administrador también considera las concesiones CRM gestionadas.

Alias: minúsculas, 3–50 caracteres, letras/números/punto/guion/guion bajo, único. RUT técnico: validación de dígito verificador, persistencia compacta compatible con FSM. Para APIs de Inventario que necesitan el formato con guion, el consumidor debe formatearlo en el borde; no mantener otra identidad para la misma persona. La detección de duplicados considera formato compacto, con guion y con puntos.

La cuenta nueva no escribe roles globales para no filtrar privilegios a otros módulos. El login CRM y su guard consultan la concesión CRM de las cuentas gestionadas. Los permisos heredados solo se usan para identidades no gestionadas. Un fallo de lectura no autoriza por roles antiguos. Deshabilitar nuevas escrituras no debe restablecer privilegios globales de cuentas ya gestionadas.

## Migración y activación

La migración es aditiva y no se ejecutó en la VPS. Añade las tablas anteriores y declara con `IF NOT EXISTS` los campos compartidos RUT, cambio obligatorio de contraseña y bloqueo. No crea roles ni hace un backfill de cuentas. Aplicar en una transacción y sobre una base respaldada, con revisión del dueño del esquema.

Configuración propuesta, sin valores privados:

```text
CENTRAL_USER_ACCESS_ENABLED=false
CENTRAL_USER_READY_MODULES=CRM
```

La primera variable controla la creación/edición central, no elimina las concesiones ni cambia los logins. Solo habilitarla tras aplicar la migración y probar la recuperación. La segunda lista los módulos con consumidores realmente adaptados y validados; no añadir Inventario o Terreno como listos antes de completar los cambios siguientes. El formulario no ofrece seleccionar módulos no preparados.

## Contrato obligatorio para G1 y G3

Ambos grupos conservan sus JWT y login. Para cada autenticación y petición autorizada:

1. Leer el usuario por su ID: activo, borrado, cuenta pendiente, empresa y versión de sesión. Rechazar cuenta desactivada, eliminada, pendiente o sesión anterior a la versión vigente. Mantener sus bloqueos por intentos.
2. Consultar si existe `g8_usuario_gestion_accesos` para ese ID. Si existe, utilizar únicamente la concesión del módulo correspondiente y su empresa. Si no existe una concesión, denegar; no volver a `usuario_rol`.
3. Para identidades sin registro de gestión, conservar el comportamiento heredado hasta revisar su migración. No elegir un perfil global nuevo por orden de filas.
4. Emitir y comprobar la versión de sesión en los tokens nuevos. Los tokens anteriores equivalen a versión cero; una versión vigente mayor debe rechazarlos. Releer perfil y empresa efectivos para evitar privilegios obsoletos.
5. El cambio de contraseña propio incrementa `usuario.version_sesion` atómicamente y pone ambas marcas temporales en falso. Completar TK05 desde CRM ya define la contraseña final; con centralización activa limpia también la marca compartida y el bloqueo.
6. Los selectores de técnicos y reportes deben conservar sus endpoints y usar el perfil efectivo por módulo para las cuentas gestionadas. No suponer que un técnico nuevo tendrá una fila global Terreno/TECNICO. Conservar ID, alias y RUT en eventos de cierre e inventario.
7. El ADMIN de Inventario permanece en su empresa. El ADMIN de FSM conserva su selección validada de empresa, sin heredar esta facultad desde Administrador CRM.

El dueño de la base debe conceder a los roles runtime reales de G1/G3 únicamente SELECT sobre las tablas de concesión. No se añaden credenciales ni nombres supuestos de roles PostgreSQL a una migración compartida.

Después de probar esas lecturas, retirar las mutaciones administrativas locales: G1 usuarios, reset administrativo y mutaciones `/roles`; G3 altas y estado. Conservar login, logout, cambio de clave propio y lecturas operativas. El flag de usuarios G1 no sustituye bloquear las mutaciones de roles ni validar APIs directamente.

## Consistencia y límites de la transición

Las escrituras CRM se serializan con el lock transaccional de administración existente. La edición de concesiones requiere la versión que leyó el formulario; una colisión devuelve conflicto y conserva el borrador. El reintento de un alta con identidad ya creada debe usar su ficha/reenvío, no duplicarla. Correo y alias únicos y RUT validado impiden nuevas identidades conflictivas desde la vía central.

Los cambios actuales incrementan la versión global de sesión por seguridad: las concesiones de otros módulos permanecen, aunque sus sesiones antiguas requerirán volver a ingresar cuando sus consumidores apliquen el contrato. Una versión por módulo podría evitar esos reingresos en una entrega posterior; no se promete aquí conservación de sesiones ajenas.

La incorporación de una cuenta heredada es explícita: `adoptLegacy=true`, `accessVersion=0`, todos los consumidores preparados y accesos revisados. El formulario ofrece «Gestionar accesos por módulo» únicamente en esas condiciones. No recrea la identidad ni reemplaza su contraseña o los roles históricos. No hay migración masiva automática. Administración delegada por capacidad, revocación específica de invitaciones y aprovisionamiento remoto con outbox permanecen fuera de esta primera implementación. El cambio de esquema se mantiene; un rollback de aplicación debe conservar los datos nuevos y no restaurar roles globales como sustituto de sus concesiones.

El contrato exacto con Terreno, incluyendo empresa base, ADMIN, marcas explícitas y conexiones en tiempo real, está en [sc168-terreno-contract.md](sc168-terreno-contract.md).

## Validación

Ejecutar suites de usuarios, guard JWT y formulario, además de regresión del CRM. Las pruebas simuladas no acreditan permisos PostgreSQL, lecturas de G1/G3 ni aceptación visual. Antes de habilitar un módulo: alta e invitación, login nativo, acción permitida y prohibida, otra empresa/módulo, revocación con token abierto, cambio propio de contraseña y selección operativa de técnico con el mismo ID.

La prueba end-to-end requiere los adaptadores de los otros repositorios. Esta rama no modifica esos repositorios ni despliega cambios en la VPS.
