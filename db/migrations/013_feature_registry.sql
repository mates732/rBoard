-- 013 – centrální registr funkcí a oprávnění klientů
--
-- 012 zavedla `premium_features` (číselník) a `client_features` (zapnutí pro
-- klienta) jen pro Activity Center. Ten samý tvar unese celý produkt, takže
-- ho rozšiřujeme místo zakládání druhého systému:
--
--   * `category`     – kam funkce patří v administraci (channels / premium /
--                      automation). Podle toho se sekce „Funkce a oprávnění“
--                      skládá; nová kategorie je jen nová hodnota.
--   * `implemented`  – existuje vůbec kód, který funkci umí? `false` znamená
--                      „připraveno v modelu, nedodělaná integrace“.
--                      Nikdy se z toho nedělá „funkční“ jen proto, že je
--                      zapnutá – proto je to samostatný sloupec a ne boolean
--                      `enabled`.
--   * `integration`  – čím se funkce prokazatelně konfiguruje. Z toho se
--                      počítá stav „configured“ (viz `server/features.ts`):
--                        internal – datový zdroj je v rBoardu (hovory),
--                        vapi     – potřebuje aktivního asistenta,
--                        sms / whatsapp – potřebuje aktivní produkční službu,
--                        none     – konfiguraci zatím nelze ověřit.
--
-- Stavy se záměrně NEsčítají do jednoho booleanu:
--   enabled     = administrátor povolil            (client_features)
--   configured  = integrace je skutečně nastavená  (odvozeno z dat)
--   operational = implemented && configured        (odvozeno v kódu)
--
-- Výchozí stav všech funkcí je OFF a `default_enabled` zůstává `false`.
-- Activity Center si drží svůj klíč `activity_center` a existující řádky
-- v `client_features` se nedotýkají – nastavení tím zůstává zachované.

-- ---------------------------------------------------------------------------
-- A) Registry metadata
-- ---------------------------------------------------------------------------

ALTER TABLE premium_features
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'premium',
  ADD COLUMN IF NOT EXISTS implemented boolean NOT NULL DEFAULT false,
  -- NULL = funkce není vázaná na konkrétní integraci (nebo zatím žádnou nemá).
  ADD COLUMN IF NOT EXISTS integration text;

DO $$
BEGIN
  ALTER TABLE premium_features
    ADD CONSTRAINT premium_features_category_check
    CHECK (category IN ('channels', 'premium', 'automation'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE premium_features
    ADD CONSTRAINT premium_features_integration_check
    CHECK (integration IS NULL OR integration IN ('internal', 'vapi', 'sms', 'whatsapp', 'none'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN premium_features.category IS
  'Kategorie v administraci: channels, premium, automation.';
COMMENT ON COLUMN premium_features.implemented IS
  'false = funkce existuje jen v modelu oprávnění; kód ji zatím neumí, proto nikdy není operational.';
COMMENT ON COLUMN premium_features.integration IS
  'Co musí být nastaveno, aby byla funkce configured. NULL u nehotových funkcí.';

-- ---------------------------------------------------------------------------
-- B) Activity Center na nový model – stejný klíč, stejná data
-- ---------------------------------------------------------------------------
-- Jen doplníme metadata. `default_enabled` i `client_features` zůstávají,
-- takže kdo měl Activity Center zapnutou, má ji zapnutou dál.

UPDATE premium_features
   SET category = 'premium',
       implemented = true,
       integration = 'internal'
 WHERE key = 'activity_center';

-- ---------------------------------------------------------------------------
-- C) Nové funkce
-- ---------------------------------------------------------------------------
-- `implemented` je tu záměrně `false` tam, kde kód opravdu neexistuje:
--   * SMS a WhatsApp – v repozitáři není žádná odesílací cesta,
--   * odchozí hovory – nikde se neiniciuje hovor,
--   * automatizace – žádné follow-upy, rezervace ani CRM.
-- Přepínač ani API z toho neudělají funkční integraci; jen to eviduje
-- oprávnění a stav. Až implementace vznikne, změní se tento jeden bit.

INSERT INTO premium_features
  (key, name, description, default_enabled, sort_order, category, implemented, integration)
VALUES
  ('sms',
   'SMS',
   'Odesílání SMS zpráv klientům. Vyžaduje aktivní SMS bránu u klienta.',
   false, 20, 'channels', false, 'sms'),
  ('whatsapp',
   'WhatsApp',
   'WhatsApp komunikace s klienty. Vyžaduje aktivní WhatsApp integraci.',
   false, 30, 'channels', false, 'whatsapp'),
  ('outbound_calls',
   'Odchozí hovory',
   'Asistent může sám volat zpět – připomínky, potvrzení, follow-upy.',
   false, 40, 'channels', false, 'vapi'),
  ('call_transcripts',
   'Přepisy hovorů',
   'Zobrazení přepisu konverzace u hovorů, kde ho poskytovatel dodal.',
   false, 60, 'premium', true, 'internal'),
  ('call_recordings',
   'Nahrávky hovorů',
   'Přehrání nahrávky hovoru, pokud ji poskytovatel uložil.',
   false, 70, 'premium', true, 'internal'),
  ('advanced_analytics',
   'Pokročilá analytika',
   'Souhrny vytížení, úspěšnosti a trendů nad rámec běžného přehledu.',
   false, 80, 'premium', false, NULL),
  ('sms_followups',
   'Automatické SMS follow-upy',
   'Automatické SMS po hovoru nebo po nedovolaném hovoru.',
   false, 90, 'automation', false, 'none'),
  ('appointment_booking',
   'Rezervace termínů',
   'Asistent zapisuje a potvrzuje termíny v kalendáři.',
   false, 100, 'automation', false, 'none'),
  ('crm_integration',
   'CRM integrace',
   'Předávání kontaktů a výsledků hovorů do klientského CRM.',
   false, 110, 'automation', false, 'none')
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  sort_order = EXCLUDED.sort_order,
  category = EXCLUDED.category,
  implemented = EXCLUDED.implemented,
  integration = EXCLUDED.integration;
-- Pozor: `default_enabled` se záměrně nepřepisuje, aby nová verze registru
-- nemohla omylem změnit stav existujících klientů.

-- ---------------------------------------------------------------------------
-- D) RLS nad registrem
-- ---------------------------------------------------------------------------
-- Číselník funkcí není tajný, ale klient ho nepotřebuje číst přímo – dostává
-- jen seznam dostupných klíčů v session. Zapisovat smí výhradně admin role,
-- která obchází RLS; `rboard_app` má jen SELECT (grant z 012).
ALTER TABLE premium_features ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS premium_features_read ON premium_features;
CREATE POLICY premium_features_read ON premium_features FOR SELECT
  USING (true);

DROP POLICY IF EXISTS premium_features_admin_write ON premium_features;
CREATE POLICY premium_features_admin_write ON premium_features FOR ALL
  USING (app_is_admin()) WITH CHECK (app_is_admin());
