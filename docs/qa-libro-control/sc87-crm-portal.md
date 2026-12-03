# SC-87 — Entrega CRM y cierre con Portal

Fecha: 3 de diciembre de 2026. Historia: [SC-87](https://app.shortcut.com/doblepera/story/87).
Base CRM: `e4e4239f4c0961f11330ded5b177e78bae95f630`. Rama: `fix/sc87-pagos-convenios`.
Referencia Portal revisada: `056caee12add5fc419ead792ad9ba37f425b5ff2` (incluye PR #38).

## Orden de trabajo y responsables

| Etapa | Responsable | Salida necesaria |
|---|---|---|
| 1. Corrección y revisión CRM | CRM, Benjamín/Jean | Pago con excedente e idempotencia verificados; PR revisable |
| 2. Cuentas de integración, en paralelo | Benjamín en la VPS | Una cuenta Comercial activa y acotada a cada empresa; credenciales por privado |
| 3. Adaptación Portal | Equipo Portal, Fernando/Emilio | Habilitar pago completo compatible y consumir el resultado idempotente del CRM |
| 4. QA conjunto | CRM y Portal | Portal → Webpay de integración → CRM, con ambas empresas y evidencia |
| 5. VPS y cierre | Responsables de despliegue y revisores | Versiones/configuración verificadas; aceptación conjunta antes de Done |

La creación de cuentas puede avanzar mientras se corrige CRM. No bloquea las pruebas aisladas.
TK04 conserva su rama y sus cambios aprobados; este trabajo parte de main en una copia independiente.

## Cambios del CRM

- `POST /api/billing/payments` con JWT Comercial conserva sus campos y permisos.
- Un solo pago se registra por el importe total de la factura. Al seleccionar un convenio,
  se imputan sus cuotas por sus saldos reales, considerando aplicaciones y reversas.
  El importe restante queda aplicado a la factura y no se sobreimputa a las cuotas.
- Se valida la historia de todas las cuotas del convenio antes de escribir. Si el saldo del
  convenio seleccionado supera el saldo de la factura, devuelve 409 para revisión.
- Se mantienen los bloqueos de sobrepago de factura y cuota, la validación de pertenencia
  y la transacción Serializable de pago, aplicaciones, estados y auditoría.
- Con `codigoTransaccion`, el CRM comprueba si ya existe el pago antes de evaluar el saldo
  actual. Una solicitud idéntica devuelve el pago existente y `duplicate: true`, incluso
  si la factura o la cuota ya quedaron pagadas. No crea nuevas aplicaciones ni trabajos tributarios.
- La auditoría del pago guarda `pagoRequestHash` y `destinoPago`. La huella comprende empresa,
  factura, cuota/convenio, monto, fecha informada, medio, autorización y comprobante.
  Reutilizar el código con otros datos devuelve 409.
- Ante una carrera Serializable o de índice único se reintenta con una transacción nueva,
  hasta tres intentos. El perdedor puede reconocer al pago confirmado por el ganador.
- No requiere una migración nueva. Usa las tablas de pagos, imputaciones y auditoría existentes.

Ejemplo: factura de $10.000 y convenio de dos cuotas pendientes de $3.500. Un solo pago de
$10.000 deja ambas cuotas PAGADAS, $7.000 imputados al convenio y saldo de factura cero.
Los otros $3.000 forman parte del mismo pago de la factura; no crean un segundo pago.

### Compatibilidad con pagos anteriores

Un pago histórico sin huella conserva el reintento de factura sin convenio cuando coinciden
sus datos y no tiene imputaciones. Si tiene imputaciones o el reintento selecciona una cuota
o convenio, el CRM responde 409: no puede probar la selección original y no modifica históricos.
Portal debe conciliarlo con los datos originales, sin un nuevo cargo ni una devolución automática.

## Contrato que debe completar Portal

1. Sustituir la igualdad entre saldo de convenio y factura que hoy deshabilita el pago completo.
   Habilitarlo cuando los saldos e historias sean compatibles y el CRM tenga desplegada esta corrección.
   Conservar la selección explícita y las revisiones por saldos inconsistentes.
2. Reintentar el mismo pago conservando `codigoTransaccion`, monto, fecha, autorización,
   factura y destino originales. La respuesta interna conserva `payment.idPago` y `duplicate`.
3. Propagar `duplicate` desde `G8InternoService` hasta `registrarEnConvenio` y la confirmación,
   para reconocer también los duplicados resueltos por el CRM. Hoy se descarta ese campo.
4. Antes de anular un cargo por un 4xx, comprobar si la misma transacción ya se registró.
   Si no se puede determinar, dejar registro pendiente y recuperarlo sin volver a cobrar.
   Diferenciar un retorno repetido del mismo cargo de un segundo cargo bancario distinto.
5. La búsqueda previa y la conciliación tras 409 deben validar importe y destino originales,
   además del código. Un código reutilizado con otros datos es un conflicto, no una aprobación.
6. Conservar el pago de factura sin convenio por G2 y la consulta de saldos efectivos del CRM.

## Cuentas que configura Benjamín

Una cuenta dedicada Comercial para Finet y otra para Cable Mágico, activas y con usuario real
en auditoría. Validar que cada una consulta y registra solo en su empresa y no puede hacer
imputaciones administrativas. No reutilizar una cuenta personal ni un Administrador.

Variables del backend del Portal (sus valores se entregan por privado):

- `INTEGRACION_G8_FINET_USUARIO` / `INTEGRACION_G8_FINET_CLAVE`
- `INTEGRACION_G8_CABLE_MAGICO_USUARIO` / `INTEGRACION_G8_CABLE_MAGICO_CLAVE`

## Verificación local CRM

Resultado local: compilación y lint de los archivos modificados aprobados; 2.578 pruebas del
backend pasadas y 65 omitidas por las suites existentes; 19 escenarios PostgreSQL aprobados
en ambas empresas; 19 comprobaciones de esquema e higiene del repositorio aprobadas.
Estos resultados no acreditan Webpay de integración ni el despliegue en la VPS.

Pruebas unitarias y HTTP con persistencia simulada: ejecutar desde la raíz del repositorio:

```powershell
npm ci --ignore-scripts
npm run prisma:generate -w backend
npm run build -w backend
npm run test -w backend -- --runInBand
```

Aceptación financiera con PostgreSQL 15 local (utiliza el arnés de aislamiento existente):

```powershell
npm run test:sc87:postgres
```

El script crea un clúster nuevo limitado a loopback, verifica su identidad antes de inicializar
el esquema y no acepta una base existente ni una URL del operador. Abre dos conexiones y
fuerza una lectura simultánea de la factura para las carreras. Detiene el clúster al terminar.
No llama a Webpay, Facturación, SMTP ni a la VPS.

La aceptación cubre, para las dos empresas: excedente, cuotas individuales, reintentos,
confirmaciones simultáneas del mismo cargo, dos cargos distintos, aplicaciones/reversas previas,
rollback por fallo de auditoría, sobrepagos, saldos incompatibles, selección de convenio,
prórroga y factura normal G2. También prueba el aislamiento entre empresas.
Reporte generado: `tmp/sc87-payments-postgresql.json`.

## Aceptación pendiente Portal y VPS

- [ ] PR del CRM revisado y versión acordada disponible para QA conjunto.
- [ ] Portal implementa los puntos del contrato y conserva el importe calculado en servidor.
- [ ] Las dos cuentas reales funcionan y la auditoría registra su usuario y empresa.
- [ ] Pago de cuota, cuota parcialmente pagada y factura con excedente en ambas empresas.
- [ ] Dos retornos del mismo pago dejan un pago, sus imputaciones y una confirmación.
- [ ] Dos cargos bancarios distintos no se confunden con un reintento del mismo cargo.
- [ ] Respuesta perdida tras commit y caída del CRM se recuperan sin nuevo cargo.
- [ ] Rechazo bancario no reduce saldos; devolución solo con conciliación suficiente.
- [ ] Prórrogas, varios convenios, empresa ajena y facturas sin convenio conservan su regla.
- [ ] Registrar commits y configuración efectivamente desplegados, sin secretos, y aprobación visual.

Las pruebas de CRM no sustituyen el recorrido con Webpay de integración. La historia debe
permanecer In Review hasta la aceptación conjunta y la verificación del despliegue.
