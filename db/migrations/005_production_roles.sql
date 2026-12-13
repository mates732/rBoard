-- 005 – oprávnění a indexy pro produkční Docker
-- Role a jejich hesla vytváří db/init/01-app-role.sh jako superuser při prvním
-- startu kontejneru. Migrace je měnit nemůže a ani nesmí: rboard_auth není
-- superuser (jinak by obcházel RLS a tenant izolace by neplatila).
--
-- Poznámka k RLS: rboard_auth je vlastník tabulek a záměrně obchází politiky
-- (potřebuje přečíst uživatele podle e-mailu ještě před znalostí tenanta).
-- Proto tu NENÍ FORCE ROW LEVEL SECURITY – to by rozbilo přihlášení.

-- Aplikační role musí umět používat sekvence (budoucí serial ID, fronta).
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rboard_app;

-- Úklid starých záznamů (RLS politiky rozsah dál omezují).
GRANT DELETE ON notifications, audit_log TO rboard_app;

-- Indexy pro rostoucí objem hovorů a usage dat (Fáze 1 jich pár neměla).
CREATE INDEX IF NOT EXISTS calls_client_started_idx ON calls (client_id, started_at DESC);
CREATE INDEX IF NOT EXISTS usage_events_client_time_idx ON usage_events (client_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS invoices_client_issued_idx ON invoices (client_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS notifications_audience_idx ON notifications (audience, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_client_paid_idx ON payments (client_id, paid_at DESC);
