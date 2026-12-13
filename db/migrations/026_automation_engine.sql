-- 026 – Fáze 2D, základ automation enginu
--
-- Co tato migrace zakládá a proč:
--
-- A) `premium_features.simulation_only`
--    Automation v 2D umí jen simulaci. `implemented = true` dosud znamenalo
--    „kód existuje a smí do provozu“ – u automatizace by to bylo lež.
--    Nový příznak drží `operational` ve false, i když je funkce zapnutá
--    a nakonfigurovaná. Až vznikne skutečná integrace, změní se jeden
--    boolean a přibude test; nemění se pět míst v kódu.
--
-- B) Tři tabulky enginu
--    `client_automations` – konfigurace workflow u klienta. `configured`
--      funkce se odvozuje z existence zapnutého řádku, ne z uloženého
--      příznaku, který by mohl lhát.
--    `automation_runs`    – jedno spuštění = jeden řádek. Nese dedupe klíč,
--      stav, plán a minimální kontext pro pozdější provedení.
--    `automation_run_steps` – append-only historie kroků; z ní se skládá
--      časová osa v administraci a dokazuje se „přesně jednou“.
--
-- Záměrně tu NEJSou:
--   * definice workflow (jsou v kódu, `server/automations/registry.ts`),
--   * nový kanál v `client_activity` (automatizace vytváří skutečné SMS,
--     WhatsApp zprávy a hovory, takže se objeví právě jednou jako ony),
--   * nic, co by sahalo na `usage_events`, rozpočty nebo peníze.
--
-- Migrace je idempotentní jako všechny předchozí: IF NOT EXISTS, DROP POLICY
-- IF EXISTS a uzavřený CHECK se zahodí a založí znovu.

-- ---------------------------------------------------------------------------
-- A) Registr funkcí: příznak „jen simulace“
-- ---------------------------------------------------------------------------

ALTER TABLE premium_features
  ADD COLUMN IF NOT EXISTS simulation_only boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN premium_features.simulation_only IS
  'Funkce je hotová jen pro simulaci. Nikdy nesmí být operational, dokud nevznikne skutečná integrace.';

-- `integration` je od migrace 013 uzavřený seznam. Automatizace potřebuje
-- vlastní druh, protože se neptá na produkční bránu žádného kanálu – ptá se
-- na konfiguraci workflow. Seznam zůstává uzavřený.
ALTER TABLE premium_features
  DROP CONSTRAINT IF EXISTS premium_features_integration_check;

ALTER TABLE premium_features
  ADD CONSTRAINT premium_features_integration_check
  CHECK (integration IS NULL OR integration IN (
    'internal', 'vapi', 'sms', 'whatsapp', 'outbound', 'automation', 'none'
  ));

-- ---------------------------------------------------------------------------
-- B) Konfigurace workflow u klienta
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS client_automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  -- Klíč z registru funkcí. Kategorii `automation` ověřuje API při zápisu;
  -- databáze drží aspoň to, že klíč vůbec existuje.
  workflow_key text NOT NULL REFERENCES premium_features(key) ON DELETE CASCADE,
  -- Vypnutí workflow nemaže historii ani nastavení.
  enabled boolean NOT NULL DEFAULT true,
  -- Prodleva před akcí. U workflow E je to offset před termínem.
  delay_seconds integer NOT NULL DEFAULT 0
    CHECK (delay_seconds BETWEEN 0 AND 604800),
  -- Šablona zprávy. NULL u workflow, které zprávu neposílá.
  template text CHECK (template IS NULL OR length(template) BETWEEN 1 AND 1000),
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
  -- Jen známé klíče; validuje zod při zápisu i čtení (defenzivně).
  conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  -- Od kdy se mají brát nové podněty. Bez toho by zapnutí workflow rozjelo
  -- follow-upy na všechny historické hovory v demo datech.
  watching_since timestamptz NOT NULL DEFAULT now(),
  last_scan_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (client_id, workflow_key)
);

COMMENT ON TABLE client_automations IS
  'Konfigurace jednoho workflow u klienta. `configured` funkce = existuje řádek s enabled = true.';

CREATE INDEX IF NOT EXISTS client_automations_client_idx
  ON client_automations (client_id);

-- Sken hledá zapnuté konfigurace; vypnuté nemá smysl procházet.
CREATE INDEX IF NOT EXISTS client_automations_enabled_idx
  ON client_automations (workflow_key, last_scan_at)
  WHERE enabled;

ALTER TABLE client_automations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_automations_tenant_read ON client_automations;
CREATE POLICY client_automations_tenant_read ON client_automations
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

-- Konfiguraci v 2D mění jen administrátor. Klient ji vidí, ale nepíše.
DROP POLICY IF EXISTS client_automations_admin_insert ON client_automations;
CREATE POLICY client_automations_admin_insert ON client_automations
  FOR INSERT WITH CHECK (app_is_admin());

DROP POLICY IF EXISTS client_automations_admin_update ON client_automations;
CREATE POLICY client_automations_admin_update ON client_automations
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());

GRANT SELECT, INSERT, UPDATE ON client_automations TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON client_automations TO rboard_auth;

-- ---------------------------------------------------------------------------
-- C) Spuštění
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS automation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  workflow_key text NOT NULL REFERENCES premium_features(key) ON DELETE CASCADE,

  trigger_type text NOT NULL CHECK (trigger_type IN (
    'call.missed', 'call.completed', 'outbound.no_answer',
    'appointment.confirmed', 'manual'
  )),

  -- Stabilní identita podnětu. Stejná událost doručená dvakrát (sken +
  -- ruční podnět, dva workery) nesmí založit druhé spuštění.
  dedupe_key text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),

  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN (
    'scheduled', 'running', 'succeeded', 'failed', 'cancelled', 'skipped'
  )),

  run_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,

  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Kopie z konfigurace v okamžiku vzniku: změna configu nesmí změnit
  -- pravidla běžícího spuštění.
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),

  -- Naše bezpečná věta, nikdy surová odpověď knihovny ani poskytovatele.
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 1000),
  -- Proč spuštění skončilo skipped/cancelled (feature_disabled, too_late, …).
  reason text,

  source_channel text CHECK (source_channel IS NULL OR source_channel IN (
    'call', 'outbound', 'appointment', 'manual'
  )),
  source_id uuid,

  -- Kopie kontaktu pro pozdější provedení; vstup se mezitím může změnit.
  subject_phone text,
  contact_name text,

  -- Minimální data pro kroky (účel hovoru, služba, slot). Nikdy přepis,
  -- nahrávka ani obsah zprávy.
  context jsonb NOT NULL DEFAULT '{}'::jsonb,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (client_id, workflow_key, dedupe_key)
);

COMMENT ON TABLE automation_runs IS
  'Jedno spuštění workflow. Dedupe klíč + podmíněný UPDATE drží „přesně jednou“; výstupy jsou v automation_run_steps.';
COMMENT ON COLUMN automation_runs.max_attempts IS
  'Kopie max_attempts z konfigurace při vzniku spuštění.';

-- Claim: jen naplánovaná spuštění, která už mají být provedena.
CREATE INDEX IF NOT EXISTS automation_runs_due_idx
  ON automation_runs (run_at, id)
  WHERE status = 'scheduled';

-- Seznam v administraci i v portálu: klient + čas sestupně.
CREATE INDEX IF NOT EXISTS automation_runs_client_idx
  ON automation_runs (client_id, created_at DESC, id DESC);

-- Pravidlo „jeden follow-up na zdrojovou interakci“ a dohledatelnost zdroje.
CREATE INDEX IF NOT EXISTS automation_runs_source_idx
  ON automation_runs (client_id, source_channel, source_id)
  WHERE source_id IS NOT NULL;

-- Filtr podle workflow a stavu v administraci.
CREATE INDEX IF NOT EXISTS automation_runs_workflow_idx
  ON automation_runs (workflow_key, status, created_at DESC);

ALTER TABLE automation_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS automation_runs_tenant_read ON automation_runs;
CREATE POLICY automation_runs_tenant_read ON automation_runs
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS automation_runs_tenant_insert ON automation_runs;
CREATE POLICY automation_runs_tenant_insert ON automation_runs
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS automation_runs_admin_update ON automation_runs;
CREATE POLICY automation_runs_admin_update ON automation_runs
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());

DROP POLICY IF EXISTS automation_runs_tenant_update ON automation_runs;
CREATE POLICY automation_runs_tenant_update ON automation_runs
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());

GRANT SELECT, INSERT ON automation_runs TO rboard_app;
-- Engine posouvá jen průběh. Vlastníka, workflow, dedupe klíč ani zdroj
-- nemění – jinak by šlo podstrčit cizí spuštění.
GRANT UPDATE (
  status,
  run_at,
  started_at,
  finished_at,
  attempts,
  last_error,
  reason,
  updated_at
) ON automation_runs TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON automation_runs TO rboard_auth;

-- ---------------------------------------------------------------------------
-- D) Kroky spuštění
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS automation_run_steps (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  -- Pořadí v rámci spuštění: 1, 2, 3…
  seq integer NOT NULL CHECK (seq > 0),
  kind text NOT NULL CHECK (kind IN (
    'trigger', 'condition', 'schedule', 'action', 'result',
    'retry', 'cancel', 'skip', 'error'
  )),
  status text NOT NULL CHECK (status IN ('ok', 'skipped', 'failed')),
  -- Naše věta pro UI.
  detail text CHECK (detail IS NULL OR length(detail) <= 1000),

  -- Co krok vytvořil. Ukládá se jen odkaz, ne obsah zprávy.
  output_kind text CHECK (output_kind IS NULL OR output_kind IN (
    'sms', 'whatsapp', 'outbound_call', 'appointment', 'crm_handoff'
  )),
  output_id uuid,

  created_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (run_id, seq),
  -- Dvojice musí být vyplněná celá, nebo vůbec.
  CHECK ((output_kind IS NULL) = (output_id IS NULL))
);

COMMENT ON TABLE automation_run_steps IS
  'Append-only historie kroků spuštění. Texty jsou naše; žádný obsah přepisu ani odpovědi poskytovatele.';

CREATE INDEX IF NOT EXISTS automation_run_steps_run_idx
  ON automation_run_steps (run_id, seq);

-- Jeden vytvořený výstup patří nejvýš jednomu spuštění. Je to datový důkaz
-- „Activity Center přesně jednou“; zápis kroku proto používá
-- ON CONFLICT DO NOTHING a nesmí na indexu spadnout.
CREATE UNIQUE INDEX IF NOT EXISTS automation_run_steps_output_idx
  ON automation_run_steps (client_id, output_kind, output_id)
  WHERE output_id IS NOT NULL;

ALTER TABLE automation_run_steps ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS automation_run_steps_tenant_read ON automation_run_steps;
CREATE POLICY automation_run_steps_tenant_read ON automation_run_steps
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS automation_run_steps_tenant_insert ON automation_run_steps;
CREATE POLICY automation_run_steps_tenant_insert ON automation_run_steps
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

-- Historie se nepřepisuje ani nemaže.
GRANT SELECT, INSERT ON automation_run_steps TO rboard_app;
GRANT USAGE, SELECT ON SEQUENCE automation_run_steps_id_seq TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON automation_run_steps TO rboard_auth;

-- ---------------------------------------------------------------------------
-- E) Registr: pět workflowů, které Fáze 2D umí
-- ---------------------------------------------------------------------------
-- `crm_integration` zůstává nedotčený (`implemented = false`): je vyhrazený
-- pro budoucí skutečné napojení na klientské CRM, které 2D nedělá. Interní
-- handoff má vlastní klíč `crm_handoffs`.
--
-- `default_enabled` se záměrně nepřepisuje – nová verze registru nesmí
-- změnit stav existujících klientů.

INSERT INTO premium_features
  (key, name, description, default_enabled, sort_order, category, implemented, integration, simulation_only)
VALUES
  ('sms_followups',
   'Automatické SMS follow-upy',
   'Simulovaná SMS po nedovolaném hovoru. Prodleva, šablona a klidové hodiny jsou v konfiguraci workflow.',
   false, 90, 'automation', true, 'automation', true),
  ('whatsapp_followups',
   'Automatické WhatsApp follow-upy',
   'Simulovaná WhatsApp zpráva po proběhlém hovoru nebo na ruční podnět.',
   false, 95, 'automation', true, 'automation', true),
  ('appointment_booking',
   'Rezervace termínů',
   'Interní kalendář: volné termíny z konfigurace, potvrzení, zrušení a přesun. Žádný externí kalendář.',
   false, 100, 'automation', true, 'automation', true),
  ('scheduled_calls',
   'Naplánované odchozí hovory',
   'Simulovaný odchozí hovor vytvořený automatem (např. připomínka termínu). Skutečný hovor nevzniká.',
   false, 105, 'automation', true, 'automation', true),
  ('crm_handoffs',
   'Interní CRM handoff',
   'Předání kontaktu a shrnutí interakce do interní fronty s přiřazením a stavem. Žádné externí CRM.',
   false, 115, 'automation', true, 'automation', true)
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  sort_order = EXCLUDED.sort_order,
  category = EXCLUDED.category,
  implemented = EXCLUDED.implemented,
  integration = EXCLUDED.integration,
  simulation_only = EXCLUDED.simulation_only;

-- ---------------------------------------------------------------------------
-- F) Kontrola, že migrace neotevřela víc, než má
-- ---------------------------------------------------------------------------
-- Automation klíče musí být simulation_only. Kdyby je někdo omylem přepnul,
-- `operational` by tvrdilo připravenost do provozu, kterou kód nemá.
DO $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad
    FROM premium_features
   WHERE integration = 'automation' AND NOT simulation_only;
  IF bad > 0 THEN
    RAISE EXCEPTION 'Automatizační funkce musí mít simulation_only = true (nalezeno %)', bad;
  END IF;
END $$;

COMMENT ON TABLE premium_features IS
  'Registr funkcí. simulation_only = true znamená hotovo jen pro simulaci; nikdy není operational.';
