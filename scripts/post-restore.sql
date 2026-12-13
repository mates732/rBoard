-- Post-restore: obnoví oprávnění aplikační role.
--
-- Proč to existuje: pg_dump s --no-privileges (používaný ve starších zálohách)
-- zahodí ACL, takže po obnově by rboard_app neměl přístup k žádné tabulce a
-- aplikace by po disaster recovery spadla na "permission denied".
-- Tento skript je idempotentní a pouští se po každé obnově jako pojistka.
--
-- Musí běžet pod rolí rboard_auth (vlastník objektů), jinak nemá právo GRANTovat.

GRANT USAGE ON SCHEMA public TO rboard_app;

GRANT SELECT, INSERT, UPDATE ON clients, users, assistants, client_services, calls,
  usage_events, usage_limits, invoices, payments, notifications, audit_log TO rboard_app;
GRANT SELECT ON operating_costs, app_meta TO rboard_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rboard_app;
GRANT DELETE ON notifications, audit_log TO rboard_app;

REVOKE ALL ON sessions FROM rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO rboard_auth;
GRANT SELECT, INSERT, UPDATE ON jobs TO rboard_auth;
GRANT USAGE, SELECT ON SEQUENCE jobs_id_seq TO rboard_auth;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'clients', 'users', 'assistants', 'client_services', 'calls', 'usage_events',
    'usage_limits', 'invoices', 'payments', 'notifications', 'audit_log'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Kontrolní výstup pro operátora.
SELECT 'rboard_app: ' || count(*) || ' tabulek s přístupem'
  FROM information_schema.role_table_grants
 WHERE grantee = 'rboard_app' AND privilege_type = 'SELECT';
