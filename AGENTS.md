
## Poznámky k nasazení (Fáze 1)

- Produkční image servíruje UI i API jedním procesem (`server/start.ts` → `server/index.ts`).
  Statické soubory se posílají přes `res.sendFile("index.html", { root: dist })` –
  absolutní cesta pod Bunem vrací 404, proto relativní název + `root`.
- Klient má od migrace `004_client_origin.sql` sloupec `data_origin` (production/mock).
  Demo přihlašovací účty vrací `/api/demo-accounts` jen mimo produkci.
- Balíček `pg` neumí paralelní dotazy na jednom spojení; `withTenant` je proto řadí do fronty.
- Migrace spouští `server/migrate.ts` (advisory lock 918273645, každá migrace v transakci).
- Docker v tomto prostředí neběží; deployment je ověřen nativně proti produkčnímu clusteru
  na portu 5444 (data v `/home/ubuntu/.cache/rboard-prod-pg`).

## Poznámky k produkčnímu nasazení

- Tři DB role: `rboard_master` (superuser, jen init), `rboard_auth` (vlastník
  schématu, bez superuseru – jinak by obcházel RLS), `rboard_app` (RLS).
  Role a hesla vytváří `db/init/01-app-role.sh`; migrace je měnit nesmí.
- `pg_dump`/`pg_restore` NESMÍ používat `--no-privileges` – zahodí granty
  `rboard_app` a aplikace po obnově nemá přístup. Po obnově navíc běží
  `scripts/post-restore.sql` jako pojistka. Obnova musí běžet jako `rboard_auth`.
- `RBOARD_SEED_DEMO` se v produkci ignoruje; bootstrap admina odmítá demo hesla
  a hesla kratší než 12 znaků. Přihlašovací formulář se v produkci nepředvyplňuje.
- `RBOARD_ACME_EMAIL` se už nepoužívá (prázdná hodnota shazovala start Caddy).
- Worker healthcheck čte `/tmp/rboard-worker-heartbeat` (Alpine nemá `pgrep`).
- Checklist pro první nasazení: `docs/DELL-CHECKLIST.md`.

## Rozpočty – rozhodnutí z backendového sprintu

- Peníze se počítají v celých haléřích (`server/money.ts`), nikdy plovoucí
  čárkou. Zaokrouhlení je half-up, stejně jako `numeric(12,2)` v PostgreSQL.
- Výchozí rozpočet pro nové klienty je `app_meta:budget.defaults`; sazby se
  při založení kopírují do `client_budget_rates`, takže změna globální sazby
  nezmění cenu existujícího klienta.
- Sazebník (`budget_rates`) vidí jen administrátor – RLS politika v migraci 009.
  Klient dostane svoje sazby přes `/api/portal/budget`.
- Selhání doručení do Vapi musí naplánovat novou úlohu (`retry:<kind>`);
  samotné `next_attempt_at` retry nespustí.
- `/readyz` vrací 503, když je fronta zpožděná (nejstarší pending > 15 min).

## Klientský portál – nálezy z auditu (2026-12-07)

- `monthlySeries()` posílá `costCzk` a `revenueCzk`. Pro portál to je únik
  nákupní ceny a marže – portál musí dostat variantu bez nich. Admin tvar
  zůstává. Podrobnosti: `docs/PORTAL-PLAN.md`.
- Portálové endpointy nesmí používat `SELECT *` nad `clients`, `assistants`,
  `usage_events`, `invoices` – jinak každý nový interní sloupec unikne
  (dnes `notes`, `config`, `metadata`, `data_origin`).
- Portál nemá a nebude mít zápis nad rozpočtem, sazbami ani asistenty.
  RLS to drží (`WITH CHECK (app_is_admin())`), ale je to i kontrakt API.
- `GET /portal/calls?page=abc` dnes vrací 500 (`bigint NaN`) – má být 400.

## Klientský portál – potvrzená rozhodnutí

- Portál **nezobrazuje** `external_id`, `dashboard_url` ani `config` asistenta.
  Klient vidí název, telefonní číslo a stav. Integrační údaje jsou jen v adminu.
- Zatím **jeden přihlašovací účet na klienta**, proto `notifications.read_at`
  stačí na úrovni řádku. Kdo přidá druhý účet, musí zavést `notification_reads`,
  jinak přečtení jednoho uživatele schová notifikaci druhému.
- Notifikace mají vlastní stránku `/portal/notifikace`, ne zvonek v hlavičce.

## Portál – bezpečnostní rozhodnutí (krok 1, hotovo)

- **Portál nikdy neposílá náklady ani marži.** `costCzk`, `revenueCzk` a
  `usage_events.cost_czk` jsou interní. Klientská řada měsíců se počítá
  funkcí `clientMonthlySeries()` v `server/metrics.ts`, která tabulky
  `invoices` a `operating_costs` vůbec nečte – není to filtr nad hotovým
  objektem, je to jiný dotaz. Typ `ClientMonthlyPoint` ta pole nemá, takže
  je nejde omylem přiřadit.
- **V portálu se nepoužívá `SELECT *`.** Každý dotaz vypisuje sloupce
  jmenovitě a odpověď skládá DTO (`toClientDto`, `toAssistantDto`). Důvod:
  `clients.notes`, `assistants.config`/`external_id`/`dashboard_url`
  a `usage_events.metadata` jsou interní; se `SELECT *` by se každý nový
  sloupec objevil v portálu sám. Přidání pole do portálu je tím vědomý krok.
- **`usage_events.metadata` se do portálu neposílá.** Je to volný JSON bez
  garantovaného obsahu; nemá se stát součástí veřejného kontraktu.
- **Stránkování se validuje před dotazem** (`parsePage`): jen celé číslo
  1–999 999 999, jinak `400 { field: "page" }`. Dřív `?page=abc` shodilo
  požadavek na 500 s `bigint NaN`.
- **Admin API se nemění.** Náklady, tržby a marži dál vrací admin přehled
  i detail klienta; hlídá to test `tests/portal-security.test.ts`.
- Testy jsou psané tak, aby kontrolovaly *přítomnost klíče*, ne jen hodnotu.
  Nula v `costCzk` je pořád únik struktury. Sada byla ověřená proti starému
  kódu – bez opravy padá.

## Portál – krok 2: stránky a sazby (hotovo)

- Nové stránky: `src/pages/portal-budget.tsx`, `portal-assistants.tsx`,
  `portal-notifications.tsx`. Routy `/portal/rozpocet`, `/portal/asistenti`,
  `/portal/notifikace`; navigace má 8 položek (Přehled → Nastavení).
- Nové endpointy: `GET /api/portal/assistants` (bez `external_id`, `config`,
  `dashboard_url`), `GET /api/portal/notifications` (`?unread=1&limit=1..100`),
  `POST /api/portal/notifications/read-all`. Vše read-only, tenant ze session.
- **Migrace 011 `client_effective_rates()`**: `budget_rates` je od migrace 009
  jen pro admina, takže klientská session na globální sazby nevidí. Funkce
  SECURITY DEFINER vrací klientovi jen jeho *prodejní* sazbu (override nebo
  globální default), nikdy nákupní cenu ani cizí data. `clientRates()` ji
  zkusí první; prázdný výsledek = nejsme v klientském kontextu → admin cesta.
- Pozor: `client_budget_rates` **nemá** sloupec `unit` – jednotka se bere
  z globální sazby.
- Rozpočet v portálu je jen ke čtení; `PATCH/POST/PUT/DELETE /portal/budget`
  vrací 404 a hlídá to `tests/portal-pages.test.ts`.

## Portál – vizuální QA a UX sprint (hotovo)

Ověřeno skutečným prohlížečem (Playwright + `/usr/lib/chromium/chromium-headless-shell`),
ne jen z HTTP odpovědí. Skript: `node artifacts/qa/qa.mjs` (proti běžícímu dev serveru),
screenshoty v `artifacts/qa/qa-{desktop,mobile}-*.png` (8 stránek × 2 šířky).

Opravené chyby:
- **Oslovení** bralo první slovo z `contact_name`, takže klienta zdravilo „Dobrý den, MUDr.“.
  Nový `src/names.ts` (`firstName`, `sentence`) přeskakuje tituly; testy v `tests/portal-copy.test.ts`.
- **Dvojitá tečka** v podtitulu („… s.r.o..“) – `sentence()` tečku nepřidá, když už tam je.
- **„Máte 1 nepřečtených upozornění“** – české skloňování 1 / 2–4 / 5+.
- **Vodorovné posouvání na mobilu** (všech 8 stránek): hlavička s celým jménem a odznakem role
  roztahovala dokument. Pod 860 px se jméno i odznak skryjí, avatar zůstává.
- **Asistenti hlásili „0 min“ vedle 48 hovorů** – minuty se teď počítají z `calls.duration_seconds`
  (stejně jako KPI na Přehledu), ne z `usage_events` závislých na webhooku.
- **Historie rozpočtu nešla sečíst**: staré události měly nulové `budget_amount_czk`, ale
  nenulové `amount_czk`, takže řádek ukazoval „0 Kč / — / 2 802,86 Kč“. Query teď u takových
  událostí počítá částku do rozpočtu; invariant `budget + post = total` hlídá test.
- **Chybový stav** ztrácel nadpis stránky a neměl cestu zpět – nový `ErrorState` s „Zkusit znovu“.

Pozor pro příště: dev databáze žije v `~/.cache/rboard-pg`, která se mezi relacemi nemaže sama,
ale po čistém clusteru je prázdná. Bez demo dat se přihlášení nedaří; naplní se přes
`seed({ force: true })` (`server/seed.ts`). Preview běží s `RBOARD_SEED_DEMO=false`.

## Activity Center – stav (backend hotový, UI zbývá)

Migrace `012_premium_activity.sql` (aplikována na `rboard` i `rboard_test`):
- `premium_features` (číselník, `default_enabled = false`) a `client_features`
  (per-client zapnutí, RLS: klient čte jen své, zapisuje jen admin).
- `calls` doplněny o `recipient_number`, `call_status`, `transcript`,
  `recording_url`, `outcome_detail`, `updated_at` – vše nullable, nic se
  nedopočítává; chybějící přepis/nahrávku portál nezobrazí.
- VIEW `client_activity` = sjednocený zdroj pro budoucí SMS/WhatsApp
  (další kanál = další `UNION ALL`, bez změny API a UI).

Backend:
- `server/features.ts` – `featureEnabled` / `setFeatureEnabled` / `featureStates`.
  Fail-closed: chybějící řádek = `default_enabled` = false.
- `GET /api/admin/clients/:id/features`, `PATCH /api/admin/clients/:id/features/:key`
  (validace `{enabled:boolean}`, audit `client.feature_toggled`).
- `GET /api/portal/activity` (filtry `period` 7d/30d/90d/all, `assistant`,
  `outcome`, `direction`, `q`; stránkování `page`/`limit` 1–100; neplatné
  hodnoty → 400 s `field`) a `GET /api/portal/activity/:id` (cizí ID → 404).
  Vypnutá funkce → 403 `{code:"feature_disabled"}`.

Ověřeno curl: OFF gate 403 → admin ON → 195 interakcí, filtry, detail
(transcript/recording null = Vapi je nedodává), cizí ID 404, admin na portál 403.
`occurred_at` se serializuje jako ISO (pg vrací `Date`; `String(Date)` dávalo
„Mon Dec 07 2026…“).

**Zbývá:** UI – admin sekce Premium Features v detailu klienta, portálová
stránka `/portal/aktivita` + detail, položka menu podmíněná `features`
z `/auth/me`, testy a browser QA.

## Feature Management – centrální registr (migrace 013)

**Proč login padal:** do SQL v `server/auth.ts` jsem vložil komentář s backticky
(`` `/portal/features` ``) uvnitř template literalu – ukončily string a dotaz se
rozbil na 500. Druhá chyba: stavová SQL je poddotaz v `FROM`, který odkazuje na
`u.client_id`; bez `LATERAL` to Postgres odmítne. Třetí: stavový SELECT
nevracel `sort_order`, který session dotaz potřeboval pro řazení.
Pravidlo: **žádné backticky v komentářích uvnitř SQL template literalů.**

**Tři stavy** (`server/features.ts`, počítá SQL, ne TS):
`enabled` (client_features) · `configured` (integrace) · `operational`
(= enabled && implemented && configured). Gate na API se ptá na `operational`.

`configured` podle `premium_features.integration`:
`internal` → vždy true (zdroj dat je rBoard; **nula hovorů není chybějící
konfigurace**), `vapi` → aktivní asistent s external_id, `sms`/`whatsapp` →
aktivní služba s `data_origin='production'` (demo se nepočítá), `NULL/none` →
false. `implemented=false` = kód neexistuje, funkce nikdy není operational.

**Stav:** 215 testů (196 + 19 nových), typecheck oba configy, build OK,
browser QA 1440/390 bez problémů. Webhook pro ukládání přepisů/nahrávek
neexistuje – data přijdou jen tehdy, až je integrace doplní.

## Fáze 1 – audit a stabilizace (hotovo 2026-12-07)

- **Kritický nález opraven:** pohledy `client_activity`, `client_budget_status`,
  `assistant_remote_status` a `vapi_webhook_health` byly bez `security_invoker`,
  takže je PostgreSQL spouštěl právy vlastníka a klientská role přes ně viděla
  data všech klientů. Migrace `017_views_respect_rls.sql` to řeší; hlídá
  `tests/db-isolation.test.ts` (5 testů, čte přímo jako `rboard_app`).
  **Nový pohled musí dostat `security_invoker = true`**, jinak díru vrátí.
- **Mobilní přesah:** karty v gridu potřebují `min-width: 0`, jinak je široká
  tabulka roztáhne přes viewport. Opraveno v `src/index.css`.
- Dokumentace stavu: `docs/PRODUCT-STATUS.md`, `ARCHITECTURE.md`,
  `TECHNICAL-DEBT.md`, `ROADMAP-STATUS.md`.
- Browser QA: `artifacts/qa/phase-1/qa.mjs`, screenshoty tamtéž (42 souborů,
  1440 px + 390 px). Skript nic nemění v datech.
- Automatizace jsou jen řádky registru s `implemented = false` – nevydávat za
  hotovou funkci. SMS, WhatsApp i odchozí hovory jsou hotové **v simulaci**.

## Fáze 2A – SMS v simulaci (hotovo 2026-12-08)

- **Tabulky:** `sms_messages` (migrace 018) a `sms_message_events` (019).
  Idempotence odchozích je `UNIQUE (client_id, idempotency_key)`; příchozí
  chrání částečný unikát `(provider, provider_message_id)`. `ON CONFLICT` musí
  **zopakovat predikát** `WHERE provider_message_id IS NOT NULL`, jinak
  PostgreSQL vrátí „no unique or exclusion constraint matching“.
- **Sekvence:** `sms_message_events.id` je `bigserial`; tabulkové granty
  nestačí, tenant potřebuje `USAGE` na sekvenci (migrace 020).
- **UPDATE stavu:** tenant smí měnit jen sloupce stavu a časů (column-level
  grant v migraci 021 + RLS politika na vlastní řádek). Nikdy text, čísla ani
  `idempotency_key`.
- **Simulace není konfigurace.** `FeatureState.simulation` je samostatný stav.
  Platí jen pro `clients.data_origin='mock'`, `NODE_ENV!=production`, zapnutou
  a implementovanou funkci a **chybějící** produkční bránu. `smsAccess()` vrací
  `live | simulation | null`; `featureStates()` musí počítat stejně (jinak se
  admin a session rozejdou).
- **API:** portál `/api/portal/sms` (list, detail, send, retry), admin
  `/api/admin/sms` (list, send, retry, inbound). Vše auditované. Admin
  simulátor odmítne klienta bez demo původu (409).
- **Portál nikdy nedostane** náklady, marži, konfiguraci poskytovatele ani
  surové chyby operátora; chybová věta je naše (`safeSmsError`). Hlídá
  `tests/sms.test.ts`.
- **Activity Center** je channel-aware: `client_activity` unie obsahuje SMS,
  detail vrací plný text a `simulated`, badge podle `call_status`.
- **Demo seed** zapíná `client_features.sms` klientům se službou `mock sms`;
  služba zůstává `mock`, takže v produkci se SMS neobjeví.
- **Testy:** `tests/sms.test.ts` (15) + aktualizované
  `tests/feature-registry.test.ts`; celkem 258 testů, oba typechecky, build OK.
- **Vizuální směr (2026-12-08):** `src/index.css` je jediný zdroj barev.
  Akcent jade `#00705c`, plochy `#fbfbfd`, Inter s metrikami SF, pilulková
  tlačítka, karty bez rámečku (`box-shadow` ring), vlasové tabulky. Stránky
  nemají vlastní barvy – používat `var(--…)`. Na mobilu drží `.grid-4` dvě
  dlaždice vedle sebe.

## Fáze 2B – WhatsApp v simulaci (hotovo 2026-12-08)

- **Vlastní model, ne řádek v `sms_messages`.** `whatsapp_conversations`
  (migrace 022) má jedno vlákno na `UNIQUE (client_id, contact_phone)` a stav
  je životní cyklus `open|pending|closed`, ne stav zprávy. `whatsapp_messages`
  nese stav doručení (`queued|sent|delivered|read|failed|received`),
  `whatsapp_message_events` (023) historii přechodů. Sekvence potřebuje
  `GRANT USAGE` (024) stejně jako u SMS.
- **Idempotence:** odchozí `UNIQUE (client_id, idempotency_key)`, příchozí
  částečný unikát `(provider, provider_message_id)`. V `ON CONFLICT` se musí
  **zopakovat predikát** `WHERE provider_message_id IS NOT NULL`.
- **Pořadí zápisu:** nejdřív `INSERT … ON CONFLICT DO NOTHING`, potom volání
  poskytovatele. Opačné pořadí by u dvou souběžných požadavků odeslalo dvakrát.
- **Simulace = samostatný stav.** `whatsappSimulationAllowed` /
  `whatsappAccess` vyžadují `data_origin='mock'`, neprodukční prostředí,
  zapnutou a implementovanou funkci a `!configured`. `resolveWhatsappProvider(false)`
  vrací `null` a zpráva se uloží jako `failed`/`unavailable` – nikdy „odesláno“.
  Demo klient proto reportuje `enabled=true, configured=false,
  operational=false, simulation=true`. Stejná pravidla musí být na třech
  místech: `featureStateSql` helpery, `featureStates()` a simulované funkce
  v `loadSessionUser` (`server/auth.ts`), jinak se menu rozejde s API.
- **Activity Center = jeden řádek na konverzaci** (ne na zprávu), detail vrací
  celé vlákno (`whatsapp.messages`) a banner „Simulovaná konverzace“. Bez
  `whatsappAccess` se řádek skryje a detail vrací 404.
- **Portál nikdy nedostane** `provider`, `provider_message_id`,
  `simulation_scenario`, náklady ani surové chyby. Chybová věta je naše
  (`safeWhatsappError`). Hlídá `tests/whatsapp.test.ts` (25 testů).
- **RLS:** tenant má vlastní UPDATE politiku, ale column-level grant dovolí
  jen provozní sloupce: u zpráv stav, časy, pokusy, chybový kód a ID od
  poskytovatele; u konverzací stav, počítadla, časy a jméno kontaktu/asistenta
  (upsert ho obnovuje z příchozí zprávy). Nikdy text, `client_id` ani telefon.
  Admin má samostatné UPDATE politiky pro cross-tenant zápisy.
- **Dvě pasti ve frontendu:** v `api()` musí být `...options` **před**
  `headers`, jinak vlastní hlavičky smažou `Content-Type`. `crypto.randomUUID()`
  na plain-HTTP preview neexistuje – používat `idempotencyKey()` z `src/api.ts`.
- **Úklid:** nový `bigserial` = grant na sekvenci; nový pohled =
  `security_invoker = true`; žádné backticky v SQL template literalech.

## Fáze 2C – Stage 3 odchozí hovory v simulaci (hotovo 2026-12-08)

- **Vlastní tabulka, ne `calls`.** `outbound_calls` (025) drží požadavek na
  hovor; `calls` zůstává jen to, co hlásí poskytovatel. `call_id` je v 2C vždy
  `NULL`, propojení patří do Fáze 8. Stavy:
  `queued|scheduled|initiated|ringing|answered|completed|no_answer|busy|failed|cancelled`.
- **Deterministický simulátor.** Scénář se vybírá explicitně
  (`completed|answered|no_answer|busy|failed`), každé volání posune stav o jeden
  krok, délka je `45 + hash % 195` s. Žádné `sleep`, žádná síť, žádný provider.
- **Přechod = podmíněný `UPDATE … WHERE status = …`.** Událost se zapíše jen
  když UPDATE zabral; jinak 409 (`stays`, `not_cancellable`, `not_retryable`,
  `terminal`). Nikdy falešné 200. Opakování zachová ID i scénář, max. 3×.
- **Simulace nevytváří `usage_events`** – žádná billable spotřeba ani pohyb
  rozpočtu. Hlídá `tests/outbound-calls.test.ts` (42 testů).
- **DTO:** admin vs. portál se řídí explicitním `admin?: boolean`
  v `ListOutboundCallsInput`, **ne** tím, jestli je nastavený filtr klienta.
  Portál nikdy nedostane `provider`, `provider_call_id`, `simulation_scenario`,
  `data_origin`, `idempotency_key`, `requested_by`, `business_phone`.
- **Activity Center = jeden řádek na logickou interakci**, ne na přechod stavu.
  `simulated` se plní jen pro kanál `outbound`; `call`, `sms` a `whatsapp`
  zůstávají beze změny.
- **Gating:** jen demo klient (`data_origin='mock'`), neprodukční prostředí,
  aktivní služba `voice` a zapnutá funkce `outbound_calls`. Jinak 403
  `feature_disabled`; klient na admin routě 403, cizí ID 404.
- **Browser QA:** `artifacts/qa/phase-2c-stage-3/qa.mjs`, screenshoty tamtéž
  (22 souborů, 1440 px + 390 px). Každý blok si zakládá vlastní data:
  klientský retry test volá `createRetryableFixture()`, takže nezávisí na
  admin části. `QA_ONLY=clientDesktop` (nebo `adminDesktop`, `clientMobile`,
  `adminMobile`) spustí jediný blok. Skript mění demo data, ale nic nemaže.
- **Šířka 1365 px** (běžný notebook) má vlastní kontrolu:
  `artifacts/qa/phase-2c-stage-3/qa-1365.mjs`. Měří šířky sloupců, to, že je
  tlačítko Detail celé vidět (hned nebo po posunu uvnitř karty), a posouvání
  tabulky. Screenshoty `*-1365.png`.
- **Layout odchozích hovorů:** seznam a formulář stojí vedle sebe jen nad
  1441 px; do 1440 px se formulář postaví pod seznam (`.oc-form-layout`).
  Šest sloupců v 639 px sloupci účel ořízne, sedm sloupců v adminu navíc
  schová tlačítko Detail. Tabulka má `min-width` (`.oc-table`), takže se na
  mobilu posouvá uvnitř `.table-wrap` – stránka sama nikdy nepřeteče.
- **DB izolace odchozích hovorů** hlídá `tests/db-isolation.test.ts`: tenant
  nevidí cizí `outbound_calls`/`outbound_call_events` a UPDATE cizího řádku
  zasáhne 0 řádků.

## Fáze 2D – automation engine (Stage 1 hotová)

- **Workflow jsou v kódu, ne v databázi.** Pět klíčů (`sms_followups`,
  `whatsapp_followups`, `appointment_booking`, `scheduled_calls`,
  `crm_handoffs`) leží v `premium_features` s `category='automation'`;
  definice kroků patří do `server/automations/registry.ts` (Stage 2). Žádná
  tabulka `workflow_definitions`, žádný DSL ani builder.
- **`crm_integration` zůstává `implemented=false`** – je vyhrazený skutečnému
  externímu CRM. Pro interní předání slouží `crm_handoffs`.
- **`simulation_only` je čtvrtá překážka.** `operational = enabled AND
  implemented AND configured AND NOT simulation_only`; automation funkce
  nesmí být nikdy operational. V produkci se nezapnou vůbec. Hlídá
  `tests/automations.test.ts` a DO-blok v migraci 026.
- **`configured` u automation = existuje zapnutý `client_automations` řádek.**
  Neuložený příznak, ale odvozený stav. Zapnutí funkce samo nestačí.
- **Jeden predikát pro simulaci.** `simulationEligible()` v `server/features.ts`
  nahradil čtyři kopie; SQL v `auth.ts` se musí držet stejných pravidel.
- **Tabulky:** `client_automations` (config, píše jen admin), `automation_runs`
  (dedupe `UNIQUE (client_id, workflow_key, dedupe_key)`; tenant smí měnit jen
  průběhové sloupce) a append-only `automation_run_steps` s unikátním
  `(client_id, output_kind, output_id)`, což je datový důkaz „Activity Center
  přesně jednou“. Žádný nový kanál v `client_activity`.
- **Zdroj follow-upu:** `automation_runs.source_channel/source_id` + dedupe
  klíč; jeden follow-up na interakci.

## Fáze 2D – Stage 2 hotová (engine + workflow A)

- **Engine = `automation_runs` + claim `FOR UPDATE SKIP LOCKED`**, stejný
  vzor jako `server/queue.ts`. Žádný Redis ani event bus. `drainAutomations()`
  se volá z worker smyčky; v dev režimu ho nahrazuje tikr po 5 s
  (`server/automations/ticker.ts`), jen když je worker vypnutý.
- **Registry má `ready` příznak.** Jen `sms_followups` je `ready: true`;
  B/C/D/E zůstávají `false`, takže je scan ani API nespustí, i když jsou
  v seznamu. Stage 3–4 je postupně odemykají.
- **Worker běží v `withTenant({role:'client', clientId})`** se sentinel
  uživatelem `00000000-0000-0000-0000-000000000000`. Nikdy neobchází RLS;
  `authPool` slouží jen k výběru ID ke claimu.
- **Idempotency klíč výstupu = `auto:<run_id>:sms`.** Nikdy se neodvozuje
  z času ani z počtu pokusů. Opakované provedení stejného spuštění proto
  nevytvoří druhou zprávu; hlídá to i unikátní index na
  `automation_run_steps (client_id, output_kind, output_id)`.
- **Simulace nesmí sahat na rozpočet.** Workflow A volá stávající
  `createOutboundSms` v mock režimu, takže nevzniká `usage_events`; test
  to ověřuje. Žádná nová logika odesílání ani čtvrtý kanál v Activity.
- **Scan ignoruje historii:** vyžaduje `data_origin='mock'` a
  `started_at`/`created_at >= watching_since`. Bez toho by zapnutí workflow
  rozjelo follow-upy na staré seedované hovory.
- **SMS potřebuje dvě funkce.** `sms_followups` samo nestačí; engine volá
  `smsAccess`, takže bez zapnuté `sms` skončí `skipped`
  s `channel_unavailable`. Testy proto zapínají obě.
- **Chybějící šablona ≠ tichý úspěch.** API zapnutí bez šablony odmítne;
  řádek bez šablony mimo API použije `defaultTemplate` workflow.
- **Testy nikdy nespí a nespoléhají na globální drain.** `tests/automation-engine.test.ts`
  používá lokální `drainAll()` (claim + execute), protože v celé sadě mohou
  ve frontě čekat spuštění z jiných souborů.
- **UI:** `/admin/automatizace` (jen admin) – výběr klienta, KPI,
  konfigurace pěti workflowů, ruční podnět, detail spuštění s časovou osou
  kroků a historie. Zakázaná tlačítka mají vlastní neutrální styl
  (`.btn:disabled`), protože pouhé ztlumení dělalo bílý text na zelené
  nečitelný.
- **Stav:** 366 testů zelených, `tsc -b` i `bun run build` čisté. Etapa 2
  končí před branou k review (Stage 3 tehdy ještě nezačala – viz níže).

## Fáze 2D – Stage 3 (workflow B a E, simulace)

- **Registry je jediný zdroj pravdy.** Ve Stage 3 měly `ready=true` jen
  `sms_followups`, `whatsapp_followups` a `scheduled_calls`; Stage 4 přidala
  C a D (viz níže). `ready` není `operational`; žádné workflow se nesmí
  hlásit jako provozní.
- **Engine dispatchuje podle `workflow.action`** (`executeSmsAction` /
  `executeWhatsappAction` / `executeOutboundAction`). SMS branch zůstala
  beze změny. Engine nikdy nevolá síť – jen existující simulátory.
- **Klíč výstupu:** `auto:<run_id>:sms|wa|outbound`. Nikdy se neodvozuje
  z času; opakované provedení ani nový podnět nevytvoří druhý výstup.
- **B používá `startConversation`**, ne vlastní zápis do WhatsApp tabulek.
  Vlákno s `data_origin != 'mock'` odmítne (`conversation_not_simulated`).
- **E používá `createOutboundCall` bez `scheduledFor`.** Termín drží
  `automation_runs.run_at`; požadavek vzniká při provedení jako `queued`.
  Předat `run_at` jako `scheduledFor` by služba správně odmítla (minulost).
- **Oprávnění se kontrolují dvakrát:** při založení spuštění
  (`channel_disabled`, `bad_when`, `past_when`, `bad_scenario`) a při
  provedení (`channel_unavailable`, `assistant_missing`,
  `conversation_not_simulated`, `missing_recipient`). `assistant_id` se
  znovu ověřuje, že patří stejnému klientovi.
- **Scan:** okno končí na `now + 2 s`, protože `updated_at` píše databáze
  s vyšší přesností než JS hodiny. `last_scan_at` se posouvá přes `authPool`
  – pod rolí klienta RLS tiše zahodí UPDATE (0 řádků). Nemění se tím žádná
  konfigurace, jen marker skenu.
- **Admin UI** (`/admin/automatizace`) má výběr workflowu v ručním podnětu,
  pole pro jméno, účel, `datetime-local` a scénář, a select asistenta
  u konfigurace. Detail spuštění je časová osa kroků; na mobilu se tabulka
  zalamuje a nic nepřetéká.
- **Testy:** `tests/automation-workflows-b-e.test.ts` (21 testů) je
  samostatný – vlastní klienti, vlastní `claimFor()`, žádné spaní ani
  globální drain. Celá sada na tomto prostředí prošla dvakrát 387/387;
  známá závislost `tests/outbound-calls.test.ts` na datech z předchozích
  testů je popsaná v `docs/TECHNICAL-DEBT.md` 3.1c a není regresí Stage 3.
- **Stav:** `tsc -b`, `tsc --noEmit -p tsconfig.test.json` i `bun run build`
  čisté. Desktop i mobil (390 px) ověřené v preview. Stage 3 čeká na
  schválení; C, D, deploy ani reálné integrace nejsou zahájené.

## Fáze 2D – Stage 4 hotová (workflow C a D, simulace)

- **Co existuje:** migrace `027_appointments_crm.sql` a
  `028_handoff_version.sql` (tabulky `appointments`, `appointment_events`,
  `crm_handoffs` s `version`, `crm_handoff_events`; RLS, granty, indexy),
  služby `server/appointments.ts` a `server/crm-handoffs.ts`, admin API
  `/api/admin/appointments` a `/api/admin/crm/handoffs`, portálové API
  `/api/portal/appointments` a `/api/portal/handoffs`, akce
  `executeAppointmentAction` a `executeHandoffAction` v enginu a sken
  potvrzených termínů (`appointment.confirmed`) v `triggers.ts`.
- **Registr:** všech pět workflow má `ready: true`. Pořád to není
  `operational`; simulace zůstává oddělená a v produkci se nezapne.
- **Pravidla, která platí i pro budoucí změny:** termín nikdy nevytváří
  `usage_events`; notifikace k termínu je normální SMS/WhatsApp zpráva
  s klíčem `auto:<run_id>:notify`. Slot se ověřuje proti otevírací době
  (`isBookableSlot` v portálu/adminu, `isSlotOnGrid` v okamžiku provedení),
  kolizi drží částečný unikát `appointments_active_slot_idx`. Přesun zruší
  původní termín s důvodem `rescheduled` a nový odkáže přes
  `rescheduled_from`; služba po přesunu vrací čerstvý řádek, ne ten
  z INSERTu. Handoff nikdy neobsahuje přepis hovoru, jen souhrn z metadat.
- **Bezpečnost:** vlastnictví a oprávnění se kontrolují v DB i na serveru.
  Cizí tenant nevidí ani nezmění nic (RLS). Portál bez zapnuté funkce dostane
  403, ne prázdný seznam; `featureSimulationAllowed` bere jen `clientId` ze
  session. Klient nikdy nedostane `assignedTo`, `version`, `contactPhone`,
  `sourceId`, `dataOrigin` ani interní historii.
- **Handoff má optimistické zamykání.** `PATCH` posílá `expectedVersion`;
  neshoda vrátí 409 a nic nepřepíše. Povolené přechody jsou
  `new → assigned → in_progress → closed`; `assigned` vyžaduje konkrétní
  přiřazení. Souběžné přiřazení se nikdy tiše nepřepíše.
- **Obrazovky:** `/admin/rezervace`, `/admin/crm`, `/portal/rezervace`,
  `/portal/pozadavky`; navigace a routy se řídí zapnutou funkcí, ale data
  chrání backend. Tabulka CRM fronty má vlastní `.crm-queue` (zúžené buňky,
  akce pod sebou) a do 720 px se řádek láme na kartu se štítky
  `data-label`; bez toho se „Uzavřít“ ořezávalo o okraj karty. Časy se zobrazují v `Europe/Prague` přes `datePrague`/
  `timePrague`/`dateTimePrague` z `src/api.ts`, ne v pásmu prohlížeče.
- **Portálové routy musí být namountované před `app.use("/api/portal",
  portalRouter)`**, jinak je zastíní obecný router.
- **Testy:** `tests/scheduling.test.ts` (27 testů) pokrývá mřížku a předstih,
  souběh pěti požadavků na jeden slot, idempotenci, přesun, přechody,
  optimistické zamykání, RLS, engine C/D, notifikace, sken, HTTP gating
  a klientský výstup bez interních polí.
- **Stav:** celá sada **414/414**, `tsc -b`, testovací typecheck i
  `bun run build` čisté. Runtime QA v náhledu: admin i portál na 1365 px
  a 390 px bez vodorovného přetečení. Podrobnosti v
  `docs/PHASE-2D-STAGE-4-COMPLETION.md`.
- **Mimo rozsah:** externí kalendář, reálné CRM, automatická rezervace
  z hovoru (C je jen ruční), opakované termíny, kapacity zdrojů, více poboček
  a lokální časová pásma klienta. Nic není commitnuté ani nasazené.

## Poznámky z produkčně-připravenostního auditu (prosinec 2026)

- Migrace 029: klient smí přes `PATCH /api/portal/settings` měnit jen
  `contact_name`, `phone`, `email`. Drží to RLS politika i trigger
  `clients_tenant_contact_only`; auditní zápis `client.self_updated` povoluje
  policy `audit_log_tenant_self`. Nepovolovat plošný UPDATE na `clients`.
- Migrace 030: `rboard_app` má DELETE na `clients`; endpoint ho pouští jen
  klientovi bez historie. Test je v `tests/clients.test.ts`.
- Chyby JSON parseru řeší `server/http-errors.ts` (400/413), ne obecný 500.
- Zápisy kontroluje `server/origin-guard.ts` proti `RBOARD_TRUSTED_ORIGINS`
  a proti `Host` (kvůli preview a reverse proxy).
- `recording_ref` nesmí obsahovat podepsanou URL (`looksSigned`); proxy
  nahrávek ji posílá s `VAPI_API_KEY`.
- Shutdown zavírá oba pooly přes `closePools()`.

## Docker validace (11. 12. 2026)

- Image i celý Compose stack jsou ověřené. Preview běží nativně, ne v Dockeru.
- `server/features.ts` má `adapter_ready`: `LIVE_ADAPTERS = {internal, automation, vapi}`.
  SMS, WhatsApp a odchozí hovory živý adaptér nemají – nesmí být `operational`,
  ani když mají produkční řádek v `client_services`. Nové pole se musí přidat
  i do ručního SELECTu ve `featureStates`, jinak vypadne.
- Webhook bere HMAC z `VAPI_WEBHOOK_SECRET`, `RBOARD_WEBHOOK_SECRET` je alias.
- Záloha ukládá checksum s relativní cestou; obnova dělá ANALYZE jen nad `public`.
- Kontrolní skripty: `artifacts/qa/deploy-check.py`, `secret-scan.py`,
  `channel-gate-probe.py`, `webhook-probe.mjs`.
- Integrace a credentials: `docs/INTEGRATIONS.md`.

## Kontrolované nasazení (11. 12. 2026)

- Produkce v tomto workspace **není** dostupná (žádný cílový server, DNS ani
  veřejné 80/443). Nenasazovat "naslepo" a netvrdit, že je něco nasazené.
- Skripty pro server: `scripts/gen-env.sh` (náhodná hesla), `scripts/preflight.sh`
  (jen čte, 1 blokátor = nenulový kód), `scripts/deploy.sh` (záloha → build →
  start → healthchecky → rollback), `scripts/prod-smoke.py` (41 kontrol, report
  do `artifacts/deploy/`).
- `docker-compose.yml`: proxy má healthcheck přes interní `:8080/healthz`,
  db `stop_grace_period: 60s`, api/worker/proxy `no-new-privileges`.
- Smoke test musí posílat `occurred_at` s `Z`, ne `+00:00` (z.iso.datetime).

## Cenový engine (migrace 031, větev feature/pricing-engine)

- Tržba zákazníka: aktivní dohoda (`customer_agreements`, váže
  `tariff_version`) → řádky tarifu z verze snapshotu; bez dohody legacy
  rozpočtová sazba. Náklad je interní a tržbu nikdy nepřepočítává.
- Ingest hovoru (`server/vapi-ingest.ts`) ukládá do `usage_events`
  `tariff_id`/`agreement_id`/`provider_cost_czk` (odhad)/`pricing_snapshot`
  a skutečnou cenu do `provider_cost_records`. Při chybějící migraci 031
  degraduje na legacy účtování s varováním v logu – webhook nesmí
  spadnout na cenových tabulkách.
- Included allowance: zaplacen je jen přesah nad included množství
  (`billable = max(0, použito_před + qty − max(použito_před, included))`);
  ingest proto předává efektivní jednotkovou cenu `tržba/qty`.
- Chybějící FX kurz je chyba ve snapshotu (`missing_fx:...`), nikdy
  tichý odhad. Peníze v kalkulačce počítá BigInt škála 1e8
  (`server/pricing/decimal.ts`), ne float.
- Portál `/api/portal/commercial` vrací jen komerční DTO (tarif, cena,
  spotřeba) – žádné náklady, marže ani komponenty. Klient se bere
  ze session, nikdy z query/body.
- Stav: vývojová větev, testy 453/453 (`docs/RBOARD_FINANCIAL_TEST_RESULTS.md`).
  Produkční migrace 031 na Dellu zatím neběžela – nasazení vyžaduje
  samostatnou autorizaci. Detaily: `docs/RBOARD_PRICING_ENGINE.md`
  a navazující dokumenty o nákladech, tarifech, kalkulačce a poskytovatelích.

## Komerční vynucování (migrace 032+033, větev feature/commercial-enforcement)

- Nad 031: tvrdé limity, prepaid kredit, append-only `financial_ledger`
  (rboard_app jen SELECT/INSERT), `usage_limit_states`,
  `assistant_usage_limits`. Kanonický zůstatek je pořád
  `clients.credit_balance_czk`; ledger je důkaz, ne zdroj pravdy.
- Included se spotřebovává před overage. Chybějící cena/FX nebo
  vypnuté overage nad included = blokace (`missingPrice`), nikdy
  legacy sazba. Tvrdý limit ořízne účtované množství
  (`excessBlockedQuantity` ve snapshotu); výdajový strop ořízne částku.
- Prepaid: účtuje se jen nad rezervu
  `max(min_balance, suspension_threshold)`; auto-recharge a prahy
  generují ledger + notifikace. Reaktivace při aktivním limitu = 409.
- Vynucení běží pod advisory zámkem `commercial:<clientId>`
  na **vlastním `lockPool`** (`server/db.ts`) – zámek přes auth pool
  při souběhu pool vyčerpal (držitel potřeboval další spojení).
- Post-call je základ; pre-call autorizace přes Vapi
  `assistant-request` existuje (fáze 2, jen dynamické přiřazení
  asistenta) a ukončení běžícího hovoru jde přes live call control.
  Detaily v sekci Fáze 2 níže.
- Portálový ledger (`GET /portal/commercial/ledger`) nikdy nevrací
  `provider_cost_*`. Migrace 033 rozšiřuje CHECK
  `financial_adjustments.kind` o `refund`.
- Stav: testy 479/479 včetně 26 nových
  (`tests/commercial-enforcement.test.ts`), oba typechecky, build.
  Produkce (Dell/Vercel) nedotčena – nasazení 031+032+033 vyžaduje
  samostatnou autorizaci. Detaily: `docs/RBOARD_COMMERCIAL_ENFORCEMENT.md`.

## Fáze 2 – produkční připravenost (migrace 034, větev feature/commercial-production-readiness)

- Billing: `billing_subscriptions` + `subscription_charges`
  (UNIQUE subscription+období, idempotency klíč
  `billing:<klient>:<sub>:<období>:charge`). Scheduler běží
  v existujícím workeru (drain 1×/min + úloha
  `billing.generate_monthly`, `server/pricing/billing.ts`).
  Ledger až při úspěšném předepsání; prepaid inkaso celé částky,
  jinak stav `due` – **předpis není platba**. Platební adaptér je
  zatím jen `none` (žádné vymyšlené API brány).
- **Datumy z pg**: DATE sloupce vrací node-pg jako JS Date.
  V billing/route kódu normalizovat přes `isoDateOnly`
  (`server/pricing/billing.ts`), jinak `String(date)` =
  „Sat Nov 14…“ a porovnání s textovým datem selže.
- Hybrid řádně: `customer_agreements.hybrid_assistant_caps`
  (jsonb `{dimenze:{assistantId:qty}}`), endpoint
  `PATCH /agreements/:id/hybrid-caps`. Platí sdílený pool i strop;
  přesah stropu se neúčtuje a pauzuje se jen daný asistent.
  Bez stropů = dosavadní sdílené chování (zpětně kompatibilní).
- Vapi call-time (oficiální docs.vapi.ai/server-url/events a
  /calls/call-features): `assistant-request` má odpovědět do 7,5 s
  `{assistantId}` nebo `{error}` (error se přehraje a hovor končí).
  Implementace `server/pricing/call-authorization.ts` – jen čtení
  + audit, fail-closed. Funguje jen u čísel s dynamickým
  přiřazením asistenta (bez pevného assistantId) – jinak zprávu
  Vapi nikdy nepošle. Ukončení běžícího hovoru: GET /call + POST
  `monitor.controlUrl {"type":"end-call"}` (`stopActiveCall`),
  jen jako admin endpoint – **není** to automatický mid-call cut-off.
- Rekonsiliace: `GET /admin/pricing/reconciliation` (totals,
  byStatus, records; provider sloupec je na
  `provider_cost_records.provider`, reference `external_ref`).
  Reconcile endpoint bere `usageEventId` v URL a tělo
  `{actualAmount, actualCurrency, fxRate?}`.
- Readiness endpoint (`/admin/pricing/readiness`): sekce zvlášť
  v oddělených tenant transakcích – společná by po chybě
  (schema_migrations je pro rboard_app nedostupná) otrávila zbytek.
  Stav migrací se odvozuje z `information_schema.tables`.
- Preflight: `scripts/commercial-preflight.sh` (jen čte; `--db`,
  `--require 034`). Produkce ověřena read-only 2026-12-14:
  migrace po 030, žádné pricing tabulky, čistá cesta pro 031–034.
  Balíček kroků: `docs/RBOARD_PRODUCTION_PREFLIGHT.md`. Rollback
  pod 031 kódem není bezpečný bez obnovy ze zálohy – neslibovat.
- Testy fáze 2: `tests/production-readiness.test.ts` (34).
  Produkce nedotčena; nasazení vyžaduje samostatnou autorizaci.

## Fáze 3 – integrace do main (2026-12-14)

- Lokální `main` = fast-forward na `e2a7173` (přes `eb964f0`, `beeaf62`);
  bezpečnostní tag `pre-phase3-main-4350ade` na origin. `origin/main`
  zůstává `4350ade` – push záměrně zadržen, protože Vercel projekt je
  napojený na GitHub s produkční větví `main` a push by nasadil nový
  frontend před Dell backendem (detail `docs/RBOARD_PHASE3_INTEGRATION.md`).
- Validace na `main`: oba typechecky, build, plná sada **513/513** (PG15).
- PG15 migrace 031–034: čistá instalace i upgrade 030→034 s daty OK;
  legacy řádky zachovány s cenovými sloupci NULL; migrace 031 seeduje
  jen plánovací komponentu `vapi-voice-default`. Žádné down-migrace.
- Produkce na Dellu beze změny: migrace po 030, `.env` 600,
  `RBOARD_RUN_MIGRATIONS=true` (nový image migrace aplikuje při startu –
  záloha před deployem je povinná), Funnel obě mapování nedotčena
  (`:10000`→8081, `:443`→5555).
- Nasazení (Dell + Vercel + produkční migrace) vyžaduje samostatnou
  deployment autorizaci podle checklistu v
  `docs/RBOARD_PHASE3_INTEGRATION.md` §6 – doporučené pořadí:
  Dell přes `scripts/deploy.sh` → ověření → teprve pak push `main`.

## Fáze 4 – nasazení Dell backendu (2026-12-14, hotovo)

- Dell backend nasazen z lokálního `main` (`583cf50` + forward-fix
  `4bd8778`); migrace 031–034 aplikovány při startu API (produkce
  předtím na 030). Vercel/`origin/main` nedotčeny (stále `4350ade`).
- **`scripts/deploy.sh` kontrola přes `https://$DOMAIN/healthz` v této
  topologii nesedí** – doména bez portu míří na funnel `:443` → jinou
  službu (5555) a vrací 502 i na zdravém starém image. Správná kontrola
  je loopback `:8081` nebo funnel `:10000`. Skript proto nasazení
  rollbackne; dokončení je ruční dle preflight §5 (build + recreate
  api/worker + ověření přes `:8081`/`:10000`). Proxy se při recreate
  api na chvíli ztratí upstream (DNS okno) a sám se vzpamatuje.
- **Produkční nález a oprava (`4bd8778`):** u klienta s aktivní dohodou
  a legacy rozpočtem se included minuty účtovaly legacy sazbou –
  rozpočtový engine při efektivní ceně 0 padal na `client_budget_rates`
  a komerční ledger účtoval legacy částku. Oprava: příznak
  `commercialPriced` (jen s dohodou) – jednotková cena je vždy efektivní
  komerční cena vč. 0; rozpočtový strop/pauza dál platí. Kryje regresní
  test v `tests/production-readiness.test.ts`; celá sada 514/514.
  Testy s `budgetCzk=0` bug neviděly (větev bez limitu).
- Smoke na dedikovaném `TEST CLIENT VAPI` prošel po opravě (included
  0 Kč, overage, prepaid, hard limit + 409 reaktivace, subscription
  paid 1×, pauza/resume vč. vzdálené synchronizace, portál bez
  provider nákladů, tenant izolace 403). Úklid: subscription zrušena,
  dohoda expirována (SQL, jen test klient), tarify archived, zůstatek
  test klienta vrácen na 0,00 přes adjustment debit. Zůstatek před
  nasazením i po úklidu 0,00; reální klienti v DB nejsou (jen test).
- `.env.test-client` obsahuje zastaralá ID test klienta (před rekreací
  2026-12-14) – autoritativní je DB (`45445db1…`, asistent `7981eef6…`).
  Heslo test uživatele bylo restaurováno z `.env.test-client` (hash).
- `prod-smoke.py` proti `:10000`: 42/43 (jediný FAIL = HTTP→HTTPS
  redirect sonda, ve Funnel topologii předexistující). Report:
  `artifacts/deploy/smoke-20261214T201308Z.md`.
- Stav: **DELL BACKEND DEPLOYED WITH RESTRICTIONS** – platební brána
  `none` (charge `due`, ne `paid`, mimo prepaid), pre-call jen při
  dynamickém přiřazení asistenta, Vercel frontend záměrně nenasažen.
