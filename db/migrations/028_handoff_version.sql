-- 028 – optimistické zamykání CRM handoffů
--
-- Dva administrátoři mohou otevřít stejný handoff a přiřadit ho různým lidem.
-- Bez kontroly by druhý zápis tiše přepsal prvního a v historii by zůstalo
-- přiřazení, které nikdo neviděl. Sloupec `version` se zvyšuje při každé
-- změně; UPDATE pak může podmínit jen aktuální verzí.
--
-- Historie v `crm_handoff_events` zůstává append-only. Migrace je idempotentní
-- a nic nemaže.

ALTER TABLE crm_handoffs
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN crm_handoffs.version IS
  'Optimistické zamykání: UPDATE projde jen s aktuální verzí, jinak 409.';

-- Tenant smí měnit i verzi, jinak by nešlo zapsat přiřazení pod RLS.
GRANT UPDATE (version) ON crm_handoffs TO rboard_app;
