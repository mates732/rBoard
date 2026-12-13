-- 015 – nahrávka v přehledu interakcí
--
-- 014 přidala `calls.recording_ref` (stabilní reference pro server-side
-- proxy). Pohled `client_activity` z 012 ale počítá `has_recording` jen
-- z `recording_url`, takže by se nové hovory tvářily jako „bez nahrávky“.
--
-- Pozor: pohled NEOBSAHUJE samotnou URL ani referenci. Ven jde jen příznak,
-- jestli nahrávka existuje. Adresa se vydává až přes proxy endpoint, kde se
-- u každého požadavku znovu kontroluje oprávnění.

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
FROM calls c;

COMMENT ON VIEW client_activity IS
  'Sjednocený pohled na interakce všech kanálů. Příznaky přepisu/nahrávky, nikdy obsah ani URL.';
