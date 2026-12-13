-- 001 – výchozí schéma rBoard (Fáze 1)
-- Tento soubor je zmrazená historická migrace. Nové změny patří do nových souborů
-- v db/migrations/, tento už needituj – běžící databáze by se rozešly se schématem.
--
-- RLS: tabulky vlastní role rboard_auth. Aplikační provoz používá roli rboard_app,
-- která má vynucené RLS a vidí jen data povolená app.is_admin / app.client_id.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rboard_auth') THEN
    CREATE ROLE rboard_auth LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rboard_app') THEN
    CREATE ROLE rboard_app LOGIN;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS app_meta (
  key text PRIMARY KEY,
  value text NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_name text NOT NULL,
  contact_name text NOT NULL,
  email text NOT NULL,
  phone text NOT NULL,
  ico text NOT NULL,
  dic text,
  street text NOT NULL,
  city text NOT NULL,
  zip text NOT NULL,
  country text NOT NULL DEFAULT 'CZ',
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('trial', 'active', 'paused', 'ended')),
  billing_model text NOT NULL DEFAULT 'subscription'
    CHECK (billing_model IN ('subscription', 'prepaid')),
  monthly_fee_czk numeric(12,2) NOT NULL DEFAULT 0,
  included_minutes integer NOT NULL DEFAULT 0,
  overage_rate_czk numeric(10,4) NOT NULL DEFAULT 0,
  credit_balance_czk numeric(12,2) NOT NULL DEFAULT 0,
  credit_threshold_pct integer NOT NULL DEFAULT 20,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'client')),
  client_id uuid REFERENCES clients(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  CONSTRAINT client_users_need_client CHECK (role = 'admin' OR client_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  user_agent text
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS assistants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  name text NOT NULL,
  provider text NOT NULL DEFAULT 'vapi',
  external_id text NOT NULL,
  phone_number text NOT NULL,
  status text NOT NULL DEFAULT 'provisioning'
    CHECK (status IN ('active', 'inactive', 'paused', 'error', 'provisioning')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistants_client_idx ON assistants(client_id);

CREATE TABLE IF NOT EXISTS client_services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('voice', 'sms', 'whatsapp', 'email', 'integration', 'number')),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  monthly_price_czk numeric(12,2) NOT NULL DEFAULT 0,
  activated_at timestamptz NOT NULL DEFAULT now(),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock'))
);
CREATE INDEX IF NOT EXISTS client_services_client_idx ON client_services(client_id);

CREATE TABLE IF NOT EXISTS calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
  external_id text NOT NULL UNIQUE,
  caller_number text NOT NULL,
  direction text NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
  started_at timestamptz NOT NULL,
  duration_seconds integer NOT NULL DEFAULT 0,
  outcome text NOT NULL CHECK (outcome IN ('answered', 'transferred', 'missed', 'voicemail')),
  summary text,
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock'))
);
CREATE INDEX IF NOT EXISTS calls_client_started_idx ON calls(client_id, started_at DESC);
CREATE INDEX IF NOT EXISTS calls_started_idx ON calls(started_at DESC);

CREATE TABLE IF NOT EXISTS usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
  service text NOT NULL CHECK (service IN ('vapi', 'sms', 'whatsapp', 'email', 'other')),
  event_type text NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity >= 0),
  unit text NOT NULL,
  occurred_at timestamptz NOT NULL,
  external_id text NOT NULL UNIQUE,
  unit_price_czk numeric(12,4) NOT NULL DEFAULT 0,
  cost_czk numeric(12,4) NOT NULL DEFAULT 0,
  amount_czk numeric(12,2) NOT NULL DEFAULT 0,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_events_client_time_idx ON usage_events(client_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS usage_events_time_idx ON usage_events(occurred_at DESC);

CREATE TABLE IF NOT EXISTS usage_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  service text NOT NULL CHECK (service IN ('vapi', 'sms', 'whatsapp')),
  unit text NOT NULL,
  included_quantity numeric(14,3) NOT NULL,
  period text NOT NULL DEFAULT 'monthly',
  warn_75_sent_at timestamptz,
  warn_90_sent_at timestamptz,
  warn_100_sent_at timestamptz,
  UNIQUE (client_id, service)
);

CREATE TABLE IF NOT EXISTS operating_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  category text NOT NULL,
  amount_czk numeric(12,2) NOT NULL,
  period_month date NOT NULL,
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock'))
);

CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  number text NOT NULL UNIQUE,
  period_start date NOT NULL,
  period_end date NOT NULL,
  issued_at date NOT NULL,
  due_at date NOT NULL,
  amount_czk numeric(12,2) NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'due', 'paid', 'overdue', 'void')),
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  paid_at date,
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock'))
);
CREATE INDEX IF NOT EXISTS invoices_client_idx ON invoices(client_id, issued_at DESC);

CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  amount_czk numeric(12,2) NOT NULL,
  method text NOT NULL CHECK (method IN ('bank', 'card', 'credit', 'cash')),
  reference text,
  paid_at date NOT NULL,
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock'))
);
CREATE INDEX IF NOT EXISTS payments_client_idx ON payments(client_id, paid_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audience text NOT NULL CHECK (audience IN ('admin', 'client')),
  client_id uuid REFERENCES clients(id) ON DELETE CASCADE,
  type text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title text NOT NULL,
  body text NOT NULL,
  link text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),
  CONSTRAINT client_audience_needs_client CHECK (audience = 'admin' OR client_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS notifications_audience_idx ON notifications(audience, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_email text NOT NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  changes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_created_idx ON audit_log(created_at DESC);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_is_admin() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.is_admin', true), 'false') = 'true'
$$;

CREATE OR REPLACE FUNCTION app_client_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.client_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid
$$;

ALTER TABLE clients ENABLE ROW LEVEL SECURITY;
CREATE POLICY clients_tenant ON clients
  USING (app_is_admin() OR id = app_client_id())
  WITH CHECK (app_is_admin());

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_self_or_admin ON users
  USING (app_is_admin() OR id = app_user_id())
  WITH CHECK (app_is_admin());

ALTER TABLE assistants ENABLE ROW LEVEL SECURITY;
CREATE POLICY assistants_tenant ON assistants
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin() OR client_id = app_client_id());

ALTER TABLE client_services ENABLE ROW LEVEL SECURITY;
CREATE POLICY client_services_tenant ON client_services
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin());

ALTER TABLE calls ENABLE ROW LEVEL SECURITY;
CREATE POLICY calls_tenant ON calls
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin());

ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY usage_events_tenant ON usage_events
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin() OR client_id = app_client_id());

ALTER TABLE usage_limits ENABLE ROW LEVEL SECURITY;
CREATE POLICY usage_limits_tenant ON usage_limits
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin());

ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
CREATE POLICY invoices_tenant ON invoices
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin());

ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY payments_tenant ON payments
  USING (app_is_admin() OR client_id = app_client_id())
  WITH CHECK (app_is_admin());

ALTER TABLE operating_costs ENABLE ROW LEVEL SECURITY;
CREATE POLICY operating_costs_admin ON operating_costs
  USING (app_is_admin())
  WITH CHECK (app_is_admin());

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY notifications_audience ON notifications
  USING (
    (audience = 'admin' AND app_is_admin())
    OR (audience = 'client' AND client_id = app_client_id())
  )
  WITH CHECK (app_is_admin() OR client_id = app_client_id());

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_log_admin ON audit_log
  USING (app_is_admin())
  WITH CHECK (app_is_admin());

-- ---------------------------------------------------------------------------
-- Grants for the application role
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA public TO rboard_app;
GRANT SELECT, INSERT, UPDATE ON clients, users, assistants, client_services, calls,
  usage_events, usage_limits, invoices, payments, notifications, audit_log TO rboard_app;
GRANT SELECT ON operating_costs, app_meta TO rboard_app;
REVOKE ALL ON sessions FROM rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO rboard_auth;

-- updated_at trigger
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS clients_touch ON clients;
CREATE TRIGGER clients_touch BEFORE UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS assistants_touch ON assistants;
CREATE TRIGGER assistants_touch BEFORE UPDATE ON assistants
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
