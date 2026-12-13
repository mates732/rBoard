-- 029 – klient smí upravit vlastní kontaktní údaje
--
-- Portálové nastavení (`PATCH /api/portal/settings`) zapisuje kontaktní údaje
-- do `clients`. Politika z migrace 001 měla `WITH CHECK (app_is_admin())`,
-- takže každý klient skončil na 500 „row-level security policy“ – a stejně
-- tak auditní zápis `client.self_updated`, protože `audit_log` znal jen
-- administrátorskou policy.
--
-- Oprava není plošné povolení zápisu:
--   * USING i WITH CHECK dovolí jen vlastní řádek (`id = app_client_id()`),
--   * trigger `clients_tenant_contact_only` pustí tenanta pouze na
--     `contact_name`, `phone`, `email` a `updated_at`; cokoli jiného
--     (stav, ceny, kredit, poznámky, původ dat) skončí chybou 42501,
--   * admin i migrační/seedovací spojení (bez tenant kontextu) projde beze změny,
--   * `audit_log` dostane INSERT policy jen pro vlastní řádek a vlastního
--     aktéra; čtení zůstává administrátorské.
--
-- Migrace je idempotentní.

DROP POLICY IF EXISTS clients_tenant ON clients;
CREATE POLICY clients_tenant ON clients
  USING (app_is_admin() OR id = app_client_id())
  WITH CHECK (app_is_admin() OR id = app_client_id());

CREATE OR REPLACE FUNCTION clients_tenant_contact_only() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allowed text[] := ARRAY['contact_name', 'phone', 'email', 'updated_at'];
BEGIN
  -- Administrátor a systémová spojení (bez tenant kontextu) mění, co potřebují.
  IF app_is_admin() OR app_client_id() IS NULL THEN
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
    RAISE EXCEPTION 'Klient smí měnit jen kontaktní údaje.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS clients_tenant_contact_only ON clients;
CREATE TRIGGER clients_tenant_contact_only
  BEFORE UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION clients_tenant_contact_only();

DROP POLICY IF EXISTS audit_log_tenant_self ON audit_log;
CREATE POLICY audit_log_tenant_self ON audit_log
  FOR INSERT
  WITH CHECK (
    NOT app_is_admin()
    AND client_id = app_client_id()
    AND actor_user_id = app_user_id()
  );
