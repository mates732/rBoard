-- 002 – fronta background jobs pro worker
-- Záměrně v PostgreSQL: worker tak nepotřebuje další stavovou službu a fronta
-- přežije restart serveru. Redis je připravený pro cache a budoucí fronty.

CREATE TABLE IF NOT EXISTS jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed')),
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  locked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS jobs_pending_idx ON jobs (run_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS jobs_kind_idx ON jobs (kind, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON jobs TO rboard_auth;
GRANT USAGE, SELECT ON SEQUENCE jobs_id_seq TO rboard_auth;
