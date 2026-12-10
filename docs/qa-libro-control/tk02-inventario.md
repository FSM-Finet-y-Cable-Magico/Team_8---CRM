# TK02 — Inventario, disponibilidad y validación de G1

Historia: [SC-96 / TK02](https://app.shortcut.com/doblepera/story/96).
Rama local: `fix/TK02`, copia independiente de main CRM `e4e4239f4c0961f11330ded5b177e78bae95f630`.
Fecha de revisión: 3 de diciembre de 2026. Responsable de historia: Jean Guerrero; revisor: Benjamín.
Los cambios de TK04 y SC-87 se conservan en sus copias y ramas.

## Fuente de verdad y contrato disponible

G1 main verificado: `565f91d3b5ab481b415c910ca5584fc81b030dc3`.
Se revisaron el controlador, el servicio y las pruebas de Inventario de esa versión; esto
confirma el contrato implementado en el repositorio, no su despliegue ni una ratificación nueva del equipo.

- [Rutas y scope por empresa](https://github.com/FSM-Finet-y-Cable-Magico/Team_1-Inventario-y-Bodega/blob/565f91d3b5ab481b415c910ca5584fc81b030dc3/codigo/backend-inventario/src/integraciones/integraciones.controller.ts).
- [Definición de stock y consulta por serie](https://github.com/FSM-Finet-y-Cable-Magico/Team_1-Inventario-y-Bodega/blob/565f91d3b5ab481b415c910ca5584fc81b030dc3/codigo/backend-inventario/src/integraciones/integraciones.service.ts#L242).
- [Guía de integración, acuerdos sc-158 y sc-159](https://github.com/FSM-Finet-y-Cable-Magico/Team_1-Inventario-y-Bodega/blob/565f91d3b5ab481b415c910ca5584fc81b030dc3/docs/13-guia-global-endpoints-4-grupos.md).

Todas las consultas G1 usan `X-API-KEY` entre servidores y `id_empresa` explícito.
El navegador usa su JWT del CRM; nunca recibe la clave de Inventario.

| G1 | Ruta consultiva CRM | Dato presentado |
|---|---|---|
| `GET /api/integraciones/tipos-equipo` | `/api/integrations/g1/equipment-types` | Catálogo y número de tipos, nombre, categoría, marca/modelo, identificación y garantía estándar |
| `GET /api/integraciones/stock` | `/api/integrations/g1/stock` | Disponibles y asignados/reservados por tipo; unidades físicas y consumibles separados |
| `GET /api/integraciones/unidades/:serie` | `/api/integrations/g1/units/:serial` | Ficha de la unidad y campos informados por G1 |

El endpoint de stock admite `id_empresa`, `id_tipo_equipo` y `categoria` y devuelve
`{success:true,data:[...]}`. No tiene filtro de bodega en esta implementación: sus cantidades
se agregan para la empresa. No se supone que acepte un filtro de bodega ni que informe su nombre.

| Campo G1 → proyección CRM | Presentación y significado |
|---|---|
| `id_tipo_equipo`, `id_empresa` | Asociación al tipo de la empresa elegida; se rechazan respuestas ajenas y tipos duplicados |
| `requiere_serie_individual: true` | Equipos físicos con serie; cantidades enteras |
| `disponible` de equipos con serie | Unidades en estado **En bodega**, calculadas por G1 |
| `reservado` de equipos con serie | Unidades **Asignado a técnico**; no se suman a disponibles |
| `total` | Disponible + reservado; no representa todas las unidades históricas o instaladas |
| `requiere_serie_individual: false`, `unidad_medida` | Consumibles por cantidad; conservar decimales y unidad, sin agregarlos al contador físico |
| `disponible` de consumibles | Suma de `cantidad_disponible` de bodegas hecha por G1; no recalculada desde tablas del CRM |
| Cantidad ausente o tipo faltante | **No informado**; no se sustituye por cero |
| Cantidad cero explícita | **0** o **0 unid.**, según el contexto |
| Cantidad negativa, inválida, fraccionaria para serie o total inconsistente | Consulta fallida, sin mostrar un agotamiento ficticio |
| Marca, modelo, MAC, fechas, garantía, asignación de unidad | Se conserva la proyección explícita existente; lo ausente es **No informado** |
| `id_bodega_actual` | Bodega por ID; no se inventa un nombre |

## Cambios implementados en CRM

- Adaptador HTTP y ruta de lectura de stock, con autenticación, scope, filtros y normalización de errores existentes.
- Proyección explícita de cantidades y clasificación. No se escriben unidades, estados o stock de G1.
- Catálogo, existencias y ficha por serie consultan de forma independiente: un fallo de stock no impide consultar una serie.
- Resumen separado de tipos, unidades disponibles y unidades asignadas a técnicos. Los filtros del catálogo también delimitan el resumen.
- Los consumibles conservan su unidad en cada fila; no se suman metros o cantidades al número de equipos con serie.
- Si falta una fila necesaria, el total físico queda **No informado**, en lugar de presentar una suma parcial como completa.
- Botón de actualización, fecha de consulta, reintento y descarte de respuestas tardías al cambiar de empresa.
- Se alinearon los permisos de las tres rutas consultivas con los grupos existentes de Inventario y consulta comercial.
  La pantalla ya era visible para Inventario y Terreno, pero la API rechazaba esos perfiles. No cambian los permisos de escritura.
- Las lecturas devuelven `consultadoEn`; se retira el literal fijo `G1_REAL_SMOKE_PASS`, que no acreditaba una consulta real.

## Diagnóstico real del ambiente disponible

1. Se inspeccionaron solo los indicadores de configuración del backend Docker del localhost de presentación:
   `G1_INTEGRATION_ENABLED=false`, URL y clave ausentes. Esto explica **Inventario no disponible** en ese localhost.
   No se alteró su configuración ni se sustituyeron sus existencias por datos de prueba.
2. Se ejecutaron consultas reales de solo lectura con la configuración privada del backend local.
   Catálogo y stock devolvieron **404 para ambas empresas**. No se publican URL ni claves.
3. Un 404 de serie bajo esa misma configuración no acredita un recurso inexistente, porque las rutas válidas
   tampoco respondieron correctamente. La validación negativa real sigue pendiente.
4. No había una serie de prueba conocida configurada. No se pudo comprobar una ficha real con respuesta 200.

Reportes saneados: `tmp/tk02-g1-real-company1.json` y `tmp/tk02-g1-real-company2.json`.
La URL/configuración y versión desplegada deben confirmarse con Javier/equipo de Inventario.
No habilitar una fuente alternativa ni construir stock desde el catálogo o desde tablas locales para ocultar el fallo.

## Pruebas y revisión visual

- Regresión general: 2.588 pruebas backend aprobadas, 65 omitidas por las suites existentes, y 476 pruebas frontend aprobadas.
- Backend: pruebas de proyección y cliente más HTTP real del CRM con JWT, roles, scope y proveedor G1 **simulado** en loopback.
- Frontend: datos completos, parciales, vacíos, cero, errores, inconsistencias, consumibles, filtros, reintentos,
  consultas por serie y respuesta tardía de la empresa anterior, incluso cuando el transporte ignora el aborto.
- Compilaciones backend y frontend y lint de los archivos modificados.
- Revisión visual con fixtures claramente identificadas, en escritorio, 768 px y 390 px; sin desbordamiento horizontal móvil.
  La vista de QA no certifica cantidades reales ni reemplaza la aceptación de Benjamín.

Comandos desde la raíz:

```powershell
npm run build -w backend
npm run build -w frontend
npm run test -w backend -- --runInBand
npm run test -w frontend
node scripts/tk02-validate-g1-readonly.cjs --env-file RUTA_PRIVADA --company 1 --serial SERIE_QA_FINET --output tmp/tk02-g1-real-company1.json
node scripts/tk02-validate-g1-readonly.cjs --env-file RUTA_PRIVADA --company 2 --serial SERIE_QA_CABLE --output tmp/tk02-g1-real-company2.json
```

El verificador real solo hace GET y emite estados/campos saneados. No imprime claves, URL,
series, MAC, nombres de bodega ni asignaciones. Un resultado simulado no sirve para cerrarlo.

## Para cerrar la historia

- [ ] Confirmar URL, versión desplegada y autorización S2S con G1 para las dos empresas.
- [ ] Recibir una serie de prueba conocida por empresa y verificar catálogo, stock y ficha reales.
- [ ] Contrastar las cantidades con G1 y ratificar la definición disponible/asignado/consumible con su responsable.
- [ ] Verificar recurso inexistente, falta de permisos e indisponibilidad sobre rutas reales confirmadas.
- [ ] Benjamín revisa catálogo, ficha y disponibilidad antes de Done.

Estado: implementación CRM y pruebas locales preparadas; aceptación de integración real pendiente.
No corresponde marcar TK02 como Done mientras catálogo y stock respondan 404 en la configuración disponible.
