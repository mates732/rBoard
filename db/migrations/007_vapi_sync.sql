-- 007 – skutečné pozastavení asistenta u Vapi (outbox + ověření)
--
-- Proč samostatná tabulka:
--   * Změna `assistants.status` je jen interní stav rBoardu. Nesmí se vydávat
--     za potvrzení, že asistent u Vapi skutečně přestal přijímat hovory.
--   * Volání Vapi nesmí běžet uvnitř transakce, která drží zámek na klientovi
--     (pomalé API by blokovalo rozpočtovou kontrolu ostatních událostí).
--   * Proto se požadavek zapíše do outboxu ve stejné transakci jako pozastavení
--     a samostatný proces (worker / ruční retry) ho doručí s opakováním.
--
-- `desired_status` = co má platit, `applied_status` = co je potvrzené u Vapi.
-- Dokud se nerovnají, UI to zobrazuje jako neověřené.

CREATE TABLE IF NOT EXISTS assistant_remote_state (
  assistant_id uuid PRIMARY KEY REFERENCES assistants(id) ON DELETE CASCADE,
  -- 'paused' = asistent nesmí přijímat hovory, 'active' = má je přijímat.
  desired_status text NOT NULL CHECK (desired_status IN ('paused', 'active')),
  -- Poslední stav potvrzený Vapi API (nebo výchozí odhad při založení řádku).
  applied_status text NOT NULL CHECK (applied_status IN ('paused', 'active')),
  -- ID telefonního čísla ve Vapi, které asistenta obsluhuje.
  -- Zjistí se přes GET /phone-number, nebo ho zadá administrátor.
  phone_number_id text,
  -- Předchozí assistantId na čísle – používá se pro obnovení po novém období.
  detached_assistant_id text,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  last_attempt_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS assistant_remote_state_pending_idx
  ON assistant_remote_state (next_attempt_at)
  WHERE desired_status <> applied_status;

COMMENT ON TABLE assistant_remote_state IS
  'Outbox pro skutečné pozastavení/obnovení asistenta u Vapi. applied_status = potvrzeno API.';

-- RLS: aplikace čte stav kvůli UI, zapisuje ho ale jen worker (rboard_auth).
ALTER TABLE assistant_remote_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS assistant_remote_state_read ON assistant_remote_state;
CREATE POLICY assistant_remote_state_read ON assistant_remote_state FOR SELECT
  USING (
    app_is_admin()
    OR EXISTS (
      SELECT 1 FROM assistants a
       WHERE a.id = assistant_remote_state.assistant_id
         AND a.client_id = app_client_id()
    )
  );
-- Zápis z rozpočtové transakce (admin kontext) – jen přiřazení desired_status.
DROP POLICY IF EXISTS assistant_remote_state_admin_write ON assistant_remote_state;
CREATE POLICY assistant_remote_state_admin_write ON assistant_remote_state FOR INSERT
  WITH CHECK (app_is_admin());
DROP POLICY IF EXISTS assistant_remote_state_admin_update ON assistant_remote_state;
CREATE POLICY assistant_remote_state_admin_update ON assistant_remote_state FOR UPDATE
  USING (app_is_admin()) WITH CHECK (app_is_admin());

GRANT SELECT, INSERT, UPDATE ON assistant_remote_state TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON assistant_remote_state TO rboard_auth;

-- Přehled pro UI: stav asistenta + potvrzení u Vapi na jednom místě.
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
    WHEN r.assistant_id IS NULL THEN 'unknown'
    WHEN r.desired_status = r.applied_status THEN 'confirmed'
    WHEN r.attempts = 0 THEN 'pending'
    ELSE 'failed'
  END AS sync_status
FROM assistants a
LEFT JOIN assistant_remote_state r ON r.assistant_id = a.id;

GRANT SELECT ON assistant_remote_status TO rboard_app;

-- Rozpočtová transakce běží pod rboard_app a musí umět naplánovat doručení.
GRANT SELECT, INSERT ON jobs TO rboard_app;
GRANT USAGE, SELECT ON SEQUENCE jobs_id_seq TO rboard_app;
