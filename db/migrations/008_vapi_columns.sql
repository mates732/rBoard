-- 008 – doplnění sloupců a oprávnění pro skutečné pozastavení u Vapi
--
-- 007 zavedla outbox a granty na jobs, ale byla aplikována dřív, než se
-- doplnily. Rozpočtová transakce běží pod rboard_app a bez INSERT na jobs by
-- selhala celá (a s ní i zápis spotřeby) – proto je grant součástí migrace.

-- ID telefonního čísla ve Vapi, které asistenta obsluhuje. Vyplní ho
-- administrátor v UI, nebo se zjistí přes GET /phone-number.
ALTER TABLE assistants
  ADD COLUMN IF NOT EXISTS phone_number_id text;

COMMENT ON COLUMN assistants.phone_number_id IS
  'ID čísla ve Vapi, které je přiřazené asistentovi. Používá se pro pozastavení/obnovení.';

-- Fronta úloh musí být zapisovatelná i z RLS kontextu (naplánování doručení).
GRANT SELECT, INSERT ON jobs TO rboard_app;
GRANT USAGE, SELECT ON SEQUENCE jobs_id_seq TO rboard_app;

-- Aplikace potřebuje číst potvrzený vzdálený stav kvůli UI.
GRANT SELECT ON assistant_remote_status TO rboard_app;
