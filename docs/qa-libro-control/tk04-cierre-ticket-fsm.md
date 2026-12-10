# TK04: cierre de baja derivada de un ticket en Terreno

Una OT BAJA creada al derivar el ticket compartido no lleva la correlación de una solicitud enviada por CRM. El receptor anterior rechazaba los `null` en request_id, trace_id e IDs de servicio/contrato antes de poder encontrar la solicitud. Asociar solo el número de OT mediante SQL no resolvía ese rechazo.

## Recepción

Se conserva el contrato de las bajas iniciadas por CRM. La alternativa acepta exclusivamente BAJA con ID interno positivo de ticket y todas las referencias del despacho ausentes. El código `TK-...` no sustituye ese ID.

El guard S2S conserva la API key y el alcance de empresa. El motor exige un ticket de término voluntario con solicitud y servicio ya vinculados en CRM, y contrasta empresa, cliente, RUT, contrato y servicio. No busca solicitudes por RUT ni crea órdenes adicionales. Un técnico informado como 0 en este aviso independiente se considera desconocido: nunca se usa como usuario CRM ni actor de auditoría.

Antes de vincular nada consulta, con la credencial existente de G3:

- `GET /api/integraciones/ordenes/:id/cierre?id_empresa=...`: verifica el contenido del cierre autorizado.
- `GET /api/integraciones/ordenes/:id?id_empresa=...`: exige BAJA de la misma empresa en estado COMPLETADA, con fecha coherente si se informa.

La OT, evidencia y auditoría se guardan en una transacción. Un reintento equivalente no duplica registros y otro contenido no sobrescribe el primero. No se simula un envío desde CRM: intentos sigue en cero. La cancelación local queda bloqueada para esta orden ya aprobada.

Un error transitorio o un cierre aún no publicado devuelve 503 para permitir el reintento de FSM. Datos inválidos o una correlación incompatible se rechazan sin modificar la solicitud.

## Recuperación y aplicación de la baja

Después del despliegue, un Administrador puede recuperar el cierre perdido mediante:

```http
POST /api/service-withdrawals/{idSolicitudRetiro}/reconcile-ticket-closure
Authorization: Bearer <sesion del Administrador>
Content-Type: application/json

{"idOt": 123}
```

El ID se valida contra la solicitud y empresa del usuario; los datos se obtienen de G3. Este endpoint registra evidencia, pero no aplica la baja.

La aplicación mantiene el finalizador existente y requiere WITHDRAWAL_FINALIZE_ENABLED=true. Debe comprobarse la configuración efectiva antes de la prueba; no se habilitan flags desde este cambio. Para una prueba acotada se puede usar `POST /api/service-withdrawals/{idSolicitudRetiro}/finalize` con Administrador después de verificar la evidencia. El seguimiento automático continúa condicionado a WITHDRAWAL_TRACKING_ENABLED.

La deuda se conserva. El retorno a Prospectos depende de que no queden otras relaciones operativas en la empresa. No se modifican puertos, inventario físico ni la lógica de cobros desde el receptor.

## Verificación local

- Compilación y lint del backend aprobados.
- 792 pruebas G3 aprobadas, incluidas 34 nuevas del contrato por ticket, recepción, guard S2S y ValidationPipe; 11 pruebas PostgreSQL de suites existentes se omiten por su configuración específica. Se conserva la regresión de instalación, reparación y retiros.
- `node scripts/g8-morosidad-lifecycle-qa.cjs`: 14 escenarios aprobados en un PostgreSQL nuevo, aislado en loopback, con rol de aplicación y G3 simulado. Incluye cuatro escenarios de BAJA derivada: sin aprobación, vínculo aprobado, duplicación/conflicto y aplicación idempotente con deuda intacta y retorno a Prospectos.
- Sin migración ni cambio de configuración. Las pruebas locales no certifican el cierre real de una OT en la VPS.
