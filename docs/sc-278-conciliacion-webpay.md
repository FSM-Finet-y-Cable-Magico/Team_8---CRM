# SC-278 · Conciliación de pagos Webpay

[Historia y criterios de aceptación](https://app.shortcut.com/doblepera/story/278). Prueba local con CRM sobre develop 6a823755 y [Portal 582d6b9](https://github.com/FSM-Finet-y-Cable-Magico/finet-clientes/tree/582d6b99da32dfdb0ab150c49d35200329e24b34). Piloto desactivado por defecto.

## 1. Responsabilidades

- Portal verifica la respuesta de Webpay. Mantener los dos contratos de registro. En el pago corriente envía los datos de empresa y cobro a `POST /api/integrations/g2/payments`. En `POST /api/billing/payments` envía además la cuota o el convenio y la empresa procede de la sesión. La pasarela escrita por un operador no demuestra la procedencia del pago. Por eso se exige además un aviso del servidor G2 con su clave y alcance de empresa.
- CRM conserva Billing como único registro del pago, del saldo y de su imputación. Conservar la validación de empresa y titular, la comparación de reintentos y la auditoría existentes. Un fallo posterior del emisor no revierte el pago.
- El [comprobante de G2](https://github.com/FSM-Finet-y-Cable-Magico/finet-clientes/blob/3ca3eab972aaaa21c57de9ddb9e901df7ea69f09/apps/controller/src/common/comprobantes/comprobante-pago.service.ts#L154-L193) es un PDF local que puede quedar como data URL en pago.comprobante_pdf_url. G8 acepta HTTPS en su consulta de comprobante. No devolver esa data URL como redirección ni sobrescribirla con el DTE. Mantener separados el comprobante local, la evidencia válida del operador y el documento tributario. Confirmar con G2 la disponibilidad de la referencia original.
- Facturación.cl procesa el documento y permite recuperar el PDF. Solo el CRM coordina la emisión. El Portal consulta por pago, verifica antes al titular y a la empresa y conserva su propia descarga. No compartir credenciales con el navegador.

## 2. Decisiones de negocio pendientes

Por RUT emisor, pedir a Contabilidad el [modelo declarado ante el SII](https://www.sii.cl/destacados/operacion_iva/), tratamiento del canal, período y momento de emisión de servicios recurrentes, tipo de documento, regla de abonos, convenios, reversas y responsable de correcciones. Si se documenta al devengo del período, el evento de emisión se origina en ese ciclo y Webpay solo concilia. Pedir ejemplos despersonalizados de una cuenta mensual, su pago y su respaldo, incluidos documentos previos a la migración.

La simulación solo propone una boleta para una operación completa, pagada una vez, sin documento previo, con perfil y datos válidos y regla explícita de emisión al pago. No supone una política por omisión. Una cuenta de $19.990 con dos pagos de $9.995 y una boleta previa debe mostrar el mismo folio para ambos. Sin documento previo y sin regla de abonos se deriva a revisión.

## 3. Prueba conjunta con G2

### Matriz de decisión por empresa en pruebas

Cada emisor debe confirmar por escrito el tratamiento del período, voucher, abonos, convenios, reversas y documento de origen. Registrar la empresa, el responsable, la fecha de vigencia y la evidencia de aprobación antes de considerar una salida real. Ningún valor de esta matriz habilita producción.

| Valor en `G8_WEBPAY_RULES` | Caso con pago completo confirmado y sin respaldo previo | Resultado |
| --- | --- | --- |
| Ausente | No existe acuerdo o la regla cambió entre el pago y su confirmación | Revisión sin emisión. |
| `PERIODIC` | La venta se documenta en su ciclo de facturación | Revisar el período sin emitir por el pago. |
| `VOUCHER` | Falta validar la referencia al voucher original | Revisar el comprobante. No asumir su validez por la presencia de un PDF. |
| `RECEIPT_ON_FULL_PAYMENT` | Una venta pagada en su totalidad, sin convenio ni abonos y con datos válidos | Candidato a boleta solo en simulación o emisión en sandbox. |

Para ensayar el último caso con datos ficticios, configurar en todas las réplicas `G8_WEBPAY_RULES={"1":"RECEIPT_ON_FULL_PAYMENT"}` junto al ambiente del paso 2. La regla se registra con el pago. Una regla nueva no autoriza pagos anteriores. Si se retira la autorización, el trabajador deja de despachar tareas pendientes de este piloto. Revisar esas tareas antes de restituirla. La configuración por sí sola no inscribe una empresa en el piloto.

La cobertura ya documentada tiene prioridad sobre la nueva emisión. Los abonos, antecedentes inciertos y reversas requieren revisión. Una reversa posterior conserva la referencia al folio. Este piloto no emite notas de crédito ni modifica deudas para resolver una reversa.

### Coordinación pendiente con Portal

El [servicio de Portal](https://github.com/FSM-Finet-y-Cable-Magico/finet-clientes/blob/582d6b99da32dfdb0ab150c49d35200329e24b34/apps/controller/src/pagos/pagos.service.ts#L402) llama a `AvisoPagoService.confirmar` después del registro. La rama de G2 usa `confirmacion-{idPago}` y vuelve a intentar cada diez minutos los avisos pendientes de los últimos 30 días. Confirmar la revisión desplegada antes de probar. Un estado `RECIBIDO` acredita la entrega del aviso. Hay que consultar por separado la decisión tributaria de G8.

El servidor de Portal debe conservar el ID de pago que devolvió CRM y un identificador estable de evento. Si falla la entrega del evento, reintentar el mismo aviso con idénticos datos. Conciliar el pago registrado antes de repetir cualquier cobro. Una reversa tiene su propio identificador y conserva el ID del pago original. Verificar que el Portal informe un estado pendiente durante la espera y no publique un folio de pruebas como documento válido.

### Secuencia de verificación

1. En una base de pruebas verificar si está instalada `db/g8/migrations/006_webpay_reconciliation.sql` y aplicarla como propietario solo si falta. Si el backend usa el rol g8_app, verificar también `006_webpay_reconciliation.grants.sql`. Solo G8 lee e inserta en el esquema privado. G2 usa sus permisos sobre las tablas compartidas.
2. En todas las instancias de G8 del ambiente de prueba configurar `G8_WEBPAY_PILOT={"1":"simulate"}` para la empresa de ejemplo. Mantener deshabilitada la emisión real. Al iniciar se verifican los permisos para los avisos. Sin la variable o con `{}` se conserva la operación anterior. No combinar versiones distintas del backend en el piloto.
3. Registrar un pago nuevo de Webpay de integración con fecha, orden y autorización. Usar la ruta habitual según corresponda. El CRM guarda la marca del piloto en la auditoría del pago y espera la confirmación. El valor de pasarela debe ser `webpay`, sin distinción de mayúsculas. No se incorporan pagos históricos.
4. Con el identificador recibido en `data.id_pago` o `payment.idPago`, el servidor de Portal llama a `POST /api/integrations/g2/payments/9001/events` con X-API-KEY y JSON. Ejemplo ficticio de confirmación.

```json
{
  "id_evento": "qa-confirmacion-9001",
  "tipo": "CONFIRMACION",
  "id_empresa": 1,
  "id_pago": 9001,
  "id_factura": 4,
  "codigo_transaccion": "F4-qa001",
  "codigo_autorizacion": "123456",
  "monto": 19990,
  "fecha_pago": "2026-10-02T14:30:00Z",
  "estado_webpay": "AUTHORIZED",
  "codigo_respuesta": 0
}
```

Respuesta esperada para un cobro mensual completo de tipo boleta con datos válidos, sin respaldo previo y con la regla de prueba `RECEIPT_ON_FULL_PAYMENT` vigente tanto al registrar como al confirmar.

```json
{"success":true,"data":{"id_evento":"qa-confirmacion-9001","id_pago":9001,"duplicado":false,"decision":"RECEIPT_CANDIDATE","ambiente":"simulate"}}
```

- **HTTP 200** confirma la recepción y decisión inicial. No certifica una emisión. Una repetición idéntica devuelve `duplicado: true`. Si se pierde la respuesta o hay un 5xx, reintentar el mismo aviso con el mismo identificador. Nunca repetir el cobro.
- **HTTP 400** indica formato o estado inválido. Revisar fechas con zona horaria, importes enteros en pesos y coincidencia de ruta y cuerpo. **401/403** requiere revisar credencial y empresas. **404** indica piloto inactivo o pago fuera del alcance. **409** requiere conciliación por diferencias, reutilización del identificador, confirmación repetida con otra referencia o reversa excesiva.
- Consultar `GET /api/integrations/g2/payments/9001/tax-document?id_empresa=1`. El Portal debe validar el titular y la empresa antes de consultar. Mantener disponible el comprobante del Portal. Durante la espera se informa PENDIENTE. Un folio manual previamente registrado puede tener URL nula. Los documentos de sandbox nunca aparecen como boletas válidas en esta ruta.

## 4. Reversas y anulaciones

Propuesta a confirmar con G2. Usar la misma ruta y los datos originales del pago con un identificador nuevo por movimiento. Conservar fecha_pago y enviar fecha_reversa. El monto corresponde a lo revertido en ese movimiento, no al acumulado.

```json
{
  "id_evento": "qa-reversa-9001-1",
  "tipo": "REVERSA",
  "id_empresa": 1,
  "id_pago": 9001,
  "id_factura": 4,
  "codigo_transaccion": "F4-qa001",
  "codigo_autorizacion": "123456",
  "monto": 5000,
  "fecha_pago": "2026-10-02T14:30:00Z",
  "fecha_reversa": "2026-10-03T16:00:00Z",
  "estado_webpay": "PARTIALLY_NULLIFIED",
  "codigo_respuesta": 0
}
```

Para REVERSED o NULLIFIED, el total revertido debe completar el monto original. Si el aviso llega antes de la confirmación, queda registrada la reversa y se impide despachar el documento. Una vez iniciado el envío, el resultado queda sujeto a revisión. G8 no modifica deuda ni emite notas de crédito a partir de estos avisos. Falta el acuerdo contable.

## 5. Resultado de la conciliación

| Resultado | Acción de G8 |
|---|---|
| RECEIPT_CANDIDATE | En simulate solo registra la decisión. En sandbox prepara una boleta de prueba si hay perfil y datos válidos. |
| LINK_EXISTING | Asocia el respaldo que cubre la factura completa. Dos cuotas pueden compartir el mismo folio. Al consultar se vuelve a comprobar que siga vigente. |
| REVIEW_INSTALLMENTS o REVIEW_HISTORY | Revisar abonos, cuotas, historial incompleto, referencias o documentos incompatibles. |
| REVIEW_ORIGIN, REVIEW_DOCUMENT_TYPE o REVIEW_FISCAL_DATA | Revisar origen, familia documental, perfil y datos del receptor. |
| REVIEW_REVERSAL o RECONCILE_PROVIDER | Revisar la reversa o el resultado anterior antes de decidir una corrección. |

Para la segunda prueba usar una empresa de laboratorio con `G8_WEBPAY_PILOT={"1":"sandbox"}`, integración Facturación.cl habilitada, perfil aprobado y credenciales de pruebas para esa empresa. Usar **nuevos** pagos ficticios. El proceso habitual del CRM recoge la tarea después de la transacción. El piloto no admite production ni envía correos reales. Un comprobante local no acredita por sí solo que la venta esté documentada. En Libro de control, revisar el folio, la simulación o la reversa por pago.

Para suspender el despacho, pasar de sandbox a simulate en todas las instancias y revisar los pendientes. Quitar la variable restablece el flujo anterior para nuevos pagos. No eliminar la bitácora de eventos. Antes de producción faltan la aprobación del criterio por emisor, la clasificación del voucher, la coordinación de reversas y la prueba conjunta.

## 6. Reproducción local

En la raíz del CRM con las dependencias y Prisma Client generados, ejecutar en Windows con PostgreSQL 15 instalado.

```powershell
npm run build -w backend
node scripts/sc278-webpay-postgresql-qa.cjs
node --test frontend/tests/control-book-payment.test.mjs
```

El script crea y verifica una base temporal en loopback, usa datos sintéticos, bloquea conexiones externas y detiene el clúster al finalizar. Cubre concurrencia, discrepancias, cuotas, anulación del respaldo, reversas, aislamiento, recuperación del PDF y resultado incierto. El transporte de Facturación.cl se simula y no se contacta a Webpay.

## Prueba conjunta local

Con el backend de CRM compilado, apunta `SC278_PORTAL_DIR` a la carpeta `apps/controller` de una copia de confianza de Portal con dependencias, cliente Prisma generado y compilación en `dist/src`. Ejecuta el mismo script. Sin esa variable se ejecutan solo los casos de CRM.

El cliente de G2 registra un pago sintético por HTTP local. Su servicio CU-52 guarda el comprobante en el mismo pago. Se verifica que los bytes coincidan y que el titular y la empresa correspondan. Se simula un 503, se invoca la tarea de reintento de G2 y se procesa la cola de G8. Se espera un solo pago y una emisión simulada. El folio de prueba queda oculto en Portal. Para cuotas y convenio completo, la prueba registra mediante Billing y comprueba el aviso de G2. Falta validar el login comercial, el retorno de Webpay, el correo, los temporizadores reales y Facturación.cl de pruebas.

En Libro de control, abre el documento de la factura o cuota pagada. Cada pago con PDF guardado permite descargar su comprobante. La ruta interna `GET /api/tax-documents/payments/:id/receipt` exige sesión y acceso de cobranza. El CRM acepta el formato de Portal de hasta 500 KiB. La consulta G2 de comprobante conserva las redirecciones HTTPS anteriores y devuelve solo disponibilidad para un PDF guardado en la base. La emisión usa los datos conciliados del pago y de la venta, sin leer el PDF.

Antes de la prueba conjunta hay que verificar la migración y permisos del CRM, la lectura de G2 y la escritura de G2 en las dos columnas del comprobante. Activar primero la simulación por empresa y verificar la ruta antes de pagar. G2 cierra un 404 como fuera del piloto. Las reversas anteriores al piloto requieren revisión manual. No habilitar emisión real ni reapertura automática de deuda.
