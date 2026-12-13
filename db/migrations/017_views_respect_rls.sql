-- 017 – pohledy nesmí obcházet RLS
--
-- Nález z auditu (Fáze 1): všechny čtyři pohledy byly vytvořené bez
-- `security_invoker`. PostgreSQL 15 je ve výchozím stavu spouští právy
-- *vlastníka* (`rboard_auth`, který RLS nepodléhá), takže klientská role
-- `rboard_app` přes ně viděla data všech klientů:
--
--     SET app.client_id = '<klient B>';
--     SELECT count(*) FROM client_activity;   -- 3763 řádků, 6 klientů
--
-- Aplikace dnes nespoléhá jen na pohled – každý dotaz v portálu má navíc
-- `WHERE client_id = <ze session>` – takže přes API nic neunikalo. Databázová
-- izolace ale byla porušená a stačilo jedno zapomenuté `WHERE`, aby začala
-- unikat data. To opravujeme tady, na jediném místě.
--
-- `security_invoker = true` znamená, že se pohled dotazuje právy *volajícího*,
-- takže se na podkladové tabulky uplatní jejich RLS politiky. Administrátorské
-- cesty čtou přes `rboard_auth` (vlastník), ty se chovají stejně jako dřív –
-- proto se admin přehledy nemění.

-- ---------------------------------------------------------------------------
-- A) Pohledy, které čte i klientská role
-- ---------------------------------------------------------------------------

ALTER VIEW client_activity SET (security_invoker = true);
ALTER VIEW client_budget_status SET (security_invoker = true);
ALTER VIEW assistant_remote_status SET (security_invoker = true);

COMMENT ON VIEW client_activity IS
  'Sjednocený pohled na interakce. security_invoker=true – RLS podkladových tabulek platí i pro klienta.';

-- ---------------------------------------------------------------------------
-- B) Provozní pohled jen pro administraci
-- ---------------------------------------------------------------------------
-- `vapi_webhook_health` agreguje doručené webhooky bez vazby na klienta;
-- klientská role ho nemá k čemu potřebovat. Invoker režim by jí vrátil nuly,
-- ale správnější je grant vůbec nemít.

ALTER VIEW vapi_webhook_health SET (security_invoker = true);
REVOKE ALL ON vapi_webhook_health FROM rboard_app;

-- ---------------------------------------------------------------------------
-- C) SECURITY DEFINER funkce: spustit smí jen aplikační role
-- ---------------------------------------------------------------------------
-- `client_effective_rates()` je SECURITY DEFINER, takže obchází RLS. Uvnitř
-- se omezuje na `app_client_id()`, ale výchozí `EXECUTE` pro PUBLIC je zbytečně
-- široký. Bere jen svoje data, přesto grant zúžíme na role, které ji volají.

REVOKE ALL ON FUNCTION client_effective_rates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION client_effective_rates() TO rboard_app, rboard_auth;
