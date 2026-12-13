-- 024 – Právo na sekvenci historie WhatsApp
--
-- `whatsapp_message_events.id` je `bigserial`, takže INSERT potřebuje USAGE
-- na přidružené sekvenci. Tabulkové granty v migraci 023 to nepokrývají a
-- první odeslání by skončilo na `permission denied for sequence`.
--
-- Grant je jen na sekvenci historie – žádná jiná práva se nerozšiřují.

GRANT USAGE, SELECT ON SEQUENCE whatsapp_message_events_id_seq TO rboard_app;
