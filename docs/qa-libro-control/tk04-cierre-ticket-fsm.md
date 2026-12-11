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

El ID se valida contra la solicitud y empresa del usuario; los datos se obtienen de G3. Tanto este endpoint como el webhook intentan completar la baja después de guardar la evidencia, siempre que el finalizador esté habilitado.

La aplicación mantiene el finalizador existente y requiere WITHDRAWAL_FINALIZE_ENABLED=true. Debe comprobarse la configuración efectiva antes de la prueba; no se habilitan flags desde este cambio. El aviso vuelve a comprobar la aprobación en G3 antes de aplicar la transacción comercial, con el actor de sistema auditable SISTEMA_G8_CIERRE_RETIROS. Si falla esa comprobación o la aplicación, conserva la evidencia y responde 503 para permitir reintentos idempotentes. Con el finalizador deshabilitado informa finalizacion=DESHABILITADA y no cambia el servicio.

El seguimiento periódico sigue condicionado a WITHDRAWAL_TRACKING_ENABLED, pero no es requisito para aplicar un aviso aprobado. También se conserva `POST /api/service-withdrawals/{idSolicitudRetiro}/finalize` para una recuperación administrativa acotada.

La deuda se conserva. El retorno a Prospectos depende de que no queden otras relaciones operativas en la empresa. Si existen contratos pendientes, se conservan y se recalcula el estado del cliente según ellos. Al terminar la última relación, el excliente sale del listado operativo de Clientes, pero mantiene su identidad, detalle histórico y documentación.

La ficha del contrato muestra la última OT atribuida al servicio. Una orden creada por FSM con solo id_ticket se incorpora a la consulta contrastando ticket, empresa, cliente y servicio, sin escribir referencias en la tabla compartida de órdenes. La instalación histórica conserva su sección. No se modifican puertos, inventario físico ni la lógica de cobros desde el receptor.

## Verificación local

- Compilación y lint del backend aprobados.
- Suite completa del backend: 2.658 pruebas aprobadas; 65 omitidas por su configuración específica. Incluye recepción autenticada, aplicación al recibir el aviso sin temporizador, finalizador deshabilitado, reintentos, alcance de empresa y consultas de clientes y órdenes.
- Después de ajustar la capacidad informada al formulario para distinguir finalización por aviso de seguimiento periódico, las tres suites afectadas se repitieron: 96 pruebas aprobadas.
- Suite completa del frontend: 482 pruebas aprobadas, incluidas tres de la última OT, instalación histórica y servicio en Baja.
- `node scripts/g8-morosidad-lifecycle-qa.cjs`: 17 escenarios aprobados en un PostgreSQL nuevo, aislado en loopback, con rol de aplicación y G3 simulado. Incluye baja por ticket, cierre idempotente, deuda intacta, retorno a Prospectos, exclusión del listado operativo con historial accesible, consulta de la OT sin modificar su referencia compartida y conservación de otros contratos pendientes.
- Sin migración ni cambio de configuración. Las pruebas locales no certifican el cierre real de una OT en la VPS.
