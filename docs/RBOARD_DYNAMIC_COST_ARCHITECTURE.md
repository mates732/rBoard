# RBOARD_DYNAMIC_COST_ARCHITECTURE

Jak cenový engine modeluje náklady poskytovatelů: komponenty, profily,
alokace sdílených nákladů, měny a přesnou aritmetiku. Čistou kalkulačku
obsahuje `server/pricing/calculate.ts`, přesnou decimální aritmetiku
`server/pricing/decimal.ts`, datovou vrstvu `server/pricing/service.ts`.

## Komponenty (`cost_components`)

Každá položka ceníku poskytovatele je jeden řádek s vlastní měnou
a jednotkou (`pricing_unit`: `minute`, `second`, `call`, `message`, …):

- `unit_cost` – variabilní cena za jednotku,
- `fixed_cost` + `fixed_interval` (`month|year|day|one_time|none`) –
  fixní náklad; měsíční normalizace je `year/12`, `day×30`, jednorázové
  náklady jdou zvlášť (`oneTimeCzkCents`) a do měsíčního totalu nepatří,
- `min_charge` – minimální účtovaná částka, když je variabilní náklad
  kladný a nižší,
- `min_monthly_commitment` – když měsíční součet komponenty (variabilní
  + fixní) nedosahuje závazku, dorovná se do něj
  (`commitmentTopUpCzkCents`). Závazek se neuplatní u komponenty,
  která se vůbec nepoužije,
- `condition_dimension` – podmíněná komponenta (např. SMS jen když je
  služba zapnutá) se počítá jen při splněné podmínce nebo kladném
  množství; nepoužívaná služba nic nepřidává,
- `effective_from`, `status` (`active|inactive|archived`), `version`.
  Každá úprava ukládá předchozí stav do `cost_component_versions`.

Kód komponenty je unikátní; duplicita vzniká jako `-copy` v režimu
`inactive`, archivace je přes `status=archived` (nikdy DELETE).

## Provider profily a profily asistentů

- `provider_profiles` + `provider_profile_components` = pojmenovaná
  sada komponent jednoho poskytovatele (např. „Vapi CZ“).
- `assistant_cost_profiles` = sestava pro konkrétního asistenta
  (`UNIQUE assistant_id`), řádky `assistant_cost_profile_lines` vážou
  komponenty a volitelný předpoklad množství pro kalkulačku. Uložení
  vytváří snapshot verze profilu.

Odhad per událost (`estimateAssistantVariableCost`) počítá jen
**variabilní** část aktivního profilu za dané množství; fixní měsíční
náklady zůstávají v kalkulačce, aby se jednou neúčtovaly u každého hovoru.

## Alokace sdíleného nákladu

Sdílený pool se na subjekt alokuje přesně jednou metodou
(`assistant_cost_profiles.allocation_method` /
kalkulačka `allocation`):

| Metoda | Výpočet |
| --- | --- |
| `none` | 0 |
| `manual` | celý pool |
| `percentage` | pool × percent / 100 |
| `equal_per_customer`, `equal_per_assistant`, `per_minute`, `per_event`, `revenue_weighted` | pool × vlastní množství / celkové množství |

## Měny a kurzy (`fx_rates`)

Každá komponenta má vlastní měnu. Převod do CZK jde jen přes explicitní
kurz z tabulky `fx_rates` (přímý `USD→CZK`, nebo převrácený `CZK→USD`),
platný k datu události (`DISTINCT ON` bere poslední účinný kurz páru).
Kurzy jsou pouze ručně zadávané, s `effective_from` a zdrojem;
unikátní je trojice (pár, datum). **Chybějící kurz je chyba ve výsledku**
(`missing_fx:KOD:MENA->CZK`) – nikdy tichá náhrada jinou hodnotou.

## Přesná aritmetika

Finanční výpočty nepoužívají `float`: hodnoty se drží jako BigInt
se škálou 1e8 (`server/pricing/decimal.ts`), dělení a převody na haléře
jsou half-up stejně jako `numeric` v PostgreSQL. Vstupy přijímají
číslo i řetězec (včetně desetinné čárky). Výstupem kalkulačky jsou
celé haléře CZK, v DB se peníze ukládají jako `numeric` s pevnou škálou
a v rozpočtové logice dál platí invariant, že se počítá v haléřích
(`server/money.ts`).


## Fáze 2 – produkční připravenost (2026-12-14)

Migrace 034 přidává opakované účtování předplatného
(`billing_subscriptions`, `subscription_charges` – viz
`RBOARD_RECURRING_BILLING.md`), řádnou hybridní allowance
(per-asistent stropy na dohodě) a rekonsiliační pohled
(`RBOARD_FINANCIAL_RECONCILIATION.md`). Pre-call autorizaci
a ukončení běžícího hovoru ověřuje sekce Fáze 2
v `RBOARD_COMMERCIAL_ENFORCEMENT.md`. Nasazení na Dell se řídí
`RBOARD_PRODUCTION_PREFLIGHT.md` a vyžaduje samostatnou autorizaci;
produkční DB má k 2026-12-14 aplikováno po migraci 030.
