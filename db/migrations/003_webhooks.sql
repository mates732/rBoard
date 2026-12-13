-- 003 – webhook intake a idempotence na úrovni poskytovatele
-- Připraveno pro Fázi 4. Tabulka eviduje doručené webhooky, aby se stejná
-- událost nezpracovala dvakrát a šlo dohledat, co poskytovatel poslal.

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  external_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, external_id)
);

CREATE INDEX IF NOT EXISTS webhook_deliveries_received_idx ON webhook_deliveries (received_at DESC);

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY webhook_deliveries_admin ON webhook_deliveries
  USING (app_is_admin())
  WITH CHECK (app_is_admin());

GRANT SELECT, INSERT, UPDATE ON webhook_deliveries TO rboard_app;
GRANT SELECT, INSERT, UPDATE ON webhook_deliveries TO rboard_auth;
