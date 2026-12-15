# SC-168: validación local de la primera implementación CRM

Fecha: 13-12-2026. Rama local `feat/SC-168-usuarios-centralizados`, base develop `f26c1d77` (incluye TK01). Se confirmó posteriormente que main `515d74f3` también contiene el commit de TK01. No se fusionó main dentro de esta rama ni se desplegó.

## Comprobaciones

- Prisma Client generado correctamente desde el esquema aditivo, sin conexión a base de datos.
- TypeScript backend: `tsc --noEmit --incremental false`, salida 0.
- TypeScript frontend: `tsc -b`, salida 0; etiquetas finales del formulario comprobadas nuevamente.
- Suite frontend completa: salida 0 tras corregir un selector de la prueba nueva. El formulario central y la edición se verificaron también en su archivo dirigido: 8/8 pasan.
- Usuarios, concesiones y guard: 3 suites / 44 pruebas pasan. Incluyen bloqueo de permisos globales en identidades gestionadas, error de lectura sin fallback, limpieza de marcas de contraseña, conflicto de versión, revocación acotada y protección del último administrador.
- La regresión backend completa detectó inicialmente la dependencia opcional de configuración del guard en módulos HTTP aislados; se corrigió y se actualizaron los dobles de persistencia para representar cuentas no gestionadas.
- Una segunda regresión general dejó 126 suites pasando y dos fallos de compatibilidad 401/403. Se corrigió el guard: una sesión válida sin permiso responde 403, conservando el contrato existente.
- Después de esa corrección, las 7 suites HTTP/guard afectadas pasan: 169 pruebas, sin fallos. No se suman esas pruebas con las anteriores porque se solapan.
- La regresión general omite 65 casos que requieren sus condiciones de integración. No se presenta la salida anterior con dos fallos como una ejecución completa verde de la versión final: los fallos quedaron cubiertos por la repetición dirigida posterior.
- `git diff --check` sin errores en la revisión local.

## Límites

Pruebas React con API simulada y suites unitarias/HTTP locales con dobles de persistencia y proveedores de prueba. No certifican migración sobre PostgreSQL real, instalación de permisos SQL, correos reales, aceptación visual ni acceso en los backends de G1/G3.

La migración y los flags no se aplicaron a la VPS o al localhost de presentación. Las cuentas existentes no se migran automáticamente. El contrato de consumidores está en `docs/sc168-central-user-access.md`; esos adaptadores deben implementarse y validarse en sus repositorios antes de marcar sus módulos como disponibles.

Estas comprobaciones preceden a la publicación de la rama para revisión con Jean y Benjamín. No se realizó merge o release durante la validación. SC-168 permanece en In Progress hasta completar la integración y aceptación.

## Continuación tras la confirmación de Terreno

Se añadió el contrato exacto de G3 en `sc168-terreno-contract.md`, incluida la validación de canales en tiempo real y la distinción entre empresa base y selección de empresa de TERRENO/ADMIN. La implementación CRM incorpora revisión explícita de cuentas heredadas con ID y contraseña conservados, bloqueada hasta preparar todos los consumidores. La limpieza de marcas temporales también se mantiene para cuentas gestionadas cuando se suspenden nuevas escrituras centrales.

Validación de esta continuación: 3 suites dirigidas de backend, 47 pruebas pasan; formulario, 9 pruebas pasan; TypeScript backend y frontend, salida 0. No se repitió la regresión completa ni se ejecutaron pruebas en paneles FSM. La integración, permisos SQL y despliegue siguen pendientes.

## Corrección del contrato en CI — 15-12-2026

El PR falló antes de compilar, en `scripts/global-schema.test.mjs`: las tablas SC-168 de Prisma no estaban declaradas en `db/global/init-global.sql`. Se incorporaron al contrato, se actualizaron el hash y los conteos, y se regeneraron los artefactos de auditoría y readiness. También se hicieron explícitas las acciones `NO ACTION` de las FK para alinear Prisma, migración y contrato físico.

Las pruebas del esquema incluyen ahora paridad de columnas, nulabilidad, valores predeterminados, PK, FK y CHECK entre la migración SC-168 y el contrato. Las pruebas negativas mantienen el bloqueo ante columnas/PK/CHECK ausentes o acciones FK distintas. No se cambió la política de diferencias permitidas ni se omitió ningún control de CI. Esto no ejecuta la migración en una base real.
