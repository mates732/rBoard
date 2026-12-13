-- 018 – SMS foundation (interní kanál, simulovaný poskytovatel)
--
-- Co tahle migrace zavádí:
--   1. `sms_messages` – jedna zpráva = jeden řádek, idempotentní zápis.
--   2. Pohled `client_activity` rozšířený o SMS (UNION ALL), takže se zprávy
--      objeví ve stejném seznamu jako hovory. Sloupce zůstávají stejné.
--   3. `premium_features.sms.implemented = true` – kód teď existuje.
--
-- Zásadní rozhodnutí (drží se pravidla „simulátor není produkce“):
--   * `configured` pro SMS dál vyžaduje **produkční** službu
--     (`client_services.data_origin = 'production'`). Simulátor ji nesplní,
--     takže `operational` zůstane false a klient v produkci SMS neuvidí.
--   * Demo klient (`clients.data_origin = 'mock'`) může v neprodukčním
--     prostředí funkci používat v režimu **simulace**. To se počítá zvlášť
--     (viz `server/features.ts`) a UI to označí jako „Simulováno“.
--   * `sms_messages.simulation_scenario` je jediná stopa simulátoru ve
--     schématu. Produkční poskytovatel ji ignoruje; v produkci zůstává NULL.

-- ---------------------------------------------------------------------------
-- A) Zprávy
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sms_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,

  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  -- Čísla ukládáme jako text přesně tak, jak přišla; formátování je věc UI.
  from_number text NOT NULL,
  to_number text NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),

  status text NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'received')),
  -- Chybový kód a zpráva jsou naše, ne surová odpověď poskytovatele.
  error_code text,
  error_message text,

  -- Idempotence na úrovni klienta: stejný klíč nevytvoří druhou zprávu.
  idempotency_key text NOT NULL,
  provider text NOT NULL DEFAULT 'simulator',
  -- ID u poskytovatele. Pro příchozí je to klíč idempotence doručení.
  provider_message_id text,
  attempts integer NOT NULL DEFAULT 0,

  -- Jen pro simulátor (delivered / sent / failed / pending). V produkci NULL.
  simulation_scenario text
    CHECK (simulation_scenario IS NULL OR simulation_scenario IN ('delivered', 'sent', 'failed', 'pending')),

  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),

  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  delivered_at timestamptz,
  failed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotence: opakovaný požadavek se stejným klíčem narazí na tento index.
CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_idempotency_idx
  ON sms_messages (client_id, idempotency_key);

-- Duplicitní doručení od poskytovatele (stejné provider_message_id) se ignoruje.
CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_provider_idx
  ON sms_messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sms_messages_client_created_idx
  ON sms_messages (client_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sms_messages_pending_idx
  ON sms_messages (status, created_at)
  WHERE status = 'queued';

COMMENT ON TABLE sms_messages IS
  'SMS zprávy. Idempotence přes (client_id, idempotency_key), doručení přes (provider, provider_message_id).';
COMMENT ON COLUMN sms_messages.simulation_scenario IS
  'Jen pro deterministický simulátor. Produkční poskytovatel ho nečte, v produkci je NULL.';

ALTER TABLE sms_messages ENABLE ROW LEVEL SECURITY;

-- Čtení: vlastní klient nebo admin. Zápis z tenanta jen pro vlastní zprávu
-- (posílání z portálu), přechody stavu dělá servisní role.
CREATE POLICY sms_messages_tenant_read ON sms_messages
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY sms_messages_tenant_insert ON sms_messages
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());
CREATE POLICY sms_messages_admin_update ON sms_messages
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());

GRANT SELECT, INSERT, UPDATE ON sms_messages TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sms_messages TO rboard_auth;

-- ---------------------------------------------------------------------------
-- B) Activity Center: hovory + SMS ve stejném tvaru
-- ---------------------------------------------------------------------------
-- POZOR: pořadí a typy sloupců musí zůstat stejné, jinak se rozbije
-- `SELECT a.*` i DTO v portálu. Nový kanál = další UNION ALL.

CREATE OR REPLACE VIEW client_activity AS
SELECT
  'call'::text AS channel,
  c.id,
  c.client_id,
  c.assistant_id,
  c.started_at AS occurred_at,
  c.caller_number,
  c.recipient_number,
  c.direction,
  c.duration_seconds,
  c.call_status,
  c.outcome,
  c.outcome_detail,
  c.summary,
  (c.transcript IS NOT NULL OR c.transcript_messages IS NOT NULL) AS has_transcript,
  (c.recording_url IS NOT NULL OR c.recording_ref IS NOT NULL) AS has_recording
FROM calls c
UNION ALL
SELECT
  'sms'::text AS channel,
  m.id,
  m.client_id,
  m.assistant_id,
  m.created_at AS occurred_at,
  m.from_number AS caller_number,
  m.to_number AS recipient_number,
  m.direction,
  0 AS duration_seconds,
  m.status AS call_status,
  NULL::text AS outcome,
  -- Do seznamu neposíláme surovou chybu poskytovatele; detail ji vydá
  -- jen jako naši větu (viz `server/sms.ts`).
  NULL::text AS outcome_detail,
  -- Náhled textu; plný text řeší detail.
  left(m.body, 160) AS summary,
  false AS has_transcript,
  false AS has_recording
FROM sms_messages m;

COMMENT ON VIEW client_activity IS
  'Sjednocený pohled na interakce (hovory, SMS). Příznaky přepisu/nahrávky, nikdy obsah ani URL.';

-- `CREATE OR REPLACE VIEW` dědí reloptions, ale nastavujeme je explicitně:
-- bez `security_invoker` by pohled obcházel RLS (nález z migrace 017).
ALTER VIEW client_activity SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- C) Registr funkcí: kód pro SMS teď existuje
-- ---------------------------------------------------------------------------

UPDATE premium_features
   SET implemented = true,
       description = 'Odesílání a příjem SMS přes interní rozhraní poskytovatele. Produkční brána se doplní v integrační fázi.'
 WHERE key = 'sms';

-- Demo klienti (`data_origin = 'mock'`) mohou v neprodukčním prostředí SMS
-- zkoušet v simulačním režimu. Produkční klient tuhle cestu nemá.
COMMENT ON COLUMN clients.data_origin IS
  'production = skutečný klient; mock = demo. Demo smí v neprodukčním prostředí používat simulované funkce.';
