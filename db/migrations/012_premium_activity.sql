-- 012 – prémiové funkce klienta a detail interakce
--
-- Dvě věci, které spolu souvisí jen volně:
--
-- A) Premium Features
--    Další prémiové funkce mají přibývat bez nové migrace pro každou z nich.
--    Proto jeden číselník funkcí (`premium_features`) a jedno přiřazení
--    ke klientovi (`client_features`). Vypnutí funkce je jen UPDATE příznaku –
--    historie zůstává nedotčená, protože se nikdy nemaže.
--
--    Výchozí stav: každá funkce má `default_enabled = false`, takže stávající
--    klienti (i noví) mají všechno vypnuté, dokud to administrátor nezapne.
--
-- B) Detail hovoru
--    Tabulka `calls` vznikla pro přehled objemu, ne pro historii interakcí.
--    Chybí jí číslo příjemce, stav hovoru, přepis, nahrávka a výsledek jako
--    volný text. Sloupce přidáváme jako nullable – integrace je nemusí
--    poskytovat a nic se nedopočítává ani nevymýšlí.
--
--    `transcript` a `recording_url` jsou *data od poskytovatele*. Když je
--    Vapi nedodá, zůstanou NULL a portál je prostě nezobrazí.

-- ---------------------------------------------------------------------------
-- A) Číselník prémiových funkcí
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS premium_features (
  -- Stabilní klíč, na který se odkazuje kód i API (`activity_center`).
  key text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  -- Výchozí stav pro klienty, kteří nemají vlastní řádek v `client_features`.
  default_enabled boolean NOT NULL DEFAULT false,
  -- Pořadí v administraci; ať je seznam stabilní.
  sort_order integer NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO premium_features (key, name, description, default_enabled, sort_order)
VALUES (
  'activity_center',
  'Activity Center',
  'Historie interakcí asistentů napříč kanály – hovory, přepisy a výsledky. Klient ji uvidí jako stránku „Aktivita“.',
  false,
  10
)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- A) Přiřazení funkce klientovi
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS client_features (
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  feature_key text NOT NULL REFERENCES premium_features(key) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  -- Kdo a kdy naposledy přepnul – dohledatelnost pro podporu.
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, feature_key)
);

COMMENT ON TABLE client_features IS
  'Zapnutí prémiové funkce pro konkrétního klienta. Vypnutí nemaže data, jen přístup.';

CREATE INDEX IF NOT EXISTS client_features_client_idx ON client_features (client_id);

-- RLS: klient vidí jen své řádky, zapisuje výhradně administrátor.
ALTER TABLE client_features ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_features_read ON client_features;
CREATE POLICY client_features_read ON client_features FOR SELECT
  USING (app_is_admin() OR client_id = app_client_id());

DROP POLICY IF EXISTS client_features_admin_write ON client_features;
CREATE POLICY client_features_admin_write ON client_features FOR INSERT
  WITH CHECK (app_is_admin());

DROP POLICY IF EXISTS client_features_admin_update ON client_features;
CREATE POLICY client_features_admin_update ON client_features FOR UPDATE
  USING (app_is_admin()) WITH CHECK (app_is_admin());

DROP POLICY IF EXISTS client_features_admin_delete ON client_features;
CREATE POLICY client_features_admin_delete ON client_features FOR DELETE
  USING (app_is_admin());

GRANT SELECT ON premium_features TO rboard_app;
GRANT SELECT ON premium_features TO rboard_auth;
GRANT SELECT, INSERT, UPDATE ON client_features TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON client_features TO rboard_auth;

-- ---------------------------------------------------------------------------
-- B) Detail hovoru
-- ---------------------------------------------------------------------------

ALTER TABLE calls
  -- Číslo, na které se volalo (u příchozího číslo asistenta, u odchozího cíl).
  ADD COLUMN IF NOT EXISTS recipient_number text,
  -- Stav hovoru u poskytovatele („ended“, „in-progress“, …) – volný text,
  -- protože Vapi číselník rozšiřuje a my ho nesmíme vynucovat CHECKem.
  ADD COLUMN IF NOT EXISTS call_status text,
  -- Přepis konverzace, pokud ho integrace poskytla. NULL = není k dispozici.
  ADD COLUMN IF NOT EXISTS transcript text,
  -- URL nahrávky od poskytovatele. Nikdy se negeneruje, jen ukládá.
  ADD COLUMN IF NOT EXISTS recording_url text,
  -- Volný popis výsledku (co asistent vyřídil). `outcome` zůstává číselník.
  ADD COLUMN IF NOT EXISTS outcome_detail text,
  -- Kdy naposledy dorazila aktualizace z webhooku – pro dohledatelnost.
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

COMMENT ON COLUMN calls.recipient_number IS
  'Číslo příjemce hovoru od poskytovatele; NULL = integrace ho neposkytla.';
COMMENT ON COLUMN calls.transcript IS
  'Přepis konverzace od poskytovatele. NULL = není k dispozici, nedopočítává se.';
COMMENT ON COLUMN calls.recording_url IS
  'URL nahrávky od poskytovatele. NULL = není k dispozici, negeneruje se.';

-- Filtr a stránkování v portálu jde vždy přes klienta + čas sestupně.
CREATE INDEX IF NOT EXISTS calls_client_started_id_idx
  ON calls (client_id, started_at DESC, id DESC);

-- Rychlé hledání podle telefonního čísla v rámci klienta.
CREATE INDEX IF NOT EXISTS calls_client_caller_idx
  ON calls (client_id, caller_number);

-- ---------------------------------------------------------------------------
-- B) Kanály interakcí – připraveno pro SMS a WhatsApp
-- ---------------------------------------------------------------------------
-- Portál má dnes skutečná data jen pro hovory (`calls`). Pro ostatní kanály
-- žádná data neexistují, proto se žádná nevytvářejí. Aby ale nebylo nutné
-- měnit API při každém novém kanálu, čte portál sjednocený pohled.
--
-- Pohled vrací jen kanály, pro které data opravdu jsou. Nová tabulka kanálu
-- se doplní jako další `UNION ALL` – bez změny DTO a bez změny UI.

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
  (c.transcript IS NOT NULL) AS has_transcript,
  (c.recording_url IS NOT NULL) AS has_recording
FROM calls c;

COMMENT ON VIEW client_activity IS
  'Sjednocený pohled na interakce všech kanálů. Dnes jen hovory; SMS/WhatsApp se přidají jako další UNION ALL.';

GRANT SELECT ON client_activity TO rboard_app;
