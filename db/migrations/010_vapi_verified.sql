-- 010 – potvrzený stav u Vapi jen po skutečném ověření
--
-- Problém, který tahle migrace řeší:
--   Pohled `assistant_remote_status` označoval asistenta za `confirmed`, když
--   se `desired_status` rovnal `applied_status`. Jenže `applied_status` se při
--   založení asistenta nastavil na odhad („active“), aniž by kdy proběhlo
--   volání Vapi. UI proto ukazovalo „potvrzeno“, i když nebylo co potvrzovat.
--
-- Nové pravidlo:
--   `confirmed` = rovnost stavů A skutečné ověření (`verified_at IS NOT NULL`).
--   `unknown`   = rovnost stavů, ale nikdy neověřeno – jen náš odhad.
--   Toto je záměrně konzervativní: raději „neověřeno“ než falešné potvrzení.

CREATE OR REPLACE VIEW assistant_remote_status AS
SELECT
  a.id AS assistant_id,
  a.client_id,
  a.external_id AS vapi_assistant_id,
  a.status,
  a.budget_paused,
  r.desired_status,
  r.applied_status,
  r.phone_number_id,
  r.last_error,
  r.attempts,
  r.last_attempt_at,
  r.verified_at,
  CASE
    -- Bez záznamu v outboxu se vzdálený stav nikdy neověřoval.
    WHEN r.assistant_id IS NULL THEN 'unknown'
    -- Rovnost stavů sama o sobě není důkaz – chybí ověření přes API.
    WHEN r.desired_status = r.applied_status AND r.verified_at IS NULL THEN 'unknown'
    WHEN r.desired_status = r.applied_status THEN 'confirmed'
    WHEN r.attempts = 0 THEN 'pending'
    ELSE 'failed'
  END AS sync_status
FROM assistants a
LEFT JOIN assistant_remote_state r ON r.assistant_id = a.id;

COMMENT ON VIEW assistant_remote_status IS
  'Stav asistenta a potvrzení u Vapi. confirmed jen při shodě stavů a verified_at; jinak unknown.';

GRANT SELECT ON assistant_remote_status TO rboard_app;
