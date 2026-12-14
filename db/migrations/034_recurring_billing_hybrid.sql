-- ---------------------------------------------------------------------------
-- 034: Produkční připravenost komerčního vynucování (fáze 2)
--   * Automatické opakované účtování předplatného (billing_subscriptions +
--     subscription_charges) s DB-enforced idempotencí na období.
--   * Hybridní allowance: per-asistent stropy vázané na dohodu
--     (hybrid_assistant_caps), vedle sdíleného poolu klienta.
-- Vše aditivní. Interní předpis (subscription_charge) se nezaměňuje se
-- skutečnou externí platbou: charge má vlastní payment_status
-- (due = předepsáno, neinkasováno; paid = inkasováno kanálem uvedeným
-- v payment_method; failed = pokus selhal, bezpečné opakování).
-- ---------------------------------------------------------------------------

ALTER TABLE customer_agreements
  ADD COLUMN IF NOT EXISTS hybrid_assistant_caps jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Plán opakovaného účtování (jeden na dohodu). Poplatek se neukládá –
-- účtuje se aktuální poplatek aktivní dohody/tarifu ve chvíli běhu,
-- verze tarifu se zaznamená na charge.
CREATE TABLE billing_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agreement_id uuid NOT NULL UNIQUE REFERENCES customer_agreements(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','paused','cancelled','expired')),
  period_months int NOT NULL DEFAULT 1 CHECK (period_months BETWEEN 1 AND 24),
  billing_day int NOT NULL DEFAULT 1 CHECK (billing_day BETWEEN 1 AND 31),
  anchor_date date NOT NULL,
  next_billing_date date NOT NULL,
  proration_enabled boolean NOT NULL DEFAULT false,
  max_attempts int NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  payment_method text NOT NULL DEFAULT 'none'
    CHECK (payment_method IN ('none','prepaid_credit','manual','gateway')),
  last_billing_period text,
  last_charge_at timestamptz,
  last_charge_amount_czk numeric(18,4),
  last_status text CHECK (last_status IS NULL OR last_status IN ('due','paid','failed','skipped')),
  created_by uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_subscriptions_due_idx
  ON billing_subscriptions (next_billing_date) WHERE status = 'active';
CREATE INDEX billing_subscriptions_client_idx
  ON billing_subscriptions (client_id, status);

-- Jeden řádek = jeden pokus o předepsání částky za jedno období.
-- Idempotence: UNIQUE (subscription_id, period_key) + unikátní
-- idempotency_key odvozený z (klient, subscription, období, typ).
CREATE TABLE subscription_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES billing_subscriptions(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agreement_id uuid REFERENCES customer_agreements(id) ON DELETE SET NULL,
  tariff_id uuid,
  tariff_version int,
  period_key text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  amount_czk numeric(18,4) NOT NULL CHECK (amount_czk >= 0),
  status text NOT NULL DEFAULT 'due'
    CHECK (status IN ('due','paid','failed','skipped')),
  payment_method text NOT NULL DEFAULT 'none',
  payment_reference text NOT NULL DEFAULT '',
  failure_reason text NOT NULL DEFAULT '',
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at timestamptz,
  ledger_id uuid REFERENCES financial_ledger(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL UNIQUE,
  calculation_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, period_key)
);
CREATE INDEX subscription_charges_client_idx
  ON subscription_charges (client_id, created_at DESC);
CREATE INDEX subscription_charges_retry_idx
  ON subscription_charges (next_retry_at) WHERE status = 'failed';

ALTER TABLE billing_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_charges ENABLE ROW LEVEL SECURITY;

-- Jen admin tenant. Worker (authPool, vlastník schématu) RLS obchází jako
-- u ingestu; klientská session sem nevidí vůbec (žádná politika pro klienta).
CREATE POLICY billing_subscriptions_admin ON billing_subscriptions FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY subscription_charges_admin ON subscription_charges FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());

GRANT SELECT, INSERT, UPDATE, DELETE ON billing_subscriptions, subscription_charges TO rboard_app;
