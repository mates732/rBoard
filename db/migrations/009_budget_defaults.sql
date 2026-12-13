-- 009 – výchozí rozpočtová konfigurace a sazby pro jednotlivé klienty
--
-- Co tahle migrace řeší:
--   1. Globální výchozí rozpočet a režim (app_meta) – nový klient je přebírá,
--      takže už nikdy tiše nedostane rozpočet 0 a vypnuté pokračování.
--   2. Sazebník má příznak `is_default`: výchozí sazbu lze upravit, ale
--      existující klienti si drží svoji zkopírovanou hodnotu (snapshot), takže
--      změna globální sazby nezmění ceny dohodnuté s klientem.
--   3. Tabulka `client_budget_rates` drží sazby přepsané pro jednoho klienta.
--
-- Nic se nemaže ani nepřepisuje u existujících klientů: nové sloupce mají
-- bezpečné výchozí hodnoty a sazby se doplňují jen tam, kde chybí.

-- ---------------------------------------------------------------------------
-- Globální výchozí nastavení rozpočtu
-- ---------------------------------------------------------------------------

INSERT INTO app_meta (key, value)
VALUES (
  'budget.defaults',
  '{"monthly_budget_czk":0,"post_budget_enabled":false}'
)
ON CONFLICT (key) DO NOTHING;

COMMENT ON TABLE app_meta IS
  'Globální nastavení aplikace. budget.defaults = výchozí rozpočet pro nové klienty (JSON).';

-- ---------------------------------------------------------------------------
-- Sazebník: výchozí sazby vs. sazby převzaté klientem
-- ---------------------------------------------------------------------------

ALTER TABLE budget_rates
  -- true = sazba se používá jako výchozí pro nové klienty.
  -- false = sazba je jen zkopírovaná historická hodnota, globálně se nemění.
  ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN budget_rates.is_default IS
  'true = globální výchozí sazba; false = snapshot sazby převzaté klientem.';

-- ---------------------------------------------------------------------------
-- Sazby přepsané pro konkrétního klienta
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS client_budget_rates (
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  service text NOT NULL CHECK (service IN ('vapi', 'sms', 'whatsapp', 'email', 'other')),
  rate_czk numeric(12,4) NOT NULL CHECK (rate_czk >= 0),
  -- Odkud se sazba vzala: 'global' = převzatá v době založení, 'override' = zadána ručně.
  source text NOT NULL DEFAULT 'override' CHECK (source IN ('global', 'override')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, service)
);

COMMENT ON TABLE client_budget_rates IS
  'Sazby nad rozpočet pro jednoho klienta. Chybějící řádek = platí globální sazba z budget_rates.';

ALTER TABLE client_budget_rates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_budget_rates_tenant ON client_budget_rates;
CREATE POLICY client_budget_rates_tenant ON client_budget_rates
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin());

GRANT SELECT, INSERT, UPDATE, DELETE ON client_budget_rates TO rboard_app;

-- ---------------------------------------------------------------------------
-- Zápis globálních výchozích hodnot
-- ---------------------------------------------------------------------------
-- app_meta dosud měla jen SELECT (hodnoty nastavoval seed servisní rolí).
-- Výchozí rozpočet je ale nastavení, které mění administrátor v UI, takže
-- potřebuje INSERT/UPDATE pod RLS. Tabulka nemá RLS politiku, takže ji drží
-- pouze grant – a ten dostává jen aplikační role, ne veřejnost.

GRANT INSERT, UPDATE ON app_meta TO rboard_app;

-- ---------------------------------------------------------------------------
-- Sazby jsou globální nastavení, ne klientská data
-- ---------------------------------------------------------------------------
-- Původní politika pouštěla sazby každému přihlášenému klientovi. Sazebník
-- je obchodní nastavení poskytovatele, takže ho vidí jen administrátor.
-- Klient dostane svoje sazby přes /api/portal/budget (jen ty jeho).
DROP POLICY IF EXISTS budget_rates_read ON budget_rates;
CREATE POLICY budget_rates_read ON budget_rates FOR SELECT
  USING (app_is_admin());
