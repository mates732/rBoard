# Klientský portál – plán implementace

Stav: **návrh k odsouhlasení.** Nic z tohoto dokumentu není implementované.
Datum: 2026-12-07, navazuje na dokončení admin sprintu (132 testů zelených).

---

## 1. Co dnes existuje

Portál není na zelené louce. Backend i část UI už fungují a jsou ověřené
přes HTTP proti běžícímu dev serveru:

| Vrstva | Hotovo | Soubor |
| --- | --- | --- |
| `requireClient` (401/403) | ano | `server/auth.ts:124` |
| `withTenant` + RLS (`app.client_id`) | ano | `server/db.ts:41` |
| `/api/portal/overview` | ano | `server/routes/portal.ts:20` |
| `/api/portal/calls` (stránkování) | ano | `server/routes/portal.ts:106` |
| `/api/portal/usage` | ano | `server/routes/portal.ts:126` |
| `/api/portal/billing` | ano | `server/routes/portal.ts:159` |
| `/api/portal/assistants/:id` | ano | `server/routes/portal.ts:178` |
| `PATCH /api/portal/settings` (jen kontakt) | ano | `server/routes/portal.ts:199` |
| `POST /api/portal/notifications/:id/read` | ano | `server/routes/portal.ts:244` |
| `/api/portal/budget` (rozpočet + sazby + historie) | ano | `server/routes/portal.ts:271` |
| UI: Přehled, Hovory, Spotřeba, Fakturace, Nastavení, detail asistenta | ano | `src/pages/portal.tsx` |
| Oddělení admin/portal v routingu i navigaci | ano | `src/App.tsx:56`, `src/components/ui.tsx:35` |

**Ověřeno dnes přes HTTP** (klientské session, port 3000):

- Admin endpointy vrací klientovi `403` (`/api/admin/clients`, `budget-rates`,
  `budget-defaults`, `usage`).
- `client_id` v query stringu se ignoruje – vždy se použije session.
- Cizí asistent jiného klienta → `404`; seznam hovorů obsahuje jen vlastní
  `client_id`.
- Změna rozpočtu nebo sazeb z portálu není možná (endpoint neexistuje / `403`).

Závěr: **základ portálu je hotový.** Milník tedy není „postavit portál“, ale
„dokončit a zabezpečit portál“.

---

## 2. Nalezené mezery (tohle je vlastní náplň milníku)

### M1 – Únik nákladů poskytovatele (bezpečnostní, priorita 1) — **OPRAVENO**

`GET /api/portal/overview` i `GET /api/portal/usage` vrací `series`
z `monthlySeries()`. Ten pro každý měsíc posílá `costCzk` a `revenueCzk`.
Ověřeno živě na klientské session:

```
{"month":"2026-07","usageCzk":3016,"revenueCzk":9916,"costCzk":19}
```

`costCzk` je nákupní cena u Vapi, `revenueCzk` je marže + spotřeba. Klient
je vidět nesmí. UI je nepoužívá (`TrendChart` bere jen `calls`/`minutes`), jde
tedy čistě o únik v API odpovědi.

**Náprava (hotovo 2026-12-07):** nová funkce `clientMonthlySeries()` v
`server/metrics.ts` vrací typ `ClientMonthlyPoint` bez `costCzk` a
`revenueCzk` a dotazem nesahá na `invoices` ani `operating_costs`. Admin
`monthlySeries()` zůstává beze změny. Ověřeno testy i živě na klientské
session: v odpovědi není ani klíč, ani hodnota.

### M2 – `SELECT *` v portálu (obrana do hloubky) — **OPRAVENO**

Portál posílá celé řádky tam, kde stačí veřejný výřez:

- `overview.client` obsahuje `notes` (interní poznámky administrátora –
  v datech je „Klient od 2024. Preferuje komunikaci e-mailem.“),
  `data_origin`, `overage_rate_czk`.
- `overview.assistants` obsahuje `config` (surová konfigurace Vapi).
- `usage.events` obsahuje `metadata` (volný JSON, může obsahovat cokoli
  interního) a `data_origin`.
- `billing.invoices` obsahuje `items`; aktuálně jen veřejné položky, ale tvar
  není nijak garantovaný.

Dnes to není únik tajemství, ale je to křehké: každý nový interní sloupec se
automaticky objeví v portálu. **Náprava (hotovo):** explicitní seznamy sloupců
(`CLIENT_COLUMNS`, `ASSISTANT_COLUMNS`) a DTO (`toClientDto`, `toAssistantDto`)
v `server/routes/portal.ts`. Detail asistenta v UI už neslibuje „Konfiguraci“ –
ukazuje jen název, číslo a poskytovatele. Admin API se nemění.

### M3 – Notifikace: `read_at` je globální

`POST /api/portal/notifications/:id/read` nastaví `read_at` na řádku. Ten je
jeden pro všechny uživatele klienta, takže až klient dostane druhý účet
(např. recepce + majitel), přečtení jedním zmizí druhému.

**Náprava:** buď potvrdit, že jeden účet na klienta je záměr (a napsat to do
`AGENTS.md`), nebo přidat `notification_reads(user_id, notification_id)`.
Doporučuji druhé řešení odložit – dnes má každý klient právě jednoho uživatele
(`users` má unikátní e-mail, ale víc řádků na `client_id` možné je). Do té doby
stačí stav zdokumentovat. **Rozhodnutí k odsouhlasení.**

### M4 – `?page=abc` shodí požadavek na 500 — **OPRAVENO**

Ověřeno: `GET /api/portal/calls?page=abc` → `500`, `detail: invalid input syntax
for type bigint: "NaN"`. **Náprava (hotovo):** `parsePage()` ověří vstup ještě
před dotazem; nečíselná, nulová, záporná i desetinná hodnota vrací
`400 { error, field: "page" }`. Dotaz do DB se vůbec nepošle.

### M5 – Rozpočet v portálu není v UI

`/api/portal/budget` funguje a vrací přesně to, co zadání chce (rozpočet,
vyčerpáno, zbývá, procenta, nad rozpočet, historie, sazby se `source`).
Ale `src/pages/portal.tsx` ho **nikde nepoužívá** – v souboru není ani jeden
výskyt `portal/budget`. Klient se k rozpočtu nedostane.

**Náprava:** nová stránka „Rozpočet“ v portálu (viz §4).

### M6 – Chybí stránka se seznamem asistentů

Existuje jen `PortalAssistant` (detail podle `:id`) a seznam na Přehledu.
Samostatná stránka „Asistenti“ se stavem, číslem a odkazem do Vapi chybí.
Zároveň: `assistants.dashboard_url` je interní odkaz do Vapi – klientovi se
dnes neposílá a **posílat by se neměl** (je to náš nástroj, ne jeho).

### M7 – Chybí oddělená stránka notifikací

Notifikace jsou jen dlaždice na Přehledu (posledních 5). Žádné „přečíst
všechno“, žádná historie.

### M8 – Chybí testy portálu

Portál má dnes **2 nepřímé zmínky** v testech (`assistants.test.ts`,
`reliability.test.ts`) a nulovou přímou sadu. Pro endpointy, které drží
tenantskou izolaci, je to nejslabší místo projektu. To je hlavní důvod, proč
milník vůbec dělat.

---

## 3. Co portál NESMÍ umět (návrhové mantinely)

Tohle je součást zadání a musí být vynucené, ne jen „UI to nenabízí“:

1. **Žádný zápis do rozpočtu ani sazeb.** Portál nemá `PATCH /budget`,
   `PATCH /rates`. RLS to drží i kdyby: `clients` má `WITH CHECK (app_is_admin())`,
   `client_budget_rates` taky. Ověřeno živě (`PATCH /api/portal/budget` → 404).
2. **Žádné `client_id` z požadavku.** Vše ze session (`ctxOf`). Query param
   se ignoruje – ověřeno.
3. **Žádné náklady, marže, interní poznámky, globální sazebník, cizí data.**
   Sazby klient vidí jen svoje (`clientRates`), se `source: global|override`.
   To je jeho cena, ne náš nákup – v pořádku.
4. **Žádná změna asistenta.** Klient dnes může jen číst. `assistants` má
   `WITH CHECK (app_is_admin() OR client_id = app_client_id())`, takže
   teoreticky by mohl zapsat; proto **portál nesmí mít žádný write endpoint
   nad asistenty** a test to musí hlídat (pokus o `PATCH` → 404).
5. **Oddělené UI.** Admin routy jsou pod `/admin/*`, portál pod `/portal/*`,
   v `App.tsx` se vzájemně přesměrovávají podle role. Nové stránky musí
   zůstat v tomto vzoru, ne `if (admin)` uvnitř komponenty.

---

## 4. Navržená struktura stránek

Držím stávající vzor (jedna routa = jedna exportovaná komponenta, `useApi`,
`Card`/`Kpi`/`PageHead` z `src/components/ui.tsx`). Nic nového nevymýšlím.

| Routa | Komponenta | Obsah | Stav |
| --- | --- | --- | --- |
| `/portal` | `PortalDashboard` (existuje) | KPI, trend hovorů, limity, poslední hovory, notifikace, **nově dlaždice rozpočtu** | doplnit |
| `/portal/asistenti` | `PortalAssistants` (nová) | seznam asistentů: jméno, číslo, stav, tento měsíc minuty; odkaz na detail | nová |
| `/portal/asistenti/:id` | `PortalAssistant` (existuje, přesunout) | detail + poslední hovory | přesunout |
| `/portal/hovory` | `PortalCalls` (existuje) | stránkovaný seznam | ponechat |
| `/portal/spotreba` | `PortalUsage` (existuje) | spotřeba po službách, limity, záznamy | ponechat |
| `/portal/rozpocet` | `PortalBudget` (nová) | rozpočet, vyčerpáno, zbývá, %, nad rozpočet, historie, sazby | **nová, jádro milníku** |
| `/portal/notifikace` | `PortalNotifications` (nová) | seznam, filtr nepřečtených, „označit vše“ | nová |
| `/portal/fakturace` | `PortalBilling` (existuje) | faktury, platby | ponechat |
| `/portal/nastaveni` | `PortalSettings` (existuje) | jen kontaktní údaje | ponechat |

Navigace (`src/components/ui.tsx`, `portalNav`): Přehled · Asistenti · Hovory ·
Spotřeba · **Rozpočet** · Notifikace (s počtem nepřečtených) · Fakturace ·
Nastavení. Osm položek je na hranici – pokud bude přeplněná, Notifikace půjdou
do zvonku v hlavičce a zůstane 7.

`PortalBudget` znovupoužije vizuál z adminu: dvousegmentový pruh
(`.budget-track*`), metriky a mini-historii (`.budget-history*`) z `src/index.css`.
Liší se jen tím, že je **read-only** – žádný posuvník, žádný přepínač. Místo
ovládacích prvků věta „Rozpočet a sazby nastavuje váš správce rBoardu.“

---

## 5. API – co chybí a co se mění

### Změny existujících (žádné nové chování, jen utěsnění)

| Endpoint | Změna |
| --- | --- |
| `GET /portal/overview` | `series` bez `costCzk`/`revenueCzk`; `client` jako DTO (bez `notes`, `data_origin`); `assistants` bez `config`; přidat `budget` (stejný tvar jako `/portal/budget.budget`) |
| `GET /portal/usage` | `series` bez nákladů; `events` bez `metadata`/`data_origin` (nebo jen `metadata.direction`), explicitní sloupce |
| `GET /portal/calls` | validace `page` → `400` místo `500` |
| `GET /portal/billing` | `invoices` bez `client_id`; `items` normalizovat na `{label, quantity, unitPrice, amount}` |
| `GET /portal/assistants/:id` | explicitní sloupce (bez `config`, `dashboard_url`, `external_id`?) |

**`external_id` (Vapi Assistant ID):** klient ho nepotřebuje a je to náš
integrační údaj. Doporučuji ho z portálu **vysunout**. Telefonní číslo a název
stačí. *Rozhodnutí k odsouhlasení.*

### Nové endpointy

| Endpoint | Účel |
| --- | --- |
| `GET /portal/assistants` | seznam (dnes je jen na overview) – stránka Asistenti |
| `GET /portal/notifications` | seznam s `?unread=1`, `?limit=` |
| `POST /portal/notifications/read-all` | označit vše přečtené |
| `GET /portal/assistant-options` | **ne** – klient asistenty nezakládá |

Žádné `PATCH`/`POST` nad rozpočtem, sazbami ani asistenty. To je záměr, ne
opomenutí, a patří do testů jako negativní případ.

### Databázové změny

**Nutné: žádné.** Všechna data pro portál už v tabulkách jsou:

- rozpočet → `clients.monthly_budget_czk`, `post_budget_enabled`, `budget_period`
- čerpání → `usage_events.budget_amount_czk` / `post_budget_amount_czk`
- sazby → `client_budget_rates` (RLS už pouští `client_id = app_client_id()`)
- historie → agregace `usage_events` podle `budget_period`
- notifikace → `notifications` s `audience='client'`

**Volitelné (jen pokud se odsouhlasí M3):** `notification_reads`. Odkládám.

**Nevytvářet:** žádný pohled „pro portál“, který by míchal náklady – to by
byl stejný problém jako M1 na jiném místě.

---

## 6. Bezpečnost – co ověřit testy

Každý bod = jeden test v nové sadě `tests/portal.test.ts`. Vzorec je stejný
jako v `assistants.test.ts`: dva izolovaní klienti, přihlášení přes skutečné
`/api/auth/login`, úklid v `afterEach`.

| # | Test | Očekávání |
| --- | --- | --- |
| S1 | nepřihlášený na všechny `/api/portal/*` | `401` |
| S2 | admin session na `/api/portal/overview` | `403` (requireClient) |
| S3 | klient A čte B: `overview`, `calls`, `usage`, `budget`, `billing`, `assistants/:id` | jen vlastní data / `404` u cizího ID |
| S4 | `?client_id=B` u všech GET | ignorováno, vrací A |
| S5 | odpovědi portálu neobsahují `costCzk`, `revenueCzk`, `cost_czk` | žádný výskyt v JSON – **hotovo, 17 testů** |
| S6 | odpovědi neobsahují `notes`, `data_origin` u klienta | žádný výskyt |
| S7 | `PATCH/POST/DELETE` na `/portal/budget`, `/rates`, `/assistants/:id` | `404` |
| S8 | klient nemění rozpočet ani přes admin endpoint | `403` |
| S9 | notifikace: A nevidí B, `audience='admin'` nevidí | filtr |
| S10 | `POST /notifications/:id/read` cizí ID | `404`, řádek beze změny |
| S11 | `?page=abc` | `400`, ne `500` |
| S12 | rozpočet: čísla sedí na `budgetProfile` (haléře, žádné floaty) | přesná shoda |
| S13 | sazby v portálu = klientovy snapshoty, ne globální | `source` + hodnota |
| S14 | po změně globální sazby se portál klienta nezmění | stejná čísla |
| S15 | RLS: dotaz bez `app.client_id` nevrátí nic | prázdno / chyba |

S15 je pojistka na úrovni DB, ne aplikace – ověří se přímým dotazem pod
`rboard_app`, ne přes HTTP.

---

## 7. Pořadí implementace

Postupně, každý krok zelený před dalším. Odhad 6 kroků.

1. **Utěsnění API (M1, M2, M4).** `monthlySeries` varianta pro portál, DTO
   místo `SELECT *`, validace `page`. Bez UI změn. Testy S5, S6, S11.
2. **Testovací základ portálu.** `tests/portal.test.ts` s fixtures (dva
   klienti, asistent, usage, notifikace, faktura), testy S1–S4, S7–S10, S15.
   Tohle je nejcennější krok – zamyká izolaci dřív, než přibude UI.
3. **`GET /portal/assistants` + `GET /portal/notifications` +
   `read-all`.** Testy k nim.
4. **Stránka Rozpočet (M5).** `PortalBudget`, read-only, znovupoužití
   `.budget-track*`. Testy S12–S14 (data), UI ověřit jen na úrovni HTTP/bundle.
5. **Stránky Asistenti a Notifikace (M6, M7).** Navigace, badge s počtem.
6. **Doladění.** Dlaždice rozpočtu na Přehledu, `AGENTS.md`, finální běh
   celé sady + build + typecheck.

**Co záměrně neudělám:** nebudu předělávat admin UI, `withTenant`, RLS politiky
ani stávající portálové endpointy nad rámec utěsnění. Nepřidám správu uživatelů
klienta, exporty ani platby – to jsou jiné milníky.

---

## 8. Rozhodnutí (potvrzeno 2026-12-07)

1. **`external_id` (Vapi Assistant ID) se v portálu nezobrazuje.** Klient
   dostane název, telefonní číslo a stav. `external_id`, `dashboard_url`
   a `config` zůstávají jen v admin API.
2. **Jeden přihlašovací účet na klienta.** `notifications.read_at` tedy
   zůstává na řádku a žádná tabulka `notification_reads` se nepřidává.
   Do `AGENTS.md` patří věta, že víc účtů na klienta by tohle pravidlo
   rozbilo – aby na to někdo v budoucnu narazil vědomě.
3. **Notifikace mají vlastní stránku** `/portal/notifikace` s položkou
   v navigaci a počtem nepřečtených. Žádný zvonek v hlavičce.

Tím jsou všechna tři otevřená rozhodnutí uzavřená a plán je připravený
k implementaci. Kód jsem zatím neměnil – čeká se na pokyn začít.
