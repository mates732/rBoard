-- 031_pricing_engine.sql
-- Dynamický cenový engine (aditivní): katalog nákladových komponent,
-- provider profily, nákladové profily asistentů, tarify, zákaznické dohody,
-- kurzovní lístky, snapshoty verzí, záznamy skutečných nákladů a úpravy.
--
-- Zásady:
--   * Žádná změna stávajících tabulek kromě aditivních sloupců na usage_events.
--   * Historické události nesou vlastní snapshot (pricing_snapshot) – pozdější
--     změna komponenty/tarifu/kurzu nikdy nepřepíše historii ani faktury.
--   * Interní náklady (komponenty, profily, provider_cost_records) jsou
--     admin-only. Klient vidí přes RLS jen svou dohodu a z ní odvozený tarif.
--   * Peníze: numeric s pevnou škálou; přesný přepočet v aplikaci (BigInt).

-- ---------------------------------------------------------------------------
-- Kurzy měn (pouze ručně zadávané, s účinností a zdrojem)
-- ---------------------------------------------------------------------------
CREATE TABLE fx_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  base_currency text NOT NULL CHECK (base_currency IN ('CZK','USD','EUR')),
  quote_currency text NOT NULL CHECK (quote_currency IN ('CZK','USD','EUR')),
  rate numeric(18,8) NOT NULL CHECK (rate > 0),
  source text NOT NULL DEFAULT 'manual',
  effective_from date NOT NULL,
  note text NOT NULL DEFAULT '',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (base_currency, quote_currency, effective_from),
  CHECK (base_currency <> quote_currency)
);

-- ---------------------------------------------------------------------------
-- Katalog nákladových komponent
-- ---------------------------------------------------------------------------
CREATE TABLE cost_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  provider text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'CZK' CHECK (currency IN ('CZK','USD','EUR')),
  pricing_unit text NOT NULL,
  unit_cost numeric(18,6) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  fixed_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (fixed_cost >= 0),
  fixed_interval text NOT NULL DEFAULT 'month'
    CHECK (fixed_interval IN ('month','year','day','one_time','none')),
  min_charge numeric(18,4) NOT NULL DEFAULT 0 CHECK (min_charge >= 0),
  min_monthly_commitment numeric(18,4) NOT NULL DEFAULT 0 CHECK (min_monthly_commitment >= 0),
  external_ref text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')),
  effective_from date NOT NULL DEFAULT current_date,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cost_component_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES cost_components(id) ON DELETE CASCADE,
  version int NOT NULL CHECK (version >= 1),
  snapshot jsonb NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (component_id, version)
);

CREATE INDEX cost_components_status_idx ON cost_components (status);
CREATE INDEX cost_component_versions_component_idx ON cost_component_versions (component_id, version DESC);

-- ---------------------------------------------------------------------------
-- Provider profily (skupiny komponent jednoho poskytovatele)
-- ---------------------------------------------------------------------------
CREATE TABLE provider_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'CZK' CHECK (currency IN ('CZK','USD','EUR')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, name)
);

CREATE TABLE provider_profile_components (
  profile_id uuid NOT NULL REFERENCES provider_profiles(id) ON DELETE CASCADE,
  component_id uuid NOT NULL REFERENCES cost_components(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, component_id)
);

-- ---------------------------------------------------------------------------
-- Nákladové profily asistentů (sestava komponent pro konkrétního asistenta)
-- ---------------------------------------------------------------------------
CREATE TABLE assistant_cost_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assistant_id uuid NOT NULL UNIQUE REFERENCES assistants(id) ON DELETE CASCADE,
  allocation_method text NOT NULL DEFAULT 'none'
    CHECK (allocation_method IN ('none','equal_per_customer','equal_per_assistant','per_minute','per_event','percentage','revenue_weighted','manual')),
  allocation_percent numeric(10,4),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE assistant_cost_profile_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES assistant_cost_profiles(id) ON DELETE CASCADE,
  component_id uuid NOT NULL REFERENCES cost_components(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT true,
  condition_dimension text NOT NULL DEFAULT '',
  quantity_assumption numeric(18,4),
  notes text NOT NULL DEFAULT '',
  UNIQUE (profile_id, component_id)
);

CREATE TABLE assistant_cost_profile_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES assistant_cost_profiles(id) ON DELETE CASCADE,
  version int NOT NULL CHECK (version >= 1),
  snapshot jsonb NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_id, version)
);

-- ---------------------------------------------------------------------------
-- Tarify (co prodáváme) a jejich řádky dle dimenzí spotřeby
-- ---------------------------------------------------------------------------
CREATE TABLE tariffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  commercial_model text NOT NULL DEFAULT 'subscription'
    CHECK (commercial_model IN ('subscription','prepaid','payg','enterprise','custom')),
  currency text NOT NULL DEFAULT 'CZK' CHECK (currency IN ('CZK','USD','EUR')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  monthly_fee numeric(18,4) NOT NULL DEFAULT 0 CHECK (monthly_fee >= 0),
  setup_fee numeric(18,4) NOT NULL DEFAULT 0 CHECK (setup_fee >= 0),
  included_assistants int NOT NULL DEFAULT 1 CHECK (included_assistants >= 0),
  extra_assistant_fee numeric(18,4) NOT NULL DEFAULT 0 CHECK (extra_assistant_fee >= 0),
  billing_frequency text NOT NULL DEFAULT 'monthly',
  min_duration_months int NOT NULL DEFAULT 0 CHECK (min_duration_months >= 0),
  valid_from date,
  valid_to date,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);

CREATE TABLE tariff_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tariff_id uuid NOT NULL REFERENCES tariffs(id) ON DELETE CASCADE,
  dimension text NOT NULL,
  unit text NOT NULL,
  included_quantity numeric(18,4) NOT NULL DEFAULT 0 CHECK (included_quantity >= 0),
  overage_unit_price numeric(18,6) NOT NULL DEFAULT 0 CHECK (overage_unit_price >= 0),
  currency text CHECK (currency IN ('CZK','USD','EUR')),
  sort_order int NOT NULL DEFAULT 0,
  UNIQUE (tariff_id, dimension)
);

CREATE TABLE tariff_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tariff_id uuid NOT NULL REFERENCES tariffs(id) ON DELETE CASCADE,
  version int NOT NULL CHECK (version >= 1),
  snapshot jsonb NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tariff_id, version)
);

CREATE INDEX tariffs_status_idx ON tariffs (status);
CREATE INDEX tariff_lines_tariff_idx ON tariff_lines (tariff_id, sort_order);

-- ---------------------------------------------------------------------------
-- Zákaznické komerční dohody (jeden aktivní tarif na klienta)
-- ---------------------------------------------------------------------------
CREATE TABLE customer_agreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  tariff_id uuid NOT NULL REFERENCES tariffs(id) ON DELETE RESTRICT,
  tariff_version int NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','cancelled')),
  effective_from date NOT NULL DEFAULT current_date,
  expires_at date,
  custom_monthly_fee numeric(18,4),
  discount_percent numeric(10,4) NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent < 100),
  spending_limit_czk numeric(18,4),
  overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes text NOT NULL DEFAULT '',
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at IS NULL OR expires_at >= effective_from)
);

CREATE UNIQUE INDEX customer_agreements_one_active_idx
  ON customer_agreements (client_id) WHERE status = 'active';
CREATE INDEX customer_agreements_client_idx ON customer_agreements (client_id, status);

-- ---------------------------------------------------------------------------
-- Scénáře kalkulačky (draft vstupy, nikdy se automaticky nepublikují)
-- ---------------------------------------------------------------------------
CREATE TABLE pricing_scenarios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  inputs jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Rozšíření usage_events o cenový snapshot a vazbu na tarif/dohodu
-- ---------------------------------------------------------------------------
ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS tariff_id uuid REFERENCES tariffs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS agreement_id uuid REFERENCES customer_agreements(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS provider_cost_czk numeric(18,4),
  ADD COLUMN IF NOT EXISTS pricing_snapshot jsonb;

CREATE INDEX usage_events_tariff_idx ON usage_events (tariff_id);
CREATE INDEX usage_events_agreement_idx ON usage_events (agreement_id);

-- ---------------------------------------------------------------------------
-- Záznamy nákladů poskytovatele (odhad vs. skutečnost vs. ruční úprava)
-- ---------------------------------------------------------------------------
CREATE TABLE provider_cost_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  usage_event_id uuid NOT NULL UNIQUE REFERENCES usage_events(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT '',
  external_ref text NOT NULL DEFAULT '',
  estimated_czk numeric(18,4),
  actual_amount numeric(18,6),
  actual_currency text CHECK (actual_currency IN ('CZK','USD','EUR')),
  actual_czk numeric(18,4),
  fx_rate numeric(18,8),
  fx_base text,
  fx_quote text,
  status text NOT NULL DEFAULT 'estimated' CHECK (status IN ('estimated','actual','manual','unconverted')),
  source text NOT NULL DEFAULT 'webhook',
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX provider_cost_records_status_idx ON provider_cost_records (status);
CREATE INDEX provider_cost_records_provider_idx ON provider_cost_records (provider);

-- ---------------------------------------------------------------------------
-- Finanční úpravy (auditovatelné korekce mimo přepis historie)
-- ---------------------------------------------------------------------------
CREATE TABLE financial_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  usage_event_id uuid REFERENCES usage_events(id) ON DELETE SET NULL,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('credit','debit','waiver','correction')),
  amount_czk numeric(18,4) NOT NULL,
  reason text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX financial_adjustments_client_idx ON financial_adjustments (client_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- RLS: interní náklady jen admin; klient vidí jen svou dohodu a její tarif
-- ---------------------------------------------------------------------------
ALTER TABLE fx_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_component_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_profile_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_cost_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_cost_profile_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_cost_profile_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE tariffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE tariff_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE tariff_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_cost_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_adjustments ENABLE ROW LEVEL SECURITY;

CREATE POLICY fx_rates_admin ON fx_rates FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY cost_components_admin ON cost_components FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY cost_component_versions_admin ON cost_component_versions FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY provider_profiles_admin ON provider_profiles FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY provider_profile_components_admin ON provider_profile_components FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY assistant_cost_profiles_admin ON assistant_cost_profiles FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY assistant_cost_profile_lines_admin ON assistant_cost_profile_lines FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY assistant_cost_profile_versions_admin ON assistant_cost_profile_versions FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY pricing_scenarios_admin ON pricing_scenarios FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY provider_cost_records_admin ON provider_cost_records FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY financial_adjustments_admin ON financial_adjustments FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());

CREATE POLICY tariffs_admin ON tariffs FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY tariffs_tenant_read ON tariffs FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM customer_agreements a
    WHERE a.tariff_id = tariffs.id AND a.client_id = app_client_id()
  ));
CREATE POLICY tariff_lines_admin ON tariff_lines FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY tariff_lines_tenant_read ON tariff_lines FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM customer_agreements a
    WHERE a.tariff_id = tariff_lines.tariff_id AND a.client_id = app_client_id()
  ));
CREATE POLICY tariff_versions_admin ON tariff_versions FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY tariff_versions_tenant_read ON tariff_versions FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM customer_agreements a
    WHERE a.tariff_id = tariff_versions.tariff_id AND a.client_id = app_client_id()
  ));
CREATE POLICY customer_agreements_admin ON customer_agreements FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY customer_agreements_tenant_read ON customer_agreements FOR SELECT
  USING (client_id = app_client_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON
  fx_rates, cost_components, cost_component_versions,
  provider_profiles, provider_profile_components,
  assistant_cost_profiles, assistant_cost_profile_lines, assistant_cost_profile_versions,
  tariffs, tariff_lines, tariff_versions, customer_agreements,
  pricing_scenarios, provider_cost_records, financial_adjustments
TO rboard_app;
