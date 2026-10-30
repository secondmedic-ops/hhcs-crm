-- WhatsApp is WABA only; the QR bridge was disabled for enterprise compliance. Its saved state still held a staff
-- phone number, a QR image and the old bridge key. Nothing reads it any more, so remove it. Idempotent.
delete from public.integration_settings where provider = 'whatsapp_qr';
