# SC-290 · Prueba de recepción de WhatsApp por empresa

El objetivo es demostrar que el CRM reconoce la empresa receptora y registra cada mensaje una vez. El piloto conserva la empresa, el tipo, la hora de recepción y una huella del identificador del mensaje calculada por empresa. El teléfono del remitente, el identificador original, el texto y los archivos quedan fuera de esta tabla. Las notificaciones de salida conservan su tratamiento anterior.

El piloto no descarga comprobantes, identifica clientes, aplica pagos ni responde al remitente. La vinculación de comprobantes se revisará en SC-295. La prueba local utiliza mensajes simulados.

## Alta de una línea nueva de FiNet

FiNet cuenta con una línea nueva sin WhatsApp y acceso administrativo al portafolio de Meta, según lo informado por el responsable del CRM. El acceso a la aplicación y la titularidad de los activos se comprueban por separado.

1. Revisar en [Meta para desarrolladores](https://developers.facebook.com/apps/) si existe una aplicación de FiNet con WhatsApp habilitado. Confirmar el portafolio y la cuenta empresarial de WhatsApp (WABA) antes de crear activos adicionales.
2. Ensayar el webhook con los activos de prueba de Meta si están disponibles. Usar una URL HTTPS pública del backend con certificado válido y la ruta `/api/webhooks/whatsapp`. Verificar que la respuesta al desafío sea el texto esperado y no la página de inicio del CRM.
3. Para el alta real, con autorización del titular, comprobar que la línea recibe SMS o llamadas. Completar la [verificación y el registro de Meta](https://www.postman.com/meta/whatsapp-business-platform/folder/zuoeksl/registration). Guardar el PIN de dos pasos bajo control de FiNet. El código de verificación del teléfono y el PIN no son variables del CRM.
4. Confirmar que la aplicación esté [suscrita a la WABA](https://www.postman.com/meta/whatsapp-business-platform/http-request/13382743-e881a918-9f78-4c2e-8410-c536c63987a0) para el campo `messages`. Inventariar todas las líneas de esa cuenta antes de suscribirla. Una línea desconocida puede causar el rechazo del lote completo. Al pasar de prueba a la línea nueva, reemplazar los identificadores de prueba y repetir el ensayo.

## Antes de intervenir la línea

- [ ] Confirmar con FiNet quién es titular de la línea, quién administra la cuenta empresarial y quién autoriza una prueba.
- [ ] Registrar cómo se usa hoy el teléfono y qué debe seguir funcionando durante la prueba. Acordar con el titular la modalidad de alta compatible, el horario y el procedimiento para volver al uso anterior. Si la continuidad es incierta, usar una línea de prueba independiente y dejar intacta la línea comercial.
- [ ] Confirmar la empresa asociada a cada línea, la aplicación, la cuenta de WhatsApp Business (WABA), los permisos y la versión de la API. Una misma línea no puede asignarse a dos empresas.
- [ ] Acordar quién controla la pausa, qué destinatario de prueba está autorizado y qué plantilla e idioma están aprobados para una eventual prueba de salida. Definir quién revisa la evidencia y cuánto tiempo se conserva.
- [ ] Mantener números, tokens, códigos, mensajes y capturas con datos reales fuera de Git, Shortcut y los registros del servidor. Revisar el registro de URL del proxy antes de validar el desafío.

## Repetir las pruebas locales

Desde la raíz, con las dependencias instaladas y el cliente Prisma generado, ejecutar en PowerShell

```powershell
npm run build -w backend
node -r ./scripts/qa-loopback-only.cjs ./node_modules/jest/bin/jest.js --config backend/jest.config.js --runInBand --silent --testPathPatterns="messaging|billing|suspension"
node scripts/sc290-whatsapp-postgresql-qa.cjs
```

La última prueba usa los binarios de PostgreSQL 15 en Windows y crea un clúster temporal en la interfaz local. Comprueba que la base está aislada antes de cargar el esquema y datos ficticios. Prueba entregas simultáneas con dos conexiones, separación entre empresas y rechazo cuando falta el permiso de escritura. No requiere acceso a Meta.

## Preparar el piloto en un entorno de pruebas autorizado

1. Revisar las columnas de la cola de notificaciones descritas en la [guía de envíos](i3-whatsapp-integration.md). El rol propietario aplica primero `db/g8/migrations/007_whatsapp_reception.sql` y luego `007_whatsapp_reception.grants.sql` en la misma carpeta para el rol `g8_app`. Se requiere `public.empresa`. La migración crea una tabla privada y no depende de la migración de Webpay.
2. Configurar en privado `WHATSAPP_COMPANIES`, la versión de Graph, `WHATSAPP_FINET_APP_SECRET` de la aplicación y `WHATSAPP_FINET_VERIFY_TOKEN` compartido con la configuración del webhook. Para recepción con salida pausada, dejar `WHATSAPP_FINET_ACCESS_TOKEN` vacío. Esto se refiere al backend del CRM. La administración de activos en Meta requiere sus propias autorizaciones. Confirmar que cada identificador de empresa existe en la base de pruebas.
3. Antes de activar Meta, revisar los avisos pendientes y pausar la salida para **todas** las empresas configuradas en el piloto. El modo simulado de Billing por sí solo no detiene la cola anterior. El ejemplo supone que solo se configuró la empresa 1.

```dotenv
BILLING_NOTIFICATION_MODE=mock
WHATSAPP_COMPANIES=[{"idEmpresa":1,"alias":"FINET","wabaId":"<ID_WABA>","phoneNumberId":"<ID_LINEA_META>","templates":{}}]
WHATSAPP_FINET_ACCESS_TOKEN=
WHATSAPP_OUTBOUND_PAUSED_COMPANIES=[1]
WHATSAPP_INBOUND_COMPANIES=[1]
WHATSAPP_PROVIDER=meta
```

4. Aplicar la configuración en todas las réplicas del backend y verificar su arranque. La configuración se lee al iniciar. La pausa impide nuevos despachos y conserva los pendientes. Un envío ya iniciado podría completarse.
5. Verificar el desafío GET en `/api/webhooks/whatsapp` por HTTPS y que el proxy conserve los bytes originales del POST firmado. Usar un [mensaje de texto de referencia de Meta](https://www.postman.com/meta/whatsapp-business-platform/request/cy6hnq7/received-text-message) como guía de formato. Validar con una prueba autorizada desde el teléfono acordado.

## Criterios de aceptación

| Prueba | Resultado esperado |
| --- | --- |
| Mensaje firmado de una línea habilitada | HTTP 200 y una recepción en la empresa que corresponde a la WABA y la línea. |
| Reentrega del mismo mensaje, incluso simultánea | Se conserva una sola fila para esa empresa. |
| Empresa configurada con recepción deshabilitada | Sin registro de entrada. Los estados de salida se siguen procesando. |
| Firma inválida, línea desconocida con piloto activo o mensaje inválido en línea habilitada | HTTP 401, 403 o 400 respectivamente. Se valida el lote antes de escribir. |
| Almacenamiento indisponible durante la recepción | HTTP 503. Repetir la entrega en pruebas tras restablecer el servicio y comprobar que no se duplicó. |
| Salida pausada | No despachar avisos nuevos ni pendientes. Los estados de envíos previos pueden actualizarse. |

El responsable con acceso de lectura compara los totales antes y después del mensaje. El permiso de la aplicación para esta tabla se limita a insertar.

```sql
SELECT id_empresa, tipo, count(*) AS recepciones
FROM g8_whatsapp.recepcion
GROUP BY id_empresa, tipo
ORDER BY id_empresa, tipo;
```

## Evidencia de la prueba conjunta

El operador con lectura autorizada puede ejecutar el informe antes y después de cada prueba en la misma base y empresa. Usar una ventana sin otros envíos para atribuir el cambio de contadores al caso ensayado. Ajustar el identificador y la duración al ambiente de prueba.

```bash
psql -X -v empresa=1 -v minutos=15 -f scripts/sc290-evidencia.sql
```

La consulta abre una transacción de solo lectura y devuelve una fila por la empresa solicitada. El intervalo admite de 1 a 1440 minutos. Si no hay fila, revisar empresa e intervalo. El informe agrupa las recepciones por hora de ingreso y las salidas por la fecha en que se encolaron, con el último estado disponible. La cantidad de mensajes pendientes incluye toda la cola para revisar antes de levantar la pausa. No necesita conceder SELECT sobre recepciones al usuario de aplicación.

| Paso | Evidencia esperada |
| --- | --- |
| Pausa previa | Revisar el total de pendientes antes de retirar la pausa. Evitar liberar avisos históricos. |
| Recepción y reentrega | Una recepción adicional en la empresa de destino, ninguna en la otra. |
| Envío previamente autorizado | Una sola salida. Estados enviado, entregado y leído según las confirmaciones recibidas. |
| Reintento y evento tardío | Cero intentos múltiples. Una entrega tardía no reemplaza el estado leído. |
| Resultado incierto | Investigar con el operador antes de cualquier nuevo envío. |

`node scripts/sc290-whatsapp-postgresql-qa.cjs` comprueba el informe, la pausa, dos instancias concurrentes, reentregas firmadas y un tiempo de espera agotado con un transporte simulado. La suscripción de Meta y la entrega a un teléfono requieren una prueba aparte. Registrar en Shortcut únicamente empresa, ambiente, intervalo, totales, resultado y responsable autorizado.

## Probar la salida y volver al estado anterior

Solo con autorización adicional y una cola de pruebas revisada, configurar el token de envío y la plantilla aprobada, retirar de la pausa a la empresa de prueba, habilitar `BILLING_NOTIFICATION_MODE=provider` y aplicar el cambio en todas las réplicas. El backend rechazará la configuración de Meta si falta el token de una empresa con salida habilitada. Enviar una plantilla al destinatario acordado. Verificar el estado de entrega y que repetir la misma solicitud con la misma correlación no genera otro envío. Investigar un resultado incierto antes de reenviar.

Para interrumpir el piloto, volver a pausar los envíos, retirar la empresa de `WHATSAPP_INBOUND_COMPANIES` y aplicar los cambios en todas las réplicas. Coordinar la retirada del webhook con el titular sin interrumpir las confirmaciones de otras empresas. Restaurar la configuración anterior solo tras revisar la cola pendiente. Ambas listas valen `[]` por defecto, lo que desactiva la recepción y **no pausa** las salidas. Verificar con FiNet que el uso habitual del teléfono continúa. Dejar en la historia únicamente empresa, fecha, ambiente, resultados agregados y responsable de la validación.
