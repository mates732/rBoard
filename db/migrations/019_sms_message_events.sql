-- 019 – Historie SMS zpráv
--
-- Proč samostatná tabulka: zpráva má jeden aktuální stav (`sms_messages.status`),
-- ale provoz potřebuje vidět, co se s ní dělo – odesláno, doručeno, selhalo,
-- opakování, příjem. Bez historie by po přechodu stavu zmizel důvod selhání
-- a nešlo by prokázat, kolik pokusů proběhlo.
--
-- `client_id` je záměrně i tady (denormalizace): RLS politika se pak ptá na
-- jeden sloupec a nemusí JOINovat `sms_messages`, což je rychlejší a méně
-- náchylné k chybě. Konzistenci drží aplikace; historii zapisuje jen servisní
-- vrstva (`server/sms.ts`).

CREATE TABLE IF NOT EXISTS sms_message_events (
  id bigserial PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  -- Stav po události; stejné hodnoty jako sms_messages.status.
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'received')),
  -- Naše věta, nikdy surová odpověď poskytovatele.
  note text,
  -- Kdo událost vyvolal: system (přechod stavu), client, admin.
  actor text NOT NULL DEFAULT 'system' CHECK (actor IN ('system', 'client', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sms_message_events_message_idx
  ON sms_message_events (message_id, created_at);

ALTER TABLE sms_message_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY sms_message_events_tenant_read ON sms_message_events
  FOR SELECT USING (app_is_admin() OR client_id = app_client_id());
CREATE POLICY sms_message_events_admin_insert ON sms_message_events
  FOR INSERT WITH CHECK (app_is_admin() OR client_id = app_client_id());

GRANT SELECT, INSERT ON sms_message_events TO rboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sms_message_events TO rboard_auth;

COMMENT ON TABLE sms_message_events IS
  'Historie stavů SMS zprávy. Slouží k auditu doručení a opakování; texty jsou naše, ne surové odpovědi poskytovatele.';
