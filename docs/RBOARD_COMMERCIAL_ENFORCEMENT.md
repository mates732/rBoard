# RBoard – komerční vynucování (Commercial Enforcement)

Stav k 2026-12-14: větev `feature/commercial-enforcement` (navazuje na
`feature/pricing-engine`). **Není nasazeno na Dell ani na Vercel produkci.**
Migrace 032 a 033 běží jen v izolované testovací databázi. Produkční
nasazení vyžaduje samostatnou autorizaci (stejně jako migrace 031).

## Co to je

Komerční vrstva nad cenovým enginem (migrace 031): tarify a dohody
získávají tvrdé limity, prepaid kredit, finanční ledger a stavy
vynucení, které se uplatní při každé účtované události (dnes ingest
hovoru z Vapi). Vše je aditivní – bez aktivní dohody se dál účtuje
legacy rozpočtová sazba a chování se nemění.

## Schéma (migrace 032 + 033)

- `tariffs`: `overage_enabled` (výchozí true), `hard_limit_enabled`,
  `spending_limit_czk` – výdajový strop tarifu.
- `tariff_lines`: `overage_enabled` (NULL = dědí tarif),
  `hard_limit_quantity` – tvrdý strop množství dimenze.
- `customer_agreements`: `allowance_mode` (`shared` | `per_assistant` |
  `hybrid`), `min_balance_czk`, `suspension_threshold_czk`,
  `auto_recharge_amount_czk`, `auto_recharge_threshold_czk`,
  `low_balance_threshold_czk`, `notify_customer_on_limit`,
  `warning_thresholds` (výchozí `[80,90,100]`).
- `assistant_usage_limits`: měsíční množství + výdajový strop
  konkrétního asistenta a dimenze.
- `financial_ledger`: append-only důkazní kniha. Aplikační role
  `rboard_app` má jen `SELECT, INSERT` – historii nelze přepsat ani
  smazat; korekce patří do nového řádku (`correction`/`waiver`).
  Každý řádek nese unikátní `idempotency_key`.
- `usage_limit_states`: odvozený stav limitu per klient/asistent/
  období. Klientská úroveň má sentinel asistenta
  `00000000-0000-0000-0000-000000000000`.
- Seed: komponenta `vapi-voice-default` (0,10 USD/min) – interní
  plánovací předpoklad pro hlas bez vlastního profilu, ne prodejní cena.
- Migrace 033: CHECK omezení `financial_adjustments.kind` rozšířeno
  o `refund` (032 ho používá v ledgeru, 031 ho neměla).

Kanonický zůstatek prepaidu zůstává `clients.credit_balance_czk`;
ledger je samostatný důkazní záznam, ne zdroj pravdy pro zůstatek.

## Pravidla uplatnění (ingest hovoru)

Celá sekce (rozhodnutí o ceně, zápis usage, provider náklad, ledger,
stržení kreditu, vyhodnocení stavu, pauza) běží pod transakčním
advisory zámkem `commercial:<clientId>` (`withCommercialLock`), takže
souběžné hovory téhož klienta nemohou dvakrát slíbit totéž included
množství. Období se počítá v `Europe/Prague`.

1. **Included před overage.** Nejprve se spotřebovává included
   množství tarifu (podle `allowance_mode`), teprve přesah je overage.
2. **Chybějící cena = blokace, nikdy odhad.** Nad included množstvím
   bez ceny (0/null), bez hlasového řádku tarifu nebo bez FX kurzu
   k datu události se částka neúčtuje, událost se označí
   `missingPrice` (`missing_overage_price` / `missing_voice_line` /
   `missing_fx`) a klient přejde do `LIMIT_REACHED`.
3. **Overage vypnuté** (`overage_enabled=false` na řádku nebo tarifu):
   nad included množstvím se neúčtuje (`blockReason=overage_disabled`)
   a po vyčerpání included množství se klient pozastaví.
4. **Tvrdý limit.** Množství nad `hard_limit_quantity` (nebo nad
   limitem asistenta) se neúčtuje vůbec – ani jako overage. Přebytek
   je ve snapshotu jako `excessBlockedQuantity`. Tvrdé limity se
   záměrně nepřekračují; dokončený hovor ale nelze zpětně zastavit
   (viz Omezení).
5. **Výdajový strop** (`spending_limit_czk` dohody, jinak tarifu):
   částka overage se ořízne na zbývající strop (`cappedBySpending`).
6. **Prepaid.** Účtuje se jen do výše `zůstatek − max(min_balance,
   suspension_threshold)` (`cappedByBalance`). Po stržení:
   - je-li zůstatek ≤ `auto_recharge_threshold` (jinak práh
     pozastavení) a je nastaven `auto_recharge_amount`, kredit se
     automaticky doplní (ledger `prepaid_recharge_auto`, jednou
     na událost);
   - je-li zůstatek ≤ `suspension_threshold`, klient se pozastaví;
   - při přechodu pod `low_balance_threshold` vznikne notifikace.
7. **Stavy.** `ACTIVE` → `WARNING` (≥80 % kteréhokoli limitu) →
   `LIMIT_REACHED` je vnitřní přechodný krok přes
   `SUSPENSION_PENDING` → `SUSPENDED`; ruční pozastavení adminem je
   `MANUAL_OVERRIDE`. Při `LIMIT_REACHED` se pozastaví asistenti
   u poskytovatele (stejné `budget_paused` + remote sync jako rozpočet;
   při limitu jen jednoho asistenta jen on, jinak všichni klienta).
   Prahy 80/90/100 generují notifikace adminovi a – je-li
   `notify_customer_on_limit` – i klientovi, pokaždé jen při přechodu.
8. **Reaktivace.** `POST /assistants/:id/reactivate` přehodnotí limity
   a při stále platném limitu vrátí **409** – asistenta nelze
   „prokliknout“ přes aktivní limit. Po dobití kreditu nebo v novém
   období reaktivace projde a vzdálené obnovení zajistí sync.

Provider náklady (odhad i skutečné z Vapi) se dál evidují zvlášť do
`provider_cost_records` a do ledgeru jako `provider_cost_estimated` /
`provider_cost_actual`. Tržba zákazníka se z nich nikdy
nepočítá ani nepřepočítává.

### Allowance režimy

- `shared` – included množství platí pro klienta jako celek.
- `per_assistant` – included množství má každý asistent zvlášť.
- `hybrid` – sdílený klientský pool **plus** individuální stropy
  asistentů z `hybrid_assistant_caps` (fáze 2, migrace 034).
  Efektivně platí obojí: included se čerpá ze sdílené položky a
  množství nad strop asistenta se neúčtuje. Dohoda bez stropů se
  chová jako `shared`.

## Ledger

Typy: `payment`, `credit_addition`, `credit_deduction`,
`included_usage`, `overage_charge`, `subscription_charge`, `refund`,
`adjustment_credit`, `adjustment_debit`, `waiver`, `correction`,
`prepaid_recharge_auto`, `provider_cost_estimated`,
`provider_cost_actual`. Idempotence je dána klíči
`usage:<eventId>:charge`, `usage:<eventId>:credit-deduction`,
`usage:<eventId>:auto-recharge`, `usage:<eventId>:provider-*` a
klíči předanými API (kredit, subscription-charge). Úpravy
(`financial_adjustments`) mají na prepaid klienta peněžní efekt:
`credit`/`refund` připíše kredit, `debit` strhne (max do výše
zůstatku, zbytek je `shortfall` ve výsledku služby), `waiver` je jen
záznam, `correction` podepsaný záznam. Starý endpoint
`POST /api/admin/clients/:id/credit` nově píše do ledgeru
(`credit_addition`, `via: admin.clients.credit`) vedle `payments`.

## API

Admin (`/api/admin/pricing`, jen admin):

- `GET /assistant-limits`, `PUT /assistant-limits/:assistantId`,
  `DELETE /assistant-limits/:id`
- `GET /ledger?client_id&type&limit`, `GET /enforcement-states`
- `GET /clients/:clientId/financial-overview` – tarif, zůstatek,
  spotřeba po dimenzích, asistenti, odhadované/skutečné náklady,
  stavy, limity, poslední ledger
- `POST /clients/:clientId/credit` `{amountCzk, idempotencyKey?}`
  – duplicitní klíč vrací 200 + `duplicate:true`, bez dvojitého zápisu
- `POST /clients/:clientId/subscription-charge`
  `{amountCzk?, idempotencyKey?}` – bez částky použije měsíční poplatek
  dohody/tarifu; u prepaidu zároveň strhne kredit
- `POST /assistants/:assistantId/suspend`,
  `POST /assistants/:assistantId/reactivate` (409 při aktivním limitu)

Tarify a dohody přijímají nová pole (`overageEnabled`,
`hardLimitEnabled`, `spendingLimitCzk`, per-line `hardLimitQuantity`,
`allowanceMode`, prahy, auto-recharge, `warningThresholds`).

Portál (`/api/portal/commercial`, jen klient ze session):

- `GET /` – komerční DTO rozšířené o `creditBalanceCzk`, `thresholds`
  a `enforcement`; řádky nesou `hardLimitQuantity`/`overageEnabled`.
  Nikdy žádné náklady, marže ani konfigurace poskytovatele.
- `GET /ledger?limit=` – vlastní ledger **bez** typů
  `provider_cost_estimated`/`provider_cost_actual`.

## UI

- Admin detail klienta (`/admin/klienti/:id`, záložka Finance):
  `ClientFinancialPanel` – tarif a model, kredit, spotřeba po
  dimenzích, asistenti a jejich limity, ledger, dobití kreditu,
  subscription-charge, ruční pozastavení/reativace. Formuláře
  založení/editace klienta mají komerční sekci (model, allowance,
  tvrdý limit minut, výdajový strop, prahy, overage).
- Portál rozpočet (`/portal/rozpocet`): zůstatek kreditu, prahy,
  stav vynucení a historie vlastního ledgeru.

## Omezení (záměrná, zdokumentovaná)

- **Post-call je základ; pre-call jen v některých konfiguracích.**
  Rozhodnutí padá při end-of-call-report a dokončený hovor nelze
  zpětně zastavit. Fáze 2 ověřila v oficiální Vapi dokumentaci dvě
  reálné schopnosti (`assistant-request` autorizace a ukončení
  běžícího hovoru přes live call control) – viz sekci Fáze 2 níže.
  Bez dynamického přiřazení asistenta na čísle (Server URL) se
  pre-call autorizace nikdy nespustí; nesmí se tvrdit opak.
- Pauza/obnovení u poskytovatele je asynchronní (assistant-sync);
  lokální stav `budget_paused` je okamžitý, vzdálené potvrzení řeší
  worker a fronta úloh.
- Ruční `subscription-charge` zůstává jako manuální override;
  automatika je scheduler z fáze 2 (`RBOARD_RECURRING_BILLING.md`),
  který ale bez platební brány účty jen předepisuje (`due`).
- Zámek `withCommercialLock` používá **vlastní pool spojení**
  (`lockPool` v `server/db.ts`). Sdílení auth poolu (max 5) při
  souběhu zámek zasekl – čekající spojení vyčerpala pool, ze kterého
  držitel potřeboval další dotaz. Kryje to test souběžných hovorů.

## Testy a ověření

- `tests/commercial-enforcement.test.ts` – 26 testů: subscription
  pod/nad limitem, overage vypnuté, chybějící cena i FX, tvrdý limit,
  výdajový strop, prepaid strop + reaktivace 409→200, auto-recharge,
  subscription-charge (obě varianty), shared/per_assistant/hybrid,
  limit asistenta, souběžné hovory (240 Kč overage bez ohledu na
  pořadí), duplicitní webhook u prepaidu, refund/debit/waiver,
  legacy credit → ledger, výchozí odhad 0,10 USD/min, prahy 80 %
  a notifikace, 403 na admin endpointy pro klienta, skrytí interních
  typů v portálovém ledgeru, RLS ledgeru (vlastní řádky ano, cizí ne,
  UPDATE na právech selže).
- Izolovaná PG15 (`rboard-pg15-check`, port 5433): migrace 032+033
  aplikovány; cílové soubory 101/101; **celá sada 479/479**;
  `bunx tsc -b`, `tsc -p tsconfig.test.json` i `bun run build` čisté.
- Detaily běhu testů: viz `docs/RBOARD_FINANCIAL_TEST_RESULTS.md`
  (cenový engine) – test DB/noční běh je stejný.

## Nasazení a rollback

1. Samostatná autorizace pro produkci (Dell). Předtím záloha DB.
2. Aplikovat migrace 031 → 032 → 033 (`server/migrate.ts`), redeploy
   api + worker (`docker compose up -d --force-recreate api worker`).
3. Ověřit `/healthz`, `/readyz`, webhook smoke na testovacím klientovi
   a že produkční asistenti zůstali nedotčeni.
4. Rollback: migrace jsou aditivní (nové sloupce/tabulky, rozšířený
   CHECK), down-migrace neexistuje a není potřeba – stačí redeploy
   předchozího image téže generace (031+). Ledger a jeho řádky
   zůstávají; starší kód je ignoruje.

Produkční data se touto etapou nijak neměnila: žádné reálné tarify,
zůstatky, pozastavení ani notifikace.


## Fáze 2 (produkční připravenost, migrace 034)

Navazuje větví `feature/commercial-production-readiness`. Produkce
beze změny; detaily v `RBOARD_RECURRING_BILLING.md`,
`RBOARD_FINANCIAL_RECONCILIATION.md` a `RBOARD_PRODUCTION_PREFLIGHT.md`.

- **Automatické opakované účtování**: `billing_subscriptions` +
  `subscription_charges` (UNIQUE na období + idempotency klíč),
  scheduler ve stávajícím workeru (drain každou minutu + úloha
  `billing.generate_monthly`), catch-up zmeškaných období, retry
  s backoffem, expirace dohody, proration. Předpis bez brány je
  `due`, nikdy `paid`; prepaid inkasuje stržením kreditu. Ruční
  `subscription-charge` z fáze 1 zůstává.
- **Hybridní allowance řádně**: sdílený pool klienta +
  per-asistent stropy v `customer_agreements.hybrid_assistant_caps`
  (PATCH `/agreements/:id/hybrid-caps`); přesah stropu se neúčtuje,
  pozastaví se jen dotčený asistent. Dohody bez stropů a režimy
  `shared`/`per_assistant` se nemění.
- **Vapi call-time (ověřeno v docs.vapi.ai)**:
  - `assistant-request`: při dynamickém přiřazení asistenta odpovídá
    Server URL do 7,5 s `{assistantId}` (hovor pokračuje) nebo
    `{error}` (hláška se přehraje, hovor končí). Implementováno ve
    webhook route (`server/pricing/call-authorization.ts`): čtení
    limitů/kreditu, žádné peněžní zápisy, audit rozhodnutí,
    fail-closed při chybě. Aktivace = provozní nastavení čísla.
  - Ukončení běžícího hovoru: `GET /call/:id` ověří stav a asistenta,
    pak `POST controlUrl {"type":"end-call"}` (live call control).
    Admin endpoint `POST /calls/:externalId/stop` se safeguaredy
    (404 neznámý / 409 neaktivní či cizí asistent / 503 bez klíče)
    a auditem. Není to automatický mid-call cut-off.
  - Žádná jiná spolehlivá pre-call cesta pro pevné asistenty ani
    odchozí API hovory v dokumentaci není – tam dál platí post-call
    účetnictví a pauza asistenta jako blokace nových hovorů.
- **Rekonsiliace**: admin pohled `/reconciliation` (odhad/skutečnost/
  variance/nesrovnané) + readiness checklist
  (`/readiness`, bez tajných hodnot).
