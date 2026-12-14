# RBoard – automatické opakované účtování předplatného

Stav k 2026-12-14: větev `feature/commercial-production-readiness`
(nad `feature/commercial-enforcement`, `beeaf62`). Migrace 034.
**Není nasazeno na produkci** – Dell/Vercel beze změny; nasazení viz
`docs/RBOARD_PRODUCTION_PREFLIGHT.md`.

## Životní cyklus

1. **Plán** (`billing_subscriptions`, jeden na dohodu): aktivace
   (`anchor_date`), den účtování (`billing_day` 1–31, ořez na délku
   měsíce), perioda (`period_months` 1–24), proration, max. počet
   pokusů, inkasní kanál (`payment_method`), stav
   (`active|paused|cancelled|expired`), příští datum účtování.
   Poplatek se neukládá – účtuje se vždy aktuální poplatek aktivní
   dohody/tarifu a verze tarifu se zaznamená na každý charge.
2. **Splatnost**: worker (`server/pricing/billing.ts`) každou minutu
   v hlavní smyčce a na úlohu `billing.generate_monthly` zpracuje
   plány s `next_billing_date <= dnes (Europe/Prague)`, včetně
   doúčtování zmeškaných období (catch-up, strop 60 období na běh).
3. **Charge** (`subscription_charges`): jeden řádek na období.
   Vzniká přes `ON CONFLICT (subscription_id, period_key) DO NOTHING`,
   takže období nelze založit dvakrát – ani při restartu workeru,
   ani při souběhu scheduleru s ručním účtováním (navíc vše pod
   commercial advisory zámkem klienta).
4. **Inkaso podle kanálu**:
   - tarif modelu `prepaid` (nebo plán s `prepaid_credit`): stržení
     celé částky z kreditu; nedostatečný zůstatek = `failed`
     (`insufficient_prepaid_credit`), žádné částečné stržení;
   - ostatní: platební adaptér. Výchozí `none` = předpis zůstane
     `due`. **Předpis není platba** – bez skutečné brány se nic
     nehlásí jako zaplacené a nevymýšlejí se potvrzení o zaplacení.
5. **Ledger**: zapisuje se až při úspěšném předepsání/inkasu
   (`subscription_charge`, klíč
   `billing:<klient>:<subscription>:<období>:charge`; u prepaidu
   navíc `credit_deduction` přes `…:deduct`). Selhaný pokus ledger
   nezapíše, aby historie neobsahovala neuskutečněné pohyby.
6. **Úspěch** posune `next_billing_date` o periodu a uloží
   `last_billing_period`, částku a výsledek. **Selhání** incementuje
   `attempts`, nastaví `next_retry_at` (60 s × 4^(n−1), strop 24 h)
   a plán dál neposouvá; scheduler retry před časem přeskočí.
   Po vyčerpání `max_attempts` charge zůstává `failed` bez retry
   termínu, dokud admin nezvolí **Zkusit znovu** (reset pokusů).
7. **Expirace**: bez aktivní dohody k datu období (prošlá nebo
   zrušená) plán přejde do `expired` a žádné další období se
   nezakládá. Pozastavený plán se při obnovení posune na nejbližší
   budoucí datum – pozastavená období se zpětně neúčtují.

### Proration

Zapne-li se (`proration_enabled`), účtuje se účtuje alikvotní částka:
první období od `anchor_date` do konce cyklu a poslední období do
`expires_at` dohody (včetně). Výpočet je v haléřích half-up a jeho
parametry (`actualDays`, `fullDays`, důvod) jsou ve
`calculation_snapshot` charge. Bez proration se účtuje plný poplatek.

### Idempotence (trvalá)

Idempotency klíč = `billing:<client_id>:<subscription_id>:<period_key>:charge`
(period_key = datum splatnosti období). DB vynucuje
`UNIQUE (subscription_id, period_key)` i unikátní `idempotency_key`.
Duplicitní běh scheduleru období přeskočí (a jen případně posune
plán), nikdy neúčtuje znovu. Ruční endpoint
`POST /clients/:id/subscription-charge` zůstává samostatným
manuálním nástrojem admina a se schedulerem se nepotkává přes
stejné klíče – oba drží commercial zámek klienta.

### Platební adaptér

`SubscriptionPaymentAdapter` v `server/pricing/billing.ts`:
`collect({clientId, subscriptionId, periodKey, amountCents,
idempotencyKey}) → paid|due|failed`. Dnes jediná implementace je
`none`. Až bude skutečná brána, doplní se adaptér za toto rozhraní
(env `RBOARD_PAYMENT_GATEWAY`); žádný provider endpoint se tu
nevymýšlí předem. `status` charge má vlastní `payment_method` a
`payment_reference` odděleně od použití zákazníka.

## API (jen admin, `/api/admin/pricing`)

- `POST /subscriptions` `{clientId, agreementId, billingDay?,
  periodMonths?, prorationEnabled?, maxAttempts?, paymentMethod?,
  startDate?}` – 409 při existujícím plánu dohody.
- `GET /subscriptions?client_id=`, `GET /subscriptions/:id`
  (vč. historie charges)
- `POST /subscriptions/:id/pause|resume|cancel`
- `POST /subscriptions/:id/run-now` – manuální override: zaúčtuje
  následující období okamžitě (i budoucí).
- `POST /subscriptions/:id/retry` – reset pokusů + okamžité opakování.

Ruční `POST /clients/:clientId/subscription-charge` z fáze 1
zůstává beze změny pro jednorázové/mimořádné účtování.

## Testy

`tests/production-readiness.test.ts` (34 testů celkem ve fázi):
měsíční splatnost + catch-up, restart/duplicitní běh bez účtování,
nesplatné datum, selhaný prepaid pokus (gating retry, žádný ledger),
manuální retry po dobití, expirace dohody, `due` ≠ `paid` u
subscription modelu, run-now override, pauza/obnovení bez zpětného
účtování, prorace prvního období, duplicitní plán 409, čisté
datumové výpočty.
