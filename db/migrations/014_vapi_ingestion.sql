-- 014 – Vapi ingestion: pipeline od poskytovatele do Activity Center
--
-- Co tahle migrace řeší:
--
-- A) `calls` už existuje a je jediným logickým záznamem hovoru (`external_id`
--    je UNIQUE, takže opakované doručení nemůže vytvořit duplicitu). Chybí
--    ale místo pro strukturovaný přepis a pro metadata nahrávky, která nejsou
--    veřejná. Obojí přidáváme jako nullable – částečná data jsou legitimní stav.
--
-- B) `webhook_deliveries` z migrace 003 je evidence doručených událostí.
--    Potřebuje ale rozlišit, co už bylo zpracováno, kolik byl pokusů a proč
--    to selhalo – jinak se nedá dohledat nezpracovaný event. Přidáváme sloupce,
--    existující data zůstávají.
--
-- C) Registr funkcí (013) obsahuje `activity_center`, `call_transcripts`,
--    `call_recordings`. Webhook pipeline je integrace, na které stojí
--    „operational“ pro přepisy a nahrávky. Aby se integrace netvářila jako
--    hotová, dokud neexistuje konfigurace, přidáváme do registru `vapi_inbound`
--    jako integraci pro přepisy/nahrávky – viz `server/features.ts`.

-- ---------------------------------------------------------------------------
-- A) Strukturovaný přepis a metadata nahrávky
-- ---------------------------------------------------------------------------

ALTER TABLE calls
  -- Strukturované zprávy z `artifact.messages`, v původním pořadí a s rolemi.
  -- Ukládáme je jako JSONB pole, protože pořadí a časování jsou součástí dat.
  ADD COLUMN IF NOT EXISTS transcript_messages jsonb,
  -- Kdy přepis dorazil – pozdní webhook ho může doplnit, tohle je důkaz kdy.
  ADD COLUMN IF NOT EXISTS transcript_received_at timestamptz,
  -- Kdy dorazila nahrávka (může být dřív než přepis a naopak).
  ADD COLUMN IF NOT EXISTS recording_received_at timestamptz,
  -- Stabilní odkaz na nahrávku u poskytovatele (bez tokenu, bez podpisu).
  -- Do portálu se neposílá; používá se jen server-side pro proxy.
  ADD COLUMN IF NOT EXISTS recording_ref text,
  -- Zdroj, ze kterého nahrávka je: vapi | custom | null.
  ADD COLUMN IF NOT EXISTS recording_source text,
  -- Čas konce hovoru od poskytovatele – délku z něj počítáme, když chybí
  -- `durationSeconds`. NULL = poskytovatel ho nedodal.
  ADD COLUMN IF NOT EXISTS ended_at timestamptz;

COMMENT ON COLUMN calls.transcript_messages IS
  'Původní zprávy z Vapi (role, text, časování) v pořadí, v jakém přišly.';
COMMENT ON COLUMN calls.recording_ref IS
  'Stabilní ID/URL nahrávky pro server-side proxy. Nikdy se neposílá klientovi.';

-- Rychlé dohledání hovorů, u kterých ještě něco chybí (monitoring pipeline).
CREATE INDEX IF NOT EXISTS calls_missing_artifact_idx
  ON calls (client_id, started_at DESC)
  WHERE data_origin = 'production' AND (transcript IS NULL OR recording_ref IS NULL);

-- ---------------------------------------------------------------------------
-- B) Evidence doručení: doplnění stavů a počítání pokusů
-- ---------------------------------------------------------------------------

ALTER TABLE webhook_deliveries
  -- Kolikrát jsme se o zpracování pokusili – pro dohledání „proč to nejde“.
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  -- Kdy naposledy dorazil stejný event (Vapi umí doručit vícekrát).
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now(),
  -- Kterého hovoru se event týká – bez tohoto se nedá filtrovat podle volání.
  ADD COLUMN IF NOT EXISTS call_external_id text;

COMMENT ON TABLE webhook_deliveries IS
  'Doručené webhooky poskytovatelů. UNIQUE (provider, external_id) zajišťuje idempotenci.';

-- ---------------------------------------------------------------------------
-- C) Monitoring: pohled na zdraví pipeline
-- ---------------------------------------------------------------------------
-- Jen pro administraci (RLS dědí z tabulek, ale je to VIEW bez vlastní politiky,
-- takže ho čte jen role, která má SELECT na podkladové tabulky – tedy admin).

CREATE OR REPLACE VIEW vapi_webhook_health AS
SELECT
  count(*) FILTER (WHERE status = 'received') AS pending,
  count(*) FILTER (WHERE status = 'failed') AS failed,
  count(*) FILTER (WHERE status = 'processed') AS processed,
  count(*) FILTER (WHERE status = 'ignored') AS ignored,
  max(received_at) AS last_received_at,
  max(processed_at) FILTER (WHERE status = 'processed') AS last_processed_at
FROM webhook_deliveries
WHERE provider = 'vapi';

GRANT SELECT ON vapi_webhook_health TO rboard_app;
