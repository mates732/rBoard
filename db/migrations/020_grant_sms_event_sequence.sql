-- 020 – Právo na sekvenci historie SMS
--
-- `sms_message_events.id` je `bigserial`, takže INSERT potřebuje USAGE na
-- přidružené sekvenci. Tabulkové granty v migraci 019 to nepokrývají a portál
-- by při prvním odeslání skončil na `permission denied for sequence`.
--
-- Grant je jen na sekvenci historie – žádná jiná práva se nerozšiřují.

GRANT USAGE, SELECT ON SEQUENCE sms_message_events_id_seq TO rboard_app;
