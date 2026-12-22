-- SC-290. The CRM can register and deduplicate receipts. Reporting stays with the owner.
BEGIN;
GRANT USAGE ON SCHEMA g8_whatsapp TO g8_app;
GRANT INSERT ON g8_whatsapp.recepcion TO g8_app;
COMMIT;
