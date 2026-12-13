-- 006 – měsíční rozpočet, post-budget režim a Vapi metadata
--
-- Princip (záměrně jednoduchý, bez fakturačního systému):
--   * Rozpočet je jeden sloupec na klientovi (monthly_budget_czk). 0 = bez limitu.
--   * each usage_events row se při zápisu rozdělí na část krytou rozpočtem
--     (budget_amount_czk) a část nad rozpočtem (post_budget_amount_czk).
--     Jeden řádek = jedna událost, takže deduplikace přes external_id dál platí.
--   * Období se nepočítá ručně: každá událost nese budget_period (YYYY-MM
--     v Europe/Prague). Nový měsíc = nové období, takže „reset“ je automatický
--     a nic se nemusí mazat ani přepočítávat.
--   * Post-budget sazby jsou v tabulce budget_rates, ne v kódu.

-- ---------------------------------------------------------------------------
-- Klient: rozpočet, režim a bezpečné archivování
-- ---------------------------------------------------------------------------

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS monthly_budget_czk numeric(12,2) NOT NULL DEFAULT 0
    CHECK (monthly_budget_czk >= 0),
  ADD COLUMN IF NOT EXISTS post_budget_enabled boolean NOT NULL DEFAULT false,
  -- Poslední období, pro které proběhl rollover (obnova pozastavených asistentů).
  ADD COLUMN IF NOT EXISTS budget_period text,
  -- Archivace místo mazání: data zůstanou, ale klient se nepočítá do provozu.
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

COMMENT ON COLUMN clients.monthly_budget_czk IS 'Měsíční rozpočet v Kč; 0 = bez limitu';
COMMENT ON COLUMN clients.post_budget_enabled IS 'true = asistent běží i po vyčerpání rozpočtu za post-budget sazby';

-- Bez limitu (0) chráníme před nechtěným „vše zdarma“: explicitní příznak.
-- Zůstává 0 = bez limitu, ale UI to jasně zobrazuje.

-- ---------------------------------------------------------------------------
-- Asistent: Vapi ID + skutečná URL, příznak pozastavení rozpočtem
-- ---------------------------------------------------------------------------

ALTER TABLE assistants
  -- Skutečná URL do Vapi dashboardu, kterou zadává administrátor.
  -- Nikdy se negeneruje z ID – mohla by být neplatná.
  ADD COLUMN IF NOT EXISTS dashboard_url text,
  -- true = asistent byl pozastaven automaticky kvůli rozpočtu (ne ručně).
  -- Při novém období se takový asistent automaticky obnoví.
  ADD COLUMN IF NOT EXISTS budget_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS budget_paused_at timestamptz;

-- ---------------------------------------------------------------------------
-- Usage events: rozdělení na rozpočet / nad rozpočet + období
-- ---------------------------------------------------------------------------

ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS budget_amount_czk numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS post_budget_amount_czk numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS budget_period text;

-- Historická data: vše, co existovalo, se počítá do rozpočtu.
UPDATE usage_events SET budget_amount_czk = amount_czk WHERE budget_amount_czk = 0 AND post_budget_amount_czk = 0;

-- Období dopočítáme ze occurred_at (Europe/Prague = fakturační pásmo).
UPDATE usage_events
   SET budget_period = to_char(occurred_at AT TIME ZONE 'Europe/Prague', 'YYYY-MM')
 WHERE budget_period IS NULL;

-- Trigger drží budget_period v souladu i při přímém INSERTu mimo API.
CREATE OR REPLACE FUNCTION usage_events_set_period() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.budget_period := to_char(NEW.occurred_at AT TIME ZONE 'Europe/Prague', 'YYYY-MM');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS usage_events_period ON usage_events;
CREATE TRIGGER usage_events_period BEFORE INSERT OR UPDATE OF occurred_at ON usage_events
  FOR EACH ROW EXECUTE FUNCTION usage_events_set_period();

CREATE INDEX IF NOT EXISTS usage_events_period_idx
  ON usage_events (client_id, budget_period, service);

-- ---------------------------------------------------------------------------
-- Post-budget sazby (konfigurovatelné, ne v kódu)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS budget_rates (
  service text PRIMARY KEY CHECK (service IN ('vapi', 'sms', 'whatsapp', 'email', 'other')),
  unit text NOT NULL,
  rate_czk numeric(12,4) NOT NULL CHECK (rate_czk >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO budget_rates (service, unit, rate_czk) VALUES
  ('vapi', 'minuta', 6.5000),
  ('sms', 'zpráva', 1.9000),
  ('whatsapp', 'zpráva', 1.2000),
  ('email', 'e-mail', 0.3000),
  ('other', 'jednotka', 0)
ON CONFLICT (service) DO NOTHING;

ALTER TABLE budget_rates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS budget_rates_read ON budget_rates;
CREATE POLICY budget_rates_read ON budget_rates FOR SELECT
  USING (app_is_admin() OR app_client_id() IS NOT NULL);
GRANT SELECT ON budget_rates TO rboard_app;
GRANT SELECT, INSERT, UPDATE ON budget_rates TO rboard_auth;

-- ---------------------------------------------------------------------------
-- Přehled čerpání rozpočtu (jedno místo, čte ho API i UI)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW client_budget_status AS
SELECT
  c.id AS client_id,
  c.monthly_budget_czk,
  c.post_budget_enabled,
  coalesce(sum(u.budget_amount_czk) FILTER (
    WHERE u.budget_period = to_char(now() AT TIME ZONE 'Europe/Prague', 'YYYY-MM')
  ), 0) AS used_budget_czk,
  coalesce(sum(u.post_budget_amount_czk) FILTER (
    WHERE u.budget_period = to_char(now() AT TIME ZONE 'Europe/Prague', 'YYYY-MM')
  ), 0) AS post_budget_czk
FROM clients c
LEFT JOIN usage_events u ON u.client_id = c.id
GROUP BY c.id, c.monthly_budget_czk, c.post_budget_enabled;

GRANT SELECT ON client_budget_status TO rboard_app;

-- ---------------------------------------------------------------------------
-- Pozastavení asistenta kvůli rozpočtu musí jít zapsat i pod RLS
-- ---------------------------------------------------------------------------

GRANT UPDATE (status, budget_paused, budget_paused_at, dashboard_url, external_id, config)
  ON assistants TO rboard_app;
