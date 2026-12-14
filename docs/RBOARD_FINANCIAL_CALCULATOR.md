# RBOARD_FINANCIAL_CALCULATOR

Kalkulačka v cenovém enginu odpovídá na otázku „kolik nás asistent
(služba) stojí, kolik na něm vyděláme a jakou cenu potřebujeme“ –
bez zápisu čehokoli do produkčních dat.

## Rozhraní

- `POST /api/admin/pricing/calculator` – vstup: řádky komponent
  s množstvími, volitelný tarif (poplatek, řádky s použitím, asistenti),
  alokace a strategie. Datum pro kurzy je dnes.
- `POST /api/admin/pricing/calculator/profile` – totéž, ale řádky
  se načtou z aktivního nákladového profilu zvoleného asistenta;
  množství lze přepsat přes `quantityOverridesByUnit`.
- Scénáře: `pricing_scenarios` + CRUD
  (`GET/POST/PATCH/DELETE /api/admin/pricing/scenarios`).
  Scénář je pojmenovaný vstup kalkulačky. **Nikdy** se automaticky
  nepublikuje do tarifu ani dohody – admin ho použije jako podklad
  a tarif/dokumentaci upraví ručně.

UI: administrace → Cenový engine → Finanční kalkulačka.

## Výstup

- náklad profilu: variabilní, fixní/měsíc, alokace, celkem/měsíc,
  jednorázově, po řádcích (s FX a případnými chybami `missing_fx`),
- tržba tarifu: měsíční poplatek + nadlimitní částky + poplatky
  za asistenty nad zahrnuté − sleva,
- hrubý příspěvek a hrubá marže,
- strategie (požadované vstupy, funkce v `calculate.ts`):
  - `costPlusPriceCents` = náklad + markup % z nákladu,
  - `targetMarginPriceCents` = náklad / (1 − marže %); pro marži
    ≥ 100 % vrací `null` (ne nekonečno),
  - `chosenPriceCents` = ručně zadaná cena, když je,
  - výsledná marže a přirážka zvolené ceny,
  - bod zvratu: `fixní náklady / (cena − variabilní náklad)` ks;
    při nulové nebo záporné jednotkové marži je `null`.

## Markup ≠ marže

- markup 50 %: cena = náklad × 1,5 (přirážka z nákladu),
- marže 50 %: cena = náklad / (1 − 0,5) = náklad × 2
  (podíl zisku na ceně).

Obě čísla kalkulačka vrací vedle sebe, protože jejich záměna je
nejčastější zdroj špatné cenové úvahy (test: náklad 100 Kč →
markup cena 150 Kč, maržová cena 200 Kč).

## Příklad

Komponenta 0,08 USD/min, kurz 25 CZK/USD, 100 minut:
náklad 100 × 0,08 × 25 = 200 Kč. Tarif 1000 Kč + 60 minut v ceně,
použito 100, nad limit 6 Kč/min: tržba 1000 + 40 × 6 = 1240 Kč.
Strategie markup 50 % → 300 Kč; cílová marže 50 % → 400 Kč
(ověřeno v `tests/pricing-engine.test.ts`).
