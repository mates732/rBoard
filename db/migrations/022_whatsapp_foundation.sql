-- 022 – WhatsApp foundation (interní kanál, simulovaný poskytovatel)
--
-- WhatsApp není jen další řádek v `sms_messages`. Zprávy patří do konverzace
-- s jedním kontaktem, která má vlastní životní cyklus (otevřená / čeká /
-- uzavřená), počet nepřečtených a poslední aktivitu. Proto dvě tabulky:
--
--   whatsapp_conversations – jedna konverzace na (klient, telefon kontaktu)
--   whatsapp_messages      – jednotlivé zprávy s stavem doručení
--
-- Stejná pravidla jako u SMS:
--   * `configured` dál vyžaduje **produkční** službu `kind='whatsapp'`.
--     Simulátor tuto podmínku nesplní, takže `operational` zůstane false.
--   * Demo klient (`clients.data_origin='mock'`) smí v neprodukčním prostředí
--     používat simulaci. Ta se počítá zvlášť a UI ji vždy označí.
--   * `simulation_scenario` je jediná stopa simulátoru ve schématu. Produkční
--     poskytovatel ji nečte a v produkci zůstává NULL.
--   * Chybové kódy a texty jsou naše; surová odpověď poskytovatele se neukládá.

-- ---------------------------------------------------------------------------
-- A) Konverzace
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS whatsapp_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,

  -- Telefon kontaktu a číslo, na které píše (firemní číslo klienta/asistenta).
  -- Čísla ukládáme normalizovaná (bez mezer), formátování je věc UI.
  contact_phone text NOT NULL,
  contact_name text,
  business_phone text NOT NULL,

  -- Životní cyklus konverzace, ne stav jedné zprávy.
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'closed')),
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),

  -- Jen pro simulátor. V produkci NULL.
  simulation_scenario text
    CHECK (simulation_scenario IS NULL
           OR simulation_scenario IN ('delivered', 'sent', 'read', 'failed', 'pending')),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  last_inbound_at timestamptz,
  closed_at timestamptz,

  -- Jeden kontakt = jedna konverzace. Opakovaný příchozí kontakt nevytvoří
  -- druhou konverzaci; uzavřenou konverzaci příchozí zpráva znovu otevře.
  CONSTRAINT whatsapp_conversations_contact_key UNIQUE (client_id, contact_phone)
);

CREATE INDEX IF NOT EXISTS whatsapp_conversations_client_activity_idx
  ON whatsapp_conversations (client_id, last_message_at DESC);

CREATE INDEX IF NOT EXISTS whatsapp_conversations_open_idx
  ON whatsapp_conversations (status, last_message_at DESC)
  WHERE status <> 'closed';

COMMENT ON TABLE whatsapp_conversations IS
  'WhatsApp konverzace. Unikátní kontakt na klienta; stav je životní cyklus, ne stav zprávy.';
COMMENT ON COLUMN whatsapp_conversations.simulation_scenario IS
  'Jen pro deterministický simulátor. Produkční poskytovatel ho nečte, v produkci je NULL.';

ALTER TABLE whatsapp_conversations ENABLE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_conversations_tenant_read ON whatsapp_conversations
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY whatsapp_conversations_tenant_insert ON whatsapp_conversations
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());
CREATE POLICY whatsapp_conversations_admin_update ON whatsapp_conversations
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY whatsapp_conversations_tenant_update ON whatsapp_conversations
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());

-- Tenant smí měnit jen stav konverzace a provozní počítadla. Nikdy klienta,
-- kontakt ani historii – ty drží servisní vrstva a neměnné sloupce.
GRANT SELECT, INSERT ON whatsapp_conversations TO rboard_app;
GRANT UPDATE (
  status,
  unread_count,
  assistant_id,
  contact_name,
  last_message_at,
  last_inbound_at,
  closed_at,
  updated_at
) ON whatsapp_conversations TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_conversations TO rboard_auth;

-- ---------------------------------------------------------------------------
-- B) Zprávy
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
  -- Denormalizace kvůli RLS a rychlým dotazům; konzistenci drží aplikace.
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,

  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),

  -- Doručovací stavy WhatsApp: queued → sent → delivered → read; failed/received.
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'received')),
  error_code text,
  error_message text,

  idempotency_key text NOT NULL,
  provider text NOT NULL DEFAULT 'simulator',
  provider_message_id text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),

  simulation_scenario text
    CHECK (simulation_scenario IS NULL
           OR simulation_scenario IN ('delivered', 'sent', 'read', 'failed', 'pending')),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),

  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotence odchozího požadavku na úrovni klienta.
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_idempotency_idx
  ON whatsapp_messages (client_id, idempotency_key);

-- Duplicitní doručení od poskytovatele se ignoruje. Predikát se musí opakovat
-- i v `ON CONFLICT`, jinak PostgreSQL index nenajde.
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_provider_idx
  ON whatsapp_messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS whatsapp_messages_conversation_idx
  ON whatsapp_messages (conversation_id, created_at, id);

CREATE INDEX IF NOT EXISTS whatsapp_messages_retry_idx
  ON whatsapp_messages (status, created_at)
  WHERE status IN ('queued', 'failed');

COMMENT ON TABLE whatsapp_messages IS
  'WhatsApp zprávy. Idempotence (client_id, idempotency_key), doručení (provider, provider_message_id).';
COMMENT ON COLUMN whatsapp_messages.simulation_scenario IS
  'Jen pro deterministický simulátor. Produkční poskytovatel ho nečte, v produkci je NULL.';

ALTER TABLE whatsapp_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_messages_tenant_read ON whatsapp_messages
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY whatsapp_messages_tenant_insert ON whatsapp_messages
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());
CREATE POLICY whatsapp_messages_admin_update ON whatsapp_messages
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY whatsapp_messages_tenant_update ON whatsapp_messages
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());

GRANT SELECT, INSERT ON whatsapp_messages TO rboard_app;
-- Přechody stavu ano; text, čísla ani idempotency klíč tenant nikdy nemění.
GRANT UPDATE (
  status,
  sent_at,
  delivered_at,
  read_at,
  failed_at,
  updated_at,
  error_code,
  error_message,
  attempts,
  provider_message_id
) ON whatsapp_messages TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_messages TO rboard_auth;

-- ---------------------------------------------------------------------------
-- C) Activity Center: hovory + SMS + WhatsApp konverzace
-- ---------------------------------------------------------------------------
-- WhatsApp přidává jeden řádek na **konverzaci**, ne na zprávu. Jinak by
-- seznam interakcí zahltily stovky bublin z jednoho chatu. Detail si načte
-- celou historii zvlášť.
--
-- POZOR: pořadí a typy sloupců musí zůstat stejné jako v migraci 018.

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
  NULL::text AS outcome_detail,
  left(m.body, 160) AS summary,
  false AS has_transcript,
  false AS has_recording
FROM sms_messages m
UNION ALL
SELECT
  'whatsapp'::text AS channel,
  cv.id,
  cv.client_id,
  cv.assistant_id,
  cv.last_message_at AS occurred_at,
  cv.contact_phone AS caller_number,
  cv.business_phone AS recipient_number,
  coalesce(last.direction, 'outbound') AS direction,
  0 AS duration_seconds,
  -- Stav konverzace (open/pending/closed), ne stav jedné zprávy.
  cv.status AS call_status,
  NULL::text AS outcome,
  NULL::text AS outcome_detail,
  left(coalesce(last.body, ''), 160) AS summary,
  false AS has_transcript,
  false AS has_recording
FROM whatsapp_conversations cv
LEFT JOIN LATERAL (
  SELECT wm.direction, wm.body
    FROM whatsapp_messages wm
   WHERE wm.conversation_id = cv.id AND wm.client_id = cv.client_id
   ORDER BY wm.created_at DESC, wm.id DESC
   LIMIT 1
) last ON true;

COMMENT ON VIEW client_activity IS
  'Sjednocený pohled na interakce (hovory, SMS, WhatsApp konverzace). Nikdy neobsahuje obsah přepisu ani URL nahrávky.';

-- Bez `security_invoker` by pohled obcházel RLS (nález z migrace 017).
ALTER VIEW client_activity SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- D) Registr funkcí: kód pro WhatsApp teď existuje
-- ---------------------------------------------------------------------------

UPDATE premium_features
   SET implemented = true,
       description = 'Konverzace a zprávy přes interní rozhraní poskytovatele. Produkční brána se doplní v integrační fázi.'
 WHERE key = 'whatsapp';
