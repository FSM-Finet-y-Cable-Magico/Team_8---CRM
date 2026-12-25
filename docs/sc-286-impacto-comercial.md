# SC-286 · Comparación de límites de deuda

**Pendiente de acuerdo comercial.** La única entrega ejecutable de esta historia es el [simulador local](sc-286-simulador.html). Abrir el archivo descargado con un navegador. Funciona sin conexión, sin consultar clientes ni alterar el CRM. El formulario se limpia al cerrar. Los datos del botón de ejemplo son ficticios y no representan una recomendación.

## Preparar el acuerdo con Comercial

1. Abrir una copia por empresa. Indicar la unidad de cálculo, el monto en pesos chilenos o la cantidad de documentos, o ambos. Elegir si cuentan los impagos o solo los vencidos. El simulador usa días corridos completos después del vencimiento efectivo. Si se requieren días hábiles, dejarlo como decisión para una versión posterior.
2. Comparar los extremos de cada límite con la igualdad habilitada y deshabilitada. Para aislar el efecto de un límite, dejar el otro vacío. Comparar también la condición conjunta y la alternativa. Con un máximo de cero documentos, el primer documento con saldo positivo ya supera el máximo.
3. Revisar dos domicilios y varios servicios. La simulación usa una factura por servicio. Si un mismo documento cubre varios servicios y no existe un desglose validado, pedir una decisión sobre su distribución, sin contar el documento completo en cada servicio.
4. Registrar cómo tratar cargos, historial anterior, abonos pendientes de conciliación y convenios vigentes o atrasados. Un abono confirmado reduce el saldo del documento asociado. Los convenios quedan en revisión hasta decidir si contar cuotas vencidas, capital pendiente u otra base. Evitar sumar factura y cuotas del mismo convenio.
5. Completar la acción, responsable, plazo, vigencia y excepciones. Indicar quién aprueba cada excepción, su alcance y cuándo vence. Guardar el PDF con el resultado acordado por empresa y adjuntarlo a la historia una vez aprobado. Si queda un punto abierto, indicar responsable y fecha de resolución. No adjuntar datos personales.

## Impacto previsto si Comercial aprueba la regla

| Área | Posible cambio posterior | Comportamiento que se conserva ahora |
| --- | --- | --- |
| Clientes | Mostrar los motivos para revisar una contratación por empresa y unidad elegida. Identificar el contrato o servicio afectado. | No bloquear el alta, la atención ni la contratación. |
| Libro de control | Calcular con saldo exigible, fecha efectiva y pagos confirmados. Explicar qué documentos originan la alerta y cuándo deja de aplicar tras un abono. | No modificar deuda, estados de factura, convenios ni el criterio de suspensión. |
| Portal | Si se aprueba mostrar un aviso, obtener la misma evaluación del CRM y limitarla al titular y la empresa. | Mantener saldo, pago parcial, cuotas y pago completo disponibles. |
| Avisos | Definir destinatario, canal autorizado, oportunidad y frecuencia. Revalidar el saldo antes de notificar y evitar duplicados. | El simulador no genera mensajes ni modifica colas de envío. |
| Operación | Registrar la versión de la regla, empresa, fecha, motivo y autorizador de la excepción. Revisar discrepancias y saldos sin detalle. | La suspensión sigue requiriendo confirmación humana por contrato. |

La implementación futura deberá reutilizar `invoiceBalance` para cada documento y contrastarse con `evaluateSuspension`. La elegibilidad de suspensión ya descarta facturas cerradas, saldos no cobrables y convenios activos, y respeta las prórrogas aprobadas. El límite comercial cumple otra función. Antes de habilitarlo, comparar la matriz firmada con casos ficticios, verificar aislamiento entre empresas y pedir aceptación comercial sin cortes ni envíos automáticos.

## Repetir QA

Ejecutar `node --test scripts/sc286-limites.test.mjs`. Las pruebas usan el motor incluido en el HTML. Para la revisión visual, abrir el archivo, elegir el ejemplo, variar criterios, imprimir y limpiar.
