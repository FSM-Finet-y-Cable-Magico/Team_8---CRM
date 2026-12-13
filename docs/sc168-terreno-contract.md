# SC-168 · Contrato de lectura de cuentas para Terreno

Fecha: 13-12-2026. Versión 1, preparada desde la implementación local CRM y la respuesta de G3. No está aplicada a la base compartida ni certifica cambios en FSM.

## Perfil y empresa

Tabla PostgreSQL: `public.g8_usuario_acceso_modulo`.

| Columna | Significado |
|---|---|
| `id_usuario` | ID existente de `public.usuario`. No se reemplaza. |
| `modulo` | Para FSM, filtrar exactamente `TERRENO`. |
| `perfil` | Exactamente `ADMIN`, `JEFE_TECNICO` o `TECNICO`. |
| `id_empresa` | Empresa base de la cuenta. Debe coincidir con `usuario.id_empresa`. |

La clave primaria es `(id_usuario, modulo)`: hay un único perfil efectivo de Terreno por persona en esta entrega. No hay perfiles FSM distintos por empresa ni una lista de roles FSM simultáneos.

- `TECNICO` y `JEFE_TECNICO` operan únicamente en esa empresa. Ignorar o rechazar una empresa activa diferente según la política nativa, sin ampliar su alcance.
- Solo `TERRENO / ADMIN` conserva el cambio de empresa validado por FSM mediante `X-Empresa-Activa`. `id_empresa` es su empresa base, no elimina esta facultad administrativa existente. Validar que la empresa solicitada exista y esté permitida por la política FSM.
- `CRM / Administrador` no es `TERRENO / ADMIN`. Si no existe concesión `TERRENO`, esa cuenta gestionada no puede entrar a FSM, aunque conserve un nombre Administrador en `usuario_rol` por historial.
- Nunca elegir el primer rol global, ni traducir Comercial o Soporte a permisos de FSM para una identidad gestionada.

## Identidad gestionada frente a heredada

Tabla de control: `public.g8_usuario_gestion_accesos`, con `id_usuario` como clave primaria y `version` entera para concurrencia administrativa.

Su existencia determina la interpretación:

1. Existe registro de gestión y concesión TERRENO válida: usar solo esa concesión.
2. Existe registro de gestión, pero falta TERRENO: acceso revocado/no concedido; denegar. No volver a los roles globales.
3. No existe registro de gestión: cuenta heredada. Su compatibilidad anterior se mantiene temporalmente hasta revisar e incorporar sus accesos. No atribuir a esta rama una separación ya aplicada a todas las cuentas antiguas.
4. Error de lectura: denegar temporalmente y registrar el fallo; no convertirlo en permiso global.

La migración SQL no adopta cuentas automáticamente. CRM incorpora una existente solo por una acción explícita de revisión, con `adoptLegacy=true`, `accessVersion=0` y concesiones elegidas. Conserva ID, contraseña y filas globales históricas. Esta acción exige que CRM, G1 y G3 figuren preparados; antes deben estar actualizados sus consumidores y selectores. Antes de certificar la separación de administradores, revisar e incorporar también las cuentas antiguas que deban dejar de heredar ADMIN de FSM.

## Consulta de referencia

Usar consulta parametrizada con el ID extraído de un token verificado por FSM. Este ejemplo no valida la firma ni reemplaza las restricciones operativas:

```sql
SELECT u.id_usuario, u.nombre_usuario, u.id_empresa AS empresa_base,
       u.activo, u.fecha_eliminacion, u.acceso_pendiente,
       COALESCE(u.version_sesion, 0) AS version_sesion,
       u.debe_cambiar_password, u.es_password_temporal,
       (g.id_usuario IS NOT NULL) AS gestion_central,
       g.version AS version_accesos,
       a.perfil, a.id_empresa AS empresa_acceso
FROM public.usuario AS u
LEFT JOIN public.g8_usuario_gestion_accesos AS g ON g.id_usuario = u.id_usuario
LEFT JOIN public.g8_usuario_acceso_modulo AS a
  ON a.id_usuario = g.id_usuario AND a.modulo = 'TERRENO'
WHERE u.id_usuario = $1;
```

Rechazar cuenta inexistente, `activo` distinto de true, borrado lógico o `acceso_pendiente=true`. Para una identidad gestionada, verificar `perfil` permitido y `empresa_acceso = empresa_base`. `version_accesos` es control de formularios CRM; no es la versión de JWT.

## Invitación y contraseña

CRM escribe explícitamente al crear una cuenta invitada gestionada:

```text
activo = false
acceso_pendiente = true
debe_cambiar_password = false
es_password_temporal = false
```

No confiar en defaults de la base. El hash inicial es aleatorio y no se entrega como contraseña temporal. Mientras esté pendiente no debe aparecer en la selección de técnicos asignables.

Al aceptar el enlace de uso único, CRM establece el hash bcrypt de la clave final y escribe de forma explícita:

```text
activo = true
acceso_pendiente = false
debe_cambiar_password = false
es_password_temporal = false
```

Además invalida el enlace, limpia el bloqueo aplicable e incrementa `usuario.version_sesion`. Esto no crea una sesión común ni cambia la pantalla de ingreso de FSM. Una cuenta ya gestionada debe conservar esta limpieza aunque se suspendan las nuevas escrituras centrales mediante configuración.

Las cuentas heredadas que realmente tengan contraseña temporal conservan su flujo obligatorio hasta resolverlo. El cambio propio de clave en FSM debe poner ambas marcas en false e incrementar atómicamente la versión de sesión compartida.

## Sesiones HTTP y paneles en tiempo real

FSM mantiene su verificación de firma y expiración. Los nuevos JWT deben incluir la versión `usuario.version_sesion` leída al autenticar; comparar con la versión actual en cada petición. Un token heredado sin versión se interpreta como cero, sin convertirlo en bypass para cuentas con versión superior.

La autorización utiliza el perfil y la empresa actuales de la consulta anterior, no los valores antiguos del JWT. No confiar en el header de empresa para conceder ADMIN.

Para WebSocket/SSE o canales equivalentes:

- Validar token, cuenta, concesión, empresa y versión al conectar/suscribir.
- Revalidar antes de cada acción recibida y antes de enviar información protegida a cada destinatario. Una suscripción abierta no conserva permisos indefinidamente.
- Al detectar desactivación, borrado, revocación, cambio de versión/perfil o cambio que invalide el alcance: cancelar la suscripción o conexión y retirar sus grupos/salas anteriores. No enviar primero un último payload protegido.
- Un error al revalidar suspende las entregas; no utilizar como alternativa los roles del momento de conexión.
- Si una conexión permanece ociosa, revalidar también durante su heartbeat; el intervalo y el mecanismo concreto deben quedar documentados y probados por G3. No se afirma una latencia de desconexión no implementada.
- Una recuperación de contraseña o cambio de acceso incrementa la versión global; las concesiones ajenas se conservan, pero los consumidores deberán rechazar sesiones anteriores según ese contrato.

Estos son requisitos para la adaptación ofrecida por Terreno. El CRM no modifica los paneles ni los JWT de FSM en su repositorio.

## Selectores y cierre de integración

Los técnicos gestionados deben listarse por concesión TERRENO/TECNICO, cuenta activada y vigente, y empresa autorizada. Conservar `id_usuario`, alias y RUT para asignaciones, cierres, equipos y auditoría. No exigir una fila global Terreno para las cuentas nuevas gestionadas.

Pruebas conjuntas requeridas:

1. CRM-Administrador sin TERRENO no entra a FSM; cuenta antigua incorporada explícitamente tampoco hereda su rol global anterior.
2. Técnico/Jefe reciben solo su empresa; solo TERRENO/ADMIN puede seleccionar otra empresa válida según la política nativa.
3. Antes de activar no hay login ni asignación de OT; después se conserva el mismo ID y no se solicita un cambio de clave duplicado.
4. Cambio de perfil/empresa, revocación y desactivación afectan HTTP y conexiones ya abiertas; no se filtra un evento de otra empresa tras el cambio.
5. Recuperación y cambio propio de contraseña invalidan tokens anteriores en todos los consumidores correspondientes.
6. OT, historial, equipos e integraciones conservan sus IDs; las cuentas no se recrean.

Solo después de adaptar y verificar G3 se añade TERRENO a `CENTRAL_USER_READY_MODULES`. Retirar la administración local de cuentas después de validar la vía central. No cerrar SC-168 por la sola publicación de este contrato.
