# Fáze 2C – dokončení (Stage 4)

> Formální uzávěrka podfáze 2C „Odchozí hovory v simulaci“.
> Ověřeno 8. 12. 2026 proti aktuálnímu repozitáři, běžící databázi a reálnému
> prohlížeči. **Nic nebylo nasazeno, nic není commitnuté a neexistuje žádné
> reálné volání ani připojení produkčního API.**

Legenda: **Hotovo** = kód, API, UI i testy existují a jsou ověřené.
**Simulace** = chování běží nad ukázkovými daty bez poskytovatele.

---

## 1. Co je hotové

| Oblast | Stav | Důkaz |
| --- | --- | --- |
| Datový model (`outbound_calls`, `outbound_call_events`) | Hotovo | migrace `025_outbound_calls.sql` |
| Deterministický simulátor | Hotovo | `server/outbound-calls.ts`, `SimulatorProvider` |
| Klientské API (seznam, vytvoření, detail, zrušení, opakování) | Hotovo | `server/routes/portal.ts` |
| Administrátorské API (filtry, scénáře, posun, audit) | Hotovo | `server/routes/admin.ts` |
| Klientské UI (`/portal/outbound`) | Hotovo | `src/pages/portal-outbound.tsx` |
| Admin simulátor (`/admin/outbound`) | Hotovo | `src/pages/admin-outbound.tsx` |
| Activity Center (jeden řádek na interakci) | Hotovo | pohled `client_activity`, `src/pages/portal-activity*.tsx` |
| Oprávnění a izolace tenantů | Hotovo | `server/features.ts`, `tests/db-isolation.test.ts` |
| Reálné volání hovoru | **Není součástí 2C** | `call_id` je vždy `NULL`, `resolveOutboundCallProvider(false)` → `null` |

## 2. Databázové migrace

- `025_outbound_calls.sql` – tabulky `outbound_calls` a `outbound_call_events`,
  indexy (idempotence, `provider_call_id`, `call_id`, seznam, fronta),
  RLS politiky, granty včetně `USAGE` na sekvenci událostí.
- Pohled `client_activity` rozšířený o kanál `outbound`; `security_invoker`
  zůstává zapnutý. Řádek `calls` se vynechá, pokud k němu existuje požadavek
  (`call_id`), takže se interakce nikdy nezdvojí.
- Registr funkcí: `outbound_calls` má `implemented = true`,
  `integration = 'outbound'`; rozšířený povolený seznam integrací.
- Ověřeno na prázdné databázi: **25/25 migrací** prošlo, druhý běh hlásí
  „žádné migrace k aplikaci“ (idempotence).
- Integrita v ostrých datech: 0 osiřelých událostí, 0 neshod `client_id`,
  0 duplicit v Activity Center, 0 hovorů bez první události, 0 neplatných
  stavů, 0 simulací bez `mock` původu, `call_id` u všech řádků `NULL`.

## 3. API

| Endpoint | Ochrana | Chování |
| --- | --- | --- |
| `GET /api/portal/outbound-calls` | `requireClient` + `outboundCallsAccess` | filtry stav/hledání, stránkování 1–100 |
| `POST /api/portal/outbound-calls` | totéž | validace čísla (6–18 číslic), účel 3–500, plánování, idempotency klíč |
| `GET /api/portal/outbound-calls/:id` | totéž | cizí ID → 404, detail s historií |
| `POST /api/portal/outbound-calls/:id/cancel` | totéž | jen z nestartovaných stavů, jinak 409 `not_cancellable` |
| `POST /api/portal/outbound-calls/:id/retry` | totéž | jen `no_answer`/`busy`/`failed`, max. 3 pokusy, stejné ID |
| `GET /api/admin/outbound-calls` | `requireAdmin` + simulace | filtry klient/asistent/stav/hledání/datumy, vrací klienty i asistenty |
| `POST /api/admin/outbound-calls` | totéž | scénář `completed/answered/no_answer/busy/failed`, audit |
| `POST /api/admin/outbound-calls/:id/{advance,cancel,retry}` | totéž | jeden krok, audit, 409 při prohraném souběhu |

Přechod stavu je podmíněný `UPDATE … WHERE status = …`. Událost vznikne jen
tehdy, když update skutečně zabral – jinak API vrátí 409 (`stays`,
`not_cancellable`, `not_retryable`, `terminal`) a nikdy falešné 200.

## 4. UI

**Klientský portál `/portal/outbound`:** seznam s filtrem stavu a hledáním,
formulář (asistent, telefon, nepovinné jméno, účel, volitelné plánování),
detail s časovou osou, zrušení s potvrzením, opakování u nezvednutého hovoru,
stálé upozornění „Simulační režim“ a štítek „Simulováno“ u každého záznamu.
Načítání, prázdný stav i chyba s „Zkusit znovu“.

**Admin simulátor `/admin/outbound`:** filtry klient, asistent, stav, hledání
a datum od/do; vytvoření simulace s explicitním scénářem; posun po jednom
kroku; zrušení i opakování; historie událostí; banner „Simulátor, ne provoz“.
Oddělený od klientského portálu.

**Aktivita:** kanál „Odchozí hovor“, příjemce, asistent, účel, délka, štítek
„Simulováno“, detail s časovou osou a odkazem na simulaci. Jeden řádek na
logickou interakci – ověřeno i po průchodu celým životním cyklem.

**Responzivita (opraveno v Stage 4):**

- Do 1440 px se postranní formulář postaví **pod** seznam (`.oc-form-layout`).
  Šest sloupců v 639 px sloupci dřív ořízlo účel na „Sta g…“ a ucpalo tlačítko
  Detail; sedm sloupců v adminu schovalo Detail úplně.
- Tabulka má `min-width` a menší vnitřní odsazení. Na 1365 px se vejde celá
  (`1045/1045 px`, sloupce 166–295 px), Detail je celý vidět.
- Na 390 px se tabulka posouvá uvnitř `.table-wrap`, stránka sama nikdy
  nepřeteče.

## 5. Activity Center

- Kanály `call`, `sms`, `whatsapp` zůstávají beze změny; `simulated` se plní
  jen pro `outbound`.
- Příchozí Vapi hovory: 3 890 řádků, počet i obsah odpovídá stavu před 2C.
- WhatsApp: jedno vlákno = jeden řádek, počet nezměněn.
- SMS: modul je hotový v simulaci, demo data aktuálně žádnou zprávu nemají
  (`sms_messages = 0`); testy modulu i Activity Center pro SMS procházejí.
- Duplicity: 0 (kontrola přes `GROUP BY id HAVING count(*) > 1`).

## 6. Bezpečnost a izolace tenantů

- Nepřihlášený → 401; klient na admin routě → 403; cizí ID → 404.
- Vypnutá funkce zavře i přímé API, ne jen menu (`403 feature_disabled`).
- Simulace jen pro demo klienta (`data_origin='mock'`) v neprodukčním
  prostředí se zapnutou funkcí a bez produkční hlasové služby. Produkční
  klient dostane 403 i v admin simulátoru.
- Portálové DTO neobsahuje `provider`, `provider_call_id`,
  `simulation_scenario`, `data_origin`, `idempotency_key`, `requested_by`
  ani `business_phone` – ověřeno živým voláním API i testem.
- RLS: tenant nevidí cizí `outbound_calls` ani `outbound_call_events` a UPDATE
  cizího řádku zasáhne 0 řádků (3 nové DB testy).
- Simulaci nejde z klienta přepnout ani z ní udělat reálný hovor.

## 7. Rozpočet a spotřeba

- Simulovaný hovor **nevytváří** `usage_events`: žádná billable spotřeba,
  žádný pohyb rozpočtu.
- Živá kontrola: před během 165 událostí / 8 961,83 Kč, po dokončení celého
  životního cyklu stejné hodnoty. `calls` zůstává nedotčené.
- Testy: „simulovaný hovor nevytvoří jedinou billable usage událost“,
  „simulace nikdy neudělá funkci configured ani operational“.

## 8. Testy, typecheck a build

| Kontrola | Výsledek |
| --- | --- |
| `tests/outbound-calls.test.ts` | 42 pass / 0 fail |
| `tests/db-isolation.test.ts` | 8 pass / 0 fail (3 nové pro odchozí hovory) |
| `tests/activity-center.test.ts` | 24 pass / 0 fail |
| `tests/sms.test.ts` / `whatsapp.test.ts` / `vapi-ingestion.test.ts` | 15 / 25 / 23 pass, 0 fail |
| Celá sada (`bun test --preload ./tests/setup.ts`) | **330 pass / 0 fail**, 1 390 expect() |
| `tsc -p tsconfig.node.json` | čisté |
| `tsc -p tsconfig.app.json` | čisté |
| `tsc -p tsconfig.test.json` | čisté |
| `bun run build` | úspěšný (jen varování o velikosti chunku) |

## 9. Browser QA

Skripty: `artifacts/qa/phase-2c-stage-3/qa.mjs` (1440 + 390) a
`qa-1365.mjs` (1365). Oba procházejí reálný prohlížeč, ne jen DOM.

- **1440 px:** klientský portál, admin simulátor i Activity Center bez
  horizontálního přesahu; vytvoření, validace, detail, zrušení s potvrzením,
  opakování, filtry, posun i historie prošly.
- **390 px:** bez přesahu stránky, tabulka se posouvá uvnitř karty, detail
  i modal v pořádku.
- **1365 px:** tabulka se vejde bez posouvání (klient 1045 px, admin 1045 px),
  sloupce 65–295 px, tlačítko Detail celé vidět, modal bez přesahu.
- Screenshoty: celkem 28 v `artifacts/qa/phase-2c-stage-3/` – 22 z `qa.mjs`,
  3 z 1365 px (`*-1365.png`) a 3 regresní (`*-regression.png`).
- Konzolové chyby: jen očekávané 401 na `/login` před přihlášením.

## 10. Známá omezení

1. **Žádné reálné volání.** `outbound_calls.call_id` je vždy `NULL`, chybí
   adaptér poskytovatele, plánovací worker i webhook pro potvrzení hovoru.
2. Stav hovoru se posouvá **ručně** (admin) nebo krokem v simulaci; v produkci
   by ho řídil poskytovatel.
3. Na 390 px se tabulka posouvá vodorovně – stejný vzor jako ostatní tabulky
   v aplikaci. Stránka sama nepřeteče.
4. Simulace je dostupná jen demo klientovi v neprodukčním prostředí.
5. Historie událostí je bez stránkování (u stovek událostí by chtěla limit).

## 11. Explicitní potvrzení

- **Nebylo provedeno žádné reálné volání** – žádný hovor neopustil aplikaci,
  žádný telefon nezvonil.
- **Nebylo připojeno žádné produkční API** – Vapi ani jiný poskytovatel
  hovorů; simulátor neprovádí síťové volání (hlídá test).
- **Nic nebylo nasazeno** – žádný deploy, žádný commit, žádná změna
  produkčního prostředí ani credentials.
- Fáze 2D nebyla zahájena.
