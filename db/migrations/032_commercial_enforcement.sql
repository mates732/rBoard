-- ---------------------------------------------------------------------------
-- 032: komerční vynucování – limity, prepaid kredit, finanční ledger, stavy
--
-- Additivní migrace nad 031. Nemění význam stávajících sloupců; nové
-- sloupce mají defaulty zachovávající dosavadní chování (overage zapnuté,
-- sdílená allowance, žádné prahy). Historické řádky se nepřepisují.
-- ---------------------------------------------------------------------------

-- Tarify a dohody: overage, tvrdý limit a výdajový strop --------------------
ALTER TABLE tariffs
  ADD COLUMN IF NOT EXISTS overage_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS hard_limit_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS spending_limit_czk numeric(18,4)
    CHECK (spending_limit_czk IS NULL OR spending_limit_czk >= 0);

ALTER TABLE tariff_lines
  ADD COLUMN IF NOT EXISTS overage_enabled boolean,
  ADD COLUMN IF NOT EXISTS hard_limit_quantity numeric(18,4)
    CHECK (hard_limit_quantity IS NULL OR hard_limit_quantity >= 0);

ALTER TABLE customer_agreements
  ADD COLUMN IF NOT EXISTS allowance_mode text NOT NULL DEFAULT 'shared'
    CHECK (allowance_mode IN ('shared','per_assistant','hybrid')),
  ADD COLUMN IF NOT EXISTS min_balance_czk numeric(18,4) NOT NULL DEFAULT 0
    CHECK (min_balance_czk >= 0),
  ADD COLUMN IF NOT EXISTS suspension_threshold_czk numeric(18,4) NOT NULL DEFAULT 0
    CHECK (suspension_threshold_czk >= 0),
  ADD COLUMN IF NOT EXISTS auto_recharge_amount_czk numeric(18,4)
    CHECK (auto_recharge_amount_czk IS NULL OR auto_recharge_amount_czk > 0),
  ADD COLUMN IF NOT EXISTS auto_recharge_threshold_czk numeric(18,4)
    CHECK (auto_recharge_threshold_czk IS NULL OR auto_recharge_threshold_czk >= 0),
  ADD COLUMN IF NOT EXISTS low_balance_threshold_czk numeric(18,4)
    CHECK (low_balance_threshold_czk IS NULL OR low_balance_threshold_czk >= 0),
  ADD COLUMN IF NOT EXISTS notify_customer_on_limit boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS warning_thresholds jsonb NOT NULL DEFAULT '[80,90,100]'::jsonb;

-- Limity jednotlivých asistentů ---------------------------------------------
CREATE TABLE IF NOT EXISTS assistant_usage_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assistant_id uuid NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  dimension text NOT NULL,
  monthly_limit numeric(18,4) NOT NULL CHECK (monthly_limit > 0),
  spending_limit_czk numeric(18,4) CHECK (spending_limit_czk IS NULL OR spending_limit_czk >= 0),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assistant_id, dimension)
);
CREATE INDEX IF NOT EXISTS assistant_usage_limits_client_idx ON assistant_usage_limits (client_id);

-- Finanční ledger (append-only pro aplikační roli) ---------------------------
CREATE TABLE IF NOT EXISTS financial_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
  agreement_id uuid REFERENCES customer_agreements(id) ON DELETE SET NULL,
  tariff_id uuid REFERENCES tariffs(id) ON DELETE SET NULL,
  tariff_version int,
  usage_event_id uuid REFERENCES usage_events(id) ON DELETE SET NULL,
  type text NOT NULL CHECK (type IN (
    'payment','credit_addition','credit_deduction','included_usage',
    'overage_charge','subscription_charge','refund','adjustment_credit',
    'adjustment_debit','waiver','correction','prepaid_recharge_auto',
    'provider_cost_estimated','provider_cost_actual'
  )),
  amount_czk numeric(18,4) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CZK' CHECK (currency IN ('CZK','USD','EUR')),
  idempotency_key text NOT NULL UNIQUE,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  source text NOT NULL DEFAULT 'system'
);
CREATE INDEX IF NOT EXISTS financial_ledger_client_idx ON financial_ledger (client_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS financial_ledger_usage_idx ON financial_ledger (usage_event_id);

-- Stavy vynucování limitů per klient/asistent/období -------------------------
-- assistant_id = 0000… znamená úroveň celého klienta (sdílený limit).
CREATE TABLE IF NOT EXISTS usage_limit_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  dimension text NOT NULL,
  period text NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN (
    'ACTIVE','WARNING','LIMIT_REACHED','SUSPENSION_PENDING','SUSPENDED','MANUAL_OVERRIDE'
  )),
  percent numeric(10,2) NOT NULL DEFAULT 0,
  threshold_percent int NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, assistant_id, dimension, period)
);
CREATE INDEX IF NOT EXISTS usage_limit_states_client_idx ON usage_limit_states (client_id, period);

-- Výchozí interní odhad hlasu 0,10 USD/min (plánovací předpoklad, ne cena
-- zákazníka). Konfigurovatelná komponenta – profil asistenta ji může
-- přepsat vlastní sestavou. Historické pozorování Spaspa (~0,0762 USD/min)
-- se do dat nezapisuje jako sazba; je to jen provozní zkušenost.
INSERT INTO cost_components
  (code, name, provider, currency, pricing_unit, unit_cost, fixed_cost,
   fixed_interval, min_charge, min_monthly_commitment, status, description)
VALUES
  ('vapi-voice-default', 'Vapi hlas – výchozí odhad 0,10 USD/min', 'vapi', 'USD',
   'minute', 0.10, 0, 'none', 0, 0, 'active',
   'Plánovací předpoklad pro hlasové konfigurace bez vlastního profilu. Není to prodejní cena zákazníka; skutečný náklad se eviduje zvlášť.')
ON CONFLICT (code) DO NOTHING;

INSERT INTO cost_component_versions (component_id, version, snapshot)
SELECT id, 1, jsonb_build_object(
  'code', code, 'name', name, 'provider', provider, 'currency', currency,
  'pricing_unit', pricing_unit, 'unit_cost', unit_cost, 'fixed_cost', fixed_cost,
  'fixed_interval', fixed_interval, 'min_charge', min_charge,
  'min_monthly_commitment', min_monthly_commitment, 'status', status
)
FROM cost_components
WHERE code = 'vapi-voice-default'
ON CONFLICT (component_id, version) DO NOTHING;

-- RLS ------------------------------------------------------------------------
ALTER TABLE assistant_usage_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_limit_states ENABLE ROW LEVEL SECURITY;

CREATE POLICY assistant_usage_limits_admin ON assistant_usage_limits FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY assistant_usage_limits_tenant_read ON assistant_usage_limits FOR SELECT
  USING (client_id = app_client_id());

CREATE POLICY financial_ledger_admin ON financial_ledger FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY financial_ledger_tenant_read ON financial_ledger FOR SELECT
  USING (client_id = app_client_id());

CREATE POLICY usage_limit_states_admin ON usage_limit_states FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY usage_limit_states_tenant_read ON usage_limit_states FOR SELECT
  USING (client_id = app_client_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON assistant_usage_limits, usage_limit_states TO rboard_app;
-- Ledger je pro aplikační roli append-only: bez UPDATE/DELETE práv. Korekce
-- patří do nového adjustment řádku, nikdy do přepisu historie.
GRANT SELECT, INSERT ON financial_ledger TO rboard_app;
