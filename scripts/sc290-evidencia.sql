-- Solo para el operador con lectura autorizada. No requiere ampliar permisos de g8_app.
-- Ejecutar con psql -X -v empresa=1 -v minutos=15 -f scripts/sc290-evidencia.sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';
WITH ventana AS (
  SELECT id_empresa, now() AS hasta, now() - (:'minutos'::integer * interval '1 minute') AS desde
  FROM public.empresa WHERE id_empresa = :'empresa'::integer AND :'minutos'::integer BETWEEN 1 AND 1440
)
SELECT json_build_object(
  'empresa', v.id_empresa, 'desdeUTC', v.desde, 'hastaUTC', v.hasta,
  'recibidos', (
    SELECT count(*) FROM g8_whatsapp.recepcion r
    WHERE r.id_empresa=v.id_empresa AND r.recibido_en >= v.desde AND r.recibido_en < v.hasta
  ),
  'salidas', (
    SELECT json_build_object(
      'total', count(*),
      'enviadas', count(*) FILTER (WHERE estado_envio='ENVIADO_PROVEEDOR'),
      'entregadas', count(*) FILTER (WHERE estado_envio='ENTREGADO'),
      'leidas', count(*) FILTER (WHERE estado_envio='LEIDO'),
      'fallidas', count(*) FILTER (WHERE estado_envio='FALLIDO'),
      'inciertas', count(*) FILTER (WHERE estado_envio='RESULTADO_INDETERMINADO'),
      'intentosMultiples', count(*) FILTER (WHERE intentos>1)
    ) FROM public.log_notificacion n
    WHERE n.id_empresa=v.id_empresa AND n.proveedor='meta'
      AND n.fecha_envio >= v.desde AT TIME ZONE 'UTC' AND n.fecha_envio < v.hasta AT TIME ZONE 'UTC'
  ),
  'pendientesTotales', (
    SELECT count(*) FROM public.log_notificacion n
    WHERE n.id_empresa=v.id_empresa AND n.proveedor='meta' AND n.estado_envio='PENDIENTE'
  )
)
FROM ventana v;
ROLLBACK;
