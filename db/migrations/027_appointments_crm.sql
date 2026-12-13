-- 027 – Fáze 2D, Stage 4: termíny a interní CRM handoffy
--
-- Co tato migrace zakládá a proč:
--
-- A) `appointments` + `appointment_events`
--    Interní jednomístný kalendář. Sloty se nikde neukládají – počítají se
--    z konfigurace workflow (`settings`) mínus aktivní termíny. Žádná tabulka
--    obsazenosti, žádný externí kalendář, žádná synchronizace.
--
-- B) `crm_handoffs` + `crm_handoff_events`
--    Interní fronta předání. Drží kontakt, náš vlastní souhrn a stav.
--    Žádné odesílání do externího CRM, žádné webhooky, žádný přepis hovoru.
--
-- C) Nic, co by se dotklo peněz
--    Ani termín, ani handoff nevytváří `usage_events`. Simulace zůstává
--    simulací; `data_origin` rozlišuje demo data od provozních.
--
-- Vzor RLS a grantů je stejný jako u 022/025/026: tenant vidí a zakládá jen
-- svoje řádky, měnit smí jen průběh (stav, časy, přiřazení), historie je
-- append-only. Migrace je idempotentní.

-- ---------------------------------------------------------------------------
-- A) Termíny
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
  contact_name text CHECK (contact_name IS NULL OR length(contact_name) BETWEEN 1 AND 120),
  contact_phone text NOT NULL CHECK (length(contact_phone) BETWEEN 6 AND 20),
  -- Služba je text ze seznamu v konfiguraci workflow, ne nová tabulka.
  service text NOT NULL CHECK (length(service) BETWEEN 1 AND 120),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'confirmed', 'cancelled', 'completed', 'no_show')),
  source text NOT NULL DEFAULT 'admin'
    CHECK (source IN ('automation', 'portal', 'admin')),
  notes text CHECK (notes IS NULL OR length(notes) <= 2000),
  -- Přesun nikdy nemění původní řádek; založí nový a odkáže se sem.
  rescheduled_from uuid REFERENCES appointments(id) ON DELETE SET NULL,
  cancel_reason text CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 200),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (client_id, idempotency_key),
  CHECK (ends_at > starts_at)
);

COMMENT ON TABLE appointments IS
  'Interní termín. Sloty se neukládají, počítají se z konfigurace workflow a aktivních termínů.';

CREATE INDEX IF NOT EXISTS appointments_client_time_idx
  ON appointments (client_id, starts_at, id);

-- Jeden aktivní termín v jednom čase. Pro 2D stačí jednomístný demo kalendář;
-- zrušené a dokončené termíny slot neuvolňují přes index, jen přes podmínku.
CREATE UNIQUE INDEX IF NOT EXISTS appointments_active_slot_idx
  ON appointments (client_id, starts_at)
  WHERE status IN ('requested', 'confirmed');

ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS appointments_tenant_read ON appointments;
CREATE POLICY appointments_tenant_read ON appointments
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS appointments_tenant_insert ON appointments;
CREATE POLICY appointments_tenant_insert ON appointments
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS appointments_admin_update ON appointments;
CREATE POLICY appointments_admin_update ON appointments
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());

DROP POLICY IF EXISTS appointments_tenant_update ON appointments;
CREATE POLICY appointments_tenant_update ON appointments
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());

GRANT SELECT, INSERT ON appointments TO rboard_app;
-- Tenant smí posunout jen průběh. Vlastníka, kontakt, idempotency klíč ani
-- zdroj měnit nesmí – jinak by šlo podstrčit cizí rezervaci.
GRANT UPDATE (
  status,
  starts_at,
  ends_at,
  notes,
  cancel_reason,
  rescheduled_from,
  updated_at
) ON appointments TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON appointments TO rboard_auth;

CREATE TABLE IF NOT EXISTS appointment_events (
  id bigserial PRIMARY KEY,
  appointment_id uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  status text NOT NULL,
  note text CHECK (note IS NULL OR length(note) <= 500),
  actor text NOT NULL DEFAULT 'system'
    CHECK (actor IN ('system', 'client', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE appointment_events IS
  'Append-only historie termínu. Zrušení a přesun musí být dohledatelné i po změně řádku.';

CREATE INDEX IF NOT EXISTS appointment_events_appointment_idx
  ON appointment_events (appointment_id, id);

ALTER TABLE appointment_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS appointment_events_tenant_read ON appointment_events;
CREATE POLICY appointment_events_tenant_read ON appointment_events
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS appointment_events_tenant_insert ON appointment_events;
CREATE POLICY appointment_events_tenant_insert ON appointment_events
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

GRANT SELECT, INSERT ON appointment_events TO rboard_app;
GRANT USAGE, SELECT ON SEQUENCE appointment_events_id_seq TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON appointment_events TO rboard_auth;

-- ---------------------------------------------------------------------------
-- B) Interní CRM handoffy
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS crm_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  contact_name text CHECK (contact_name IS NULL OR length(contact_name) BETWEEN 1 AND 120),
  contact_phone text CHECK (contact_phone IS NULL OR length(contact_phone) BETWEEN 6 AND 20),
  -- Náš vlastní souhrn. Nikdy přepis hovoru ani odpověď poskytovatele.
  summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 2000),
  source_channel text CHECK (source_channel IS NULL OR source_channel IN (
    'call', 'outbound', 'appointment', 'manual'
  )),
  source_id uuid,
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'assigned', 'in_progress', 'closed')),
  -- Interní jméno nebo název fronty. Žádný externí uživatel.
  assigned_to text CHECK (assigned_to IS NULL OR length(assigned_to) <= 120),
  priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('normal', 'high')),
  closed_at timestamptz,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (client_id, idempotency_key)
);

COMMENT ON TABLE crm_handoffs IS
  'Interní fronta předání. Žádné externí CRM, žádné odesílání kontaktů.';

CREATE INDEX IF NOT EXISTS crm_handoffs_queue_idx
  ON crm_handoffs (client_id, status, priority, created_at DESC);

ALTER TABLE crm_handoffs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS crm_handoffs_tenant_read ON crm_handoffs;
CREATE POLICY crm_handoffs_tenant_read ON crm_handoffs
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS crm_handoffs_tenant_insert ON crm_handoffs;
CREATE POLICY crm_handoffs_tenant_insert ON crm_handoffs
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS crm_handoffs_admin_update ON crm_handoffs;
CREATE POLICY crm_handoffs_admin_update ON crm_handoffs
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());

DROP POLICY IF EXISTS crm_handoffs_tenant_update ON crm_handoffs;
CREATE POLICY crm_handoffs_tenant_update ON crm_handoffs
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());

GRANT SELECT, INSERT ON crm_handoffs TO rboard_app;
GRANT UPDATE (
  status,
  assigned_to,
  priority,
  summary,
  closed_at,
  updated_at
) ON crm_handoffs TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_handoffs TO rboard_auth;

CREATE TABLE IF NOT EXISTS crm_handoff_events (
  id bigserial PRIMARY KEY,
  handoff_id uuid NOT NULL REFERENCES crm_handoffs(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  status text NOT NULL,
  note text CHECK (note IS NULL OR length(note) <= 500),
  actor text NOT NULL DEFAULT 'system'
    CHECK (actor IN ('system', 'client', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm_handoff_events IS
  'Append-only historie handoffu: přiřazení, přechody stavu, uzavření.';

CREATE INDEX IF NOT EXISTS crm_handoff_events_handoff_idx
  ON crm_handoff_events (handoff_id, id);

ALTER TABLE crm_handoff_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS crm_handoff_events_tenant_read ON crm_handoff_events;
CREATE POLICY crm_handoff_events_tenant_read ON crm_handoff_events
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS crm_handoff_events_tenant_insert ON crm_handoff_events;
CREATE POLICY crm_handoff_events_tenant_insert ON crm_handoff_events
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

GRANT SELECT, INSERT ON crm_handoff_events TO rboard_app;
GRANT USAGE, SELECT ON SEQUENCE crm_handoff_events_id_seq TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_handoff_events TO rboard_auth;

-- ---------------------------------------------------------------------------
-- C) Kontrola, že nic nesahá na peníze
-- ---------------------------------------------------------------------------
-- Termín ani handoff nejsou kanálová interakce, takže se do `client_activity`
-- nepřidávají. Notifikace k termínu je normální SMS/WhatsApp zpráva a počítá
-- se přesně jednou v Activity Center, stejně jako dnes.
