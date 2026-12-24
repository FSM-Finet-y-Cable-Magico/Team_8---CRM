-- Solo para el rol del CRM. El Portal utiliza la API.
BEGIN;
GRANT USAGE ON SCHEMA g8_webpay TO g8_app;
GRANT SELECT, INSERT ON g8_webpay.evento TO g8_app;
COMMIT;
