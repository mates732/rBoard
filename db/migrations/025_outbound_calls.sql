-- 025 – Odchozí hovory (interní kanál, deterministický simulátor)
--
-- Proč vlastní tabulka, a ne řádek v `calls`:
--
--   `calls` je záznam o **skutečném hovoru**, který hlásí poskytovatel
--   (dnes Vapi příchozí). Odchozí požadavek ale vzniká u nás, dřív než
--   existuje hovor: má účel, naplánování, stav fronty a vlastní životní
--   cyklus. Kdyby se míchal do `calls`, nešlo by rozlišit „klient požádal“
--   od „poskytovatel potvrdil“.
--
--   Proto:
--     * `outbound_calls`      = požadavek + jeho (simulovaný) průběh,
--     * `calls`              = skutečný hovor; propojení přes `call_id`,
--     * `outbound_call_events` = historie přechodů (audit).
--
--   `call_id` zůstává v této fázi NULL – živý poskytovatel je mimo rozsah
--   Fáze 2C. Pohled `client_activity` je na propojení připravený: jakmile
--   `call_id` existuje, řádek `calls` se v seznamu nezdvojí.
--
-- Stejná pravidla jako u SMS a WhatsApp:
--   * `configured` vyžaduje **produkční** službu `kind='voice'`; demo služba
--     se nepočítá, takže simulace nikdy není „provoz“.
--   * Deterministický simulátor, žádné reálné volání ani čekání.
--   * Simulované hovory **nevytvářejí** `usage_events` – rozpočet se nemění.

-- ---------------------------------------------------------------------------
-- A) Odchozí hovory
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS outbound_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,

  -- Skutečný hovor u poskytovatele. Fáze 2C ho nevytváří; sloupec je
  -- příprava pro Fázi 8 a pro jednoznačné sloučení v Activity Center.
  call_id uuid REFERENCES calls(id) ON DELETE SET NULL,

  -- Kam se volá a proč. Číslo ukládáme normalizované, formátuje UI.
  recipient_phone text NOT NULL,
  contact_name text,
  purpose text NOT NULL CHECK (length(purpose) BETWEEN 3 AND 500),
  -- Volající číslo klienta (z asistenta nebo z klientského účtu).
  business_phone text,

  scheduled_for timestamptz,

  -- Životní cyklus požadavku i hovoru. `queued`/`scheduled` jsou požadavek,
  -- `initiated`…`answered` probíhající hovor, zbytek koncové stavy.
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'scheduled', 'initiated', 'ringing', 'answered',
    'completed', 'no_answer', 'busy', 'failed', 'cancelled'
  )),
  outcome text CHECK (outcome IS NULL OR outcome IN ('answered', 'transferred', 'missed', 'voicemail')),
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code text,
  error_message text,
  result_note text,

  -- Poskytovatel je interní údaj; do portálu se nikdy neposílá.
  provider text NOT NULL,
  provider_call_id text,
  simulation_scenario text CHECK (simulation_scenario IS NULL OR simulation_scenario IN (
    'queued', 'scheduled', 'initiated', 'ringing', 'answered',
    'completed', 'no_answer', 'busy', 'failed'
  )),
  data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock')),

  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  answered_at timestamptz,
  ended_at timestamptz,
  cancelled_at timestamptz
);

-- Idempotence požadavku: stejný klíč nesmí založit druhý hovor.
CREATE UNIQUE INDEX IF NOT EXISTS outbound_calls_idempotency_idx
  ON outbound_calls (client_id, idempotency_key);

-- Kdyby jednou přišlo potvrzení od poskytovatele dvakrát, druhý zápis se
-- ignoruje. Predikát se musí zopakovat i v `ON CONFLICT`.
CREATE UNIQUE INDEX IF NOT EXISTS outbound_calls_provider_idx
  ON outbound_calls (provider, provider_call_id)
  WHERE provider_call_id IS NOT NULL;

-- Jeden skutečný hovor patří nejvýš jednomu požadavku (žádné dvojí napojení).
CREATE UNIQUE INDEX IF NOT EXISTS outbound_calls_call_idx
  ON outbound_calls (call_id)
  WHERE call_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS outbound_calls_client_idx
  ON outbound_calls (client_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS outbound_calls_pending_idx
  ON outbound_calls (status, scheduled_for)
  WHERE status IN ('queued', 'scheduled');

COMMENT ON TABLE outbound_calls IS
  'Odchozí hovor: požadavek klienta i jeho životní cyklus. Skutečný hovor u poskytovatele se připojí přes call_id.';
COMMENT ON COLUMN outbound_calls.call_id IS
  'Skutečný hovor v calls, pokud ho poskytovatel vytvořil. Ve Fázi 2C vždy NULL.';
COMMENT ON COLUMN outbound_calls.simulation_scenario IS
  'Jen pro deterministický simulátor. Produkční poskytovatel ho nečte.';

ALTER TABLE outbound_calls ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbound_calls_tenant_read ON outbound_calls
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY outbound_calls_tenant_insert ON outbound_calls
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());
CREATE POLICY outbound_calls_admin_update ON outbound_calls
  FOR UPDATE USING (app_is_admin()) WITH CHECK (app_is_admin());
CREATE POLICY outbound_calls_tenant_update ON outbound_calls
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());

GRANT SELECT, INSERT ON outbound_calls TO rboard_app;
-- Tenant smí posouvat jen průběh hovoru. Číslo, účel, klienta, idempotency
-- klíč ani napojení na skutečný hovor nemění.
GRANT UPDATE (
  status,
  outcome,
  duration_seconds,
  attempts,
  error_code,
  error_message,
  result_note,
  provider_call_id,
  started_at,
  answered_at,
  ended_at,
  cancelled_at,
  updated_at
) ON outbound_calls TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON outbound_calls TO rboard_auth;

-- ---------------------------------------------------------------------------
-- B) Historie stavů
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS outbound_call_events (
  id bigserial PRIMARY KEY,
  call_id uuid NOT NULL REFERENCES outbound_calls(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN (
    'queued', 'scheduled', 'initiated', 'ringing', 'answered',
    'completed', 'no_answer', 'busy', 'failed', 'cancelled'
  )),
  -- Naše věta, nikdy surová odpověď poskytovatele.
  note text,
  actor text NOT NULL DEFAULT 'system' CHECK (actor IN ('system', 'client', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbound_call_events_call_idx
  ON outbound_call_events (call_id, created_at, id);

ALTER TABLE outbound_call_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbound_call_events_tenant_read ON outbound_call_events
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY outbound_call_events_tenant_insert ON outbound_call_events
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

GRANT SELECT, INSERT ON outbound_call_events TO rboard_app;
-- `bigserial` potřebuje i právo na sekvenci, jinak INSERT skončí na
-- „permission denied for sequence“.
GRANT USAGE, SELECT ON SEQUENCE outbound_call_events_id_seq TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON outbound_call_events TO rboard_auth;

COMMENT ON TABLE outbound_call_events IS
  'Historie stavů odchozího hovoru. Texty jsou naše, ne od poskytovatele.';

-- ---------------------------------------------------------------------------
-- C) Activity Center: hovory + SMS + WhatsApp + odchozí hovory
-- ---------------------------------------------------------------------------
-- POZOR: pořadí a typy sloupců musí zůstat stejné jako v migraci 022.
--
-- Odchozí hovor přidává právě jeden řádek – požadavek i jeho průběh jsou
-- jeden záznam, takže se v seznamu nezdvojí. Kdyby jednou existoval skutečný
-- hovor (`call_id`), řádek `calls` se vynechá: zobrazuje ho požadavek.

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
WHERE NOT EXISTS (SELECT 1 FROM outbound_calls oc WHERE oc.call_id = c.id)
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
) last ON true
UNION ALL
SELECT
  'outbound'::text AS channel,
  oc.id,
  oc.client_id,
  oc.assistant_id,
  coalesce(oc.started_at, oc.scheduled_for, oc.created_at) AS occurred_at,
  coalesce(oc.business_phone, '') AS caller_number,
  oc.recipient_phone AS recipient_number,
  'outbound'::text AS direction,
  oc.duration_seconds,
  oc.status AS call_status,
  oc.outcome,
  oc.result_note AS outcome_detail,
  left(oc.purpose, 160) AS summary,
  false AS has_transcript,
  false AS has_recording
FROM outbound_calls oc;

COMMENT ON VIEW client_activity IS
  'Sjednocený pohled na interakce (hovory, SMS, WhatsApp vlákna, odchozí hovory). Nikdy neobsahuje obsah přepisu ani URL nahrávky.';

-- Bez `security_invoker` by pohled obcházel RLS (nález z migrace 017).
ALTER VIEW client_activity SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- D) Registr funkcí
-- ---------------------------------------------------------------------------
-- `outbound_calls` mělo `integration = 'vapi'`, což je pro odchozí hovory
-- špatné vodítko: stačil by aktivní asistent s (i ukázkovým) external_id.
-- Vlastní integrace `outbound` se ptá na produkční hlasovou službu, takže
-- simulátor nikdy neudělá funkci „operational“.
--
-- `premium_features.integration` je od migrace 013 uzavřený seznam povolených
-- integrací (`premium_features_integration_check`). Nový druh integrace proto
-- musí projít i tam – jinak UPDATE skončí na porušení constraintu. Seznam
-- zůstává uzavřený: `outbound` se přidává jako další známá hodnota a všechno
-- ostatní se dál odmítá. Constraint se zahazuje a zakládá znovu, protože
-- `ALTER TABLE … ADD CONSTRAINT` neumí `IF NOT EXISTS`.

ALTER TABLE premium_features
  DROP CONSTRAINT IF EXISTS premium_features_integration_check;

ALTER TABLE premium_features
  ADD CONSTRAINT premium_features_integration_check
  CHECK (integration IS NULL OR integration IN (
    'internal', 'vapi', 'sms', 'whatsapp', 'outbound', 'none'
  ));

COMMENT ON COLUMN premium_features.integration IS
  'Druh integrace, na kterou se funkce ptá: internal, vapi, sms, whatsapp, outbound, none.';

UPDATE premium_features
   SET implemented = true,
       integration = 'outbound',
       description = 'Odchozí hovory přes interní rozhraní poskytovatele. Produkční brána se doplní v integrační fázi.'
 WHERE key = 'outbound_calls';
