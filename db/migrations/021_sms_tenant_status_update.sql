-- 021 – Přechody stavu SMS z tenanta
--
-- Migrace 018 povolila UPDATE jen administrátorovi. Odeslání z portálu ale
-- zapisuje výsledek poskytovatele do vlastního řádku, takže se stav nezměnil
-- (UPDATE tiše nezasáhl žádný řádek) a zpráva zůstala v `queued`.
--
-- Oprava není plošný UPDATE: tenant smí měnit jen sloupce stavu a časů, nikdy
-- text zprávy, čísla ani idempotency_key. Drží to column-level grant
-- i RLS politika, která dovolí jen vlastní řádek.

REVOKE UPDATE ON sms_messages FROM rboard_app;

GRANT UPDATE (
  status,
  sent_at,
  delivered_at,
  failed_at,
  updated_at,
  error_code,
  error_message,
  attempts,
  provider_message_id
) ON sms_messages TO rboard_app;

CREATE POLICY sms_messages_tenant_update ON sms_messages
  FOR UPDATE
  USING (client_id = app_client_id())
  WITH CHECK (client_id = app_client_id());
