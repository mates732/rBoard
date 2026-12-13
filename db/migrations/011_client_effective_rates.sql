-- 011 – efektivní sazby pro klientský portál
--
-- Problém:
--   Klientský portál má ukázat „sazby, které platíte nad rozpočet“.
--   Sazba je buď uložená u klienta (`client_budget_rates`), nebo – když
--   řádek chybí – platí globální výchozí sazba (`budget_rates.is_default`).
--   Jenže migrace 009 udělala `budget_rates` jen pro administrátora, protože
--   je to obchodní nastavení poskytovatele. Klientská session proto na
--   globální sazby nevidí a portál by ukázal prázdný seznam.
--
-- Řešení:
--   Funkce `client_effective_rates()` vrací jen *prodejní* cenu, která
--   skutečně platí pro přihlášeného klienta – tedy to, co se mu účtuje.
--   Neobsahuje nákupní cenu, marži ani cizí klienty:
--     * klienta bere z `app_client_id()` (session), ne z parametru,
--     * join je jen na jeho vlastní řádky,
--     * vrací jen `is_default = true` (výchozí sazebník).
--   SECURITY DEFINER je nutný, protože `budget_rates` je pod RLS. Funkce
--   ale nikdy nevrací řádek, který by nepatřil volajícímu klientovi.
--
--   Bez `app_client_id()` vrací prázdno – admin si sazby čte vlastní cestou.

CREATE OR REPLACE FUNCTION client_effective_rates()
RETURNS TABLE (
  service text,
  unit text,
  rate_czk numeric,
  source text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    g.service,
    g.unit,
    coalesce(c.rate_czk, g.rate_czk) AS rate_czk,
    CASE WHEN c.client_id IS NULL THEN 'global' ELSE c.source END AS source
  FROM budget_rates g
  LEFT JOIN client_budget_rates c
    ON c.client_id = app_client_id()
   AND c.service = g.service
  WHERE g.is_default = true
    AND app_client_id() IS NOT NULL
  ORDER BY array_position(ARRAY['vapi','sms','whatsapp','email','other'], g.service)
$$;

COMMENT ON FUNCTION client_effective_rates() IS
  'Prodejní sazby platné pro přihlášeného klienta. Nikdy nevrací nákupní cenu ani cizí data.';

-- Volat smí jen aplikační role, ne veřejnost.
REVOKE ALL ON FUNCTION client_effective_rates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION client_effective_rates() TO rboard_app;
