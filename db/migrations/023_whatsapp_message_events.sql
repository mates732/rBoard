-- 023 – Historie stavů WhatsApp zpráv
--
-- Zpráva má jeden aktuální stav (`whatsapp_messages.status`), ale provoz
-- potřebuje vidět, co se s ní dělo: zařazeno, odesláno, doručeno, přečteno,
-- selhalo, opakování, příjem. Bez historie by po přechodu stavu zmizel důvod
-- selhání a nešlo by prokázat počet pokusů.
--
-- `client_id` je denormalizovaný kvůli RLS: politika se ptá na jeden sloupec
-- a nemusí JOINovat zprávu. Zapisuje ji jen servisní vrstva.

CREATE TABLE IF NOT EXISTS whatsapp_message_events (
  id bigserial PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'received')),
  -- Naše věta, nikdy surová odpověď poskytovatele.
  note text,
  actor text NOT NULL DEFAULT 'system' CHECK (actor IN ('system', 'client', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS whatsapp_message_events_message_idx
  ON whatsapp_message_events (message_id, created_at);

ALTER TABLE whatsapp_message_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_message_events_tenant_read ON whatsapp_message_events
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY whatsapp_message_events_tenant_insert ON whatsapp_message_events
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

GRANT SELECT, INSERT ON whatsapp_message_events TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_message_events TO rboard_auth;

COMMENT ON TABLE whatsapp_message_events IS
  'Historie stavů WhatsApp zprávy. Slouží k auditu doručení a opakování; texty jsou naše.';
