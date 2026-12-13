# Stav produktu – rTech 1.0

> Ověřeno k 8. 12. 2026 proti aktuálnímu repozitáři a běžící databázi.
> Každé tvrzení níže odpovídá kódu, migraci nebo testu, který v repozitáři
> existuje. Co je jen záznam v registru funkcí, je označené jako
> **nezaimplementované**, i když se o něm dá v administraci přepnout.

Legenda stavu:

| Značka | Význam |
| --- | --- |
| **Hotovo** | Kód, API, UI i testy existují a jsou ověřené. |
| **Částečně** | Funguje jádro, ale chybí část (obvykle UI, filtry nebo integrace). |
| **Chybí** | Záznam v registru je, kód ne. Přepínač v adminu nic nespustí. |
| **Simulováno** | Data vznikají ručně nebo ukázkově, ne z reálného poskytovatele. |
| **Reálná integrace** | Volá se skutečné externí API. |
| **Ověřeno proti realitě** | Integrace byla ověřená skutečným provozem, ne jen testy. |

---

## 1. Přehled modulů

| Modul | Stav | Poznámka |
| --- | --- | --- |
| rBoard (administrace) | Hotovo | Klienti, asistenti, rozpočty, sazby, faktury, audit, notifikace, funkce, SMS a WhatsApp simulátor. |
| Klientský portál | Hotovo | 16 stránek, read-only vůči rozpočtu a sazbám. |
| Activity Center | Hotovo | Seznam, filtry, stránkování, detail, přepis, nahrávka přes proxy. |
| Feature Management | Hotovo | Tři nezávislé stavy, centrální registr, audit změn. |
| Rozpočty a post-budget | Hotovo | Integer haléře, pozastavení asistenta u Vapi (outbox). |
| Sazebník a ceny | Hotovo | Globální + klientské override, prodejní vs. nákupní cena. |
| Vapi ingestion (webhook) | Hotovo, **neověřeno reálným provozem** | Podpis, idempotence, přepis, nahrávka. Nikdy nedorazil reálný webhook. |
| Vapi pauza/obnovení asistenta | Hotovo, **neověřeno reálným provozem** | `PATCH /phone-number/:id`, outbox s ověřením. |
| Fakturace | Částečně | Datový model a přehled ano; generování měsíčních faktur je stub. |
| Analytika (admin přehledy) | Částečně | KPI a měsíční řady z reálných dat; samostatná analytická sekce chybí. |
| SMS | **Hotovo v simulaci** | Tabulky, události, interní rozhraní poskytovatele, simulátor, portál i admin. Žádná reálná brána. |
| WhatsApp | **Hotovo v simulaci** | Konverzace, zprávy, události, interní rozhraní poskytovatele, simulátor, portál i admin. Žádná reálná brána. |
| Odchozí hovory | **Hotovo v simulaci** | Vlastní tabulka, deterministický simulátor, klientský formulář, admin simulátor, Activity Center. Žádné reálné volání. |
| Automatizace | Chybí | Jen registr funkcí. Worker má stuby. |
| Integrační simulátor | **Částečně** | Admin simulátory pro SMS, WhatsApp a odchozí hovory. Pro Vapi (příchozí) chybí. |
| Notifikace e-mailem | Chybí | Worker `notifications.email` jen loguje. |
| Redis | Připraveno, nevyužito | Běží v compose, kód ho nečte. |

---

## 2. rBoard (administrace)

**Hotovo.**

- Přehled (`GET /api/admin/overview`): počty klientů, hovorů, čerpání, fronta.
- Klienti: seznam s filtry, vytvoření, úprava, archivace, smazání
  (`server/routes/admin.ts`).
- Detail klienta: kontaktní údaje, asistenti, rozpočet, faktury, funkce, audit.
- Asistenti: seznam, vytvoření, úprava, přiřazení klientovi, stav
  (`assistants.status`), stav u poskytovatele (`assistant_remote_status`).
- Rozpočty: výchozí hodnoty (`app_meta`), per-client rozpočet, dobíjení kreditu,
  historie čerpání z `usage_events`.
- Sazebník: globální sazby a klientské override (`budget_rates`,
  `client_budget_rates`), nákupní i prodejní cena – jen pro administrátora.
- Faktury: přehled, označení jako zaplacené (`POST /invoices/:id/pay`).
- Notifikace: seznam, označení přečtení.
- Audit: `audit_log` s filtrem, včetně změn funkcí (`client.feature_toggled`).
- Odchozí hovory: admin simulátor `/admin/outbound` – filtry klient, asistent,
  stav a datum, vytvoření simulace se scénářem, posun životního cyklu,
  zrušení, opakování a časová osa událostí. Oddělený od klientského portálu.
- Feature Management: viz oddíl 5.

- Automatizace: `/admin/automatizace` – konfigurace pěti workflowů, ruční
  podnět a detail spuštění s časovou osou.
- Termíny: `/admin/rezervace` – výběr dne a slotu, založení, potvrzení,
  zrušení a přesun.
- CRM fronta: `/admin/crm` – přiřazení, stav, priorita, historie a ruční
  podnět k handoffu.

**Omezení:** chybí hromadné operace a export.

---

## 3. Klientský portál

**Hotovo.** Stránky v `src/pages/`:

| Stránka | Routa | Data |
| --- | --- | --- |
| Přehled | `/portal` | `GET /api/portal/overview` |
| Asistenti | `/portal/asistenti` | `GET /api/portal/assistants` |
| Detail asistenta | `/portal/asistent/:id` | `GET /api/portal/assistants/:id` |
| Hovory | `/portal/hovory` | `GET /api/portal/calls` |
| Spotřeba | `/portal/spotreba` | `GET /api/portal/usage` |
| Rozpočet | `/portal/rozpocet` | `GET /api/portal/budget` (jen čtení) |
| Fakturace | `/portal/fakturace` | `GET /api/portal/billing` |
| Notifikace | `/portal/notifikace` | `GET /api/portal/notifications` |
| Nastavení | `/portal/nastaveni` | `PATCH /api/portal/settings` |
| Aktivita | `/portal/aktivita` | `GET /api/portal/activity` (podmíněno funkcí) |
| Detail interakce | `/portal/aktivita/:id` | `GET /api/portal/activity/:id` |
| SMS | `/portal/sms` | `GET /api/portal/sms`, `POST /api/portal/sms`, `POST /api/portal/sms/:id/retry` |
| WhatsApp | `/portal/whatsapp` | `GET /api/portal/whatsapp/conversations`, detail, založení, změna stavu, označení přečtení, odeslání a opakování |
| Odchozí hovory | `/portal/outbound` | `GET/POST /api/portal/outbound-calls`, detail, `cancel`, `retry` (podmíněno funkcí) |
| Rezervace | `/portal/rezervace` | `GET /api/portal/appointments/slots`, `GET/POST /api/portal/appointments`, `cancel`, `reschedule` (podmíněno funkcí, `Idempotency-Key`) |
| Požadavky | `/portal/pozadavky` | `GET /api/portal/handoffs` (jen čtení, bez interních polí) |

Vlastnosti, které testy hlídají (`tests/portal-security.test.ts`,
`tests/portal-pages.test.ts`):

- portál nikdy neposílá nákupní cenu, marži ani `usage_events.metadata`,
- žádné `SELECT *` nad `clients`/`assistants`/`usage_events`/`invoices`,
- rozpočet je jen ke čtení (zápisové metody vrací 404),
- stránkování validuje vstup (`?page=abc` → 400, ne 500),
- portál nikdy neposílá přiřazení handoffu, `version`, kontaktní telefon
  ani interní historii (`tests/scheduling.test.ts`),
- klient bez zapnuté funkce dostane 403, ne prázdný seznam.

---

## 4. Activity Center

**Hotovo.**

Backend (`server/routes/portal.ts`):

- `GET /api/portal/activity` – filtry `period` (7d/30d/90d/all), `assistant`,
  `outcome`, `direction`, `q`; stránkování `page`/`limit` (1–100).
- `GET /api/portal/activity/:id` – detail; cizí ID → 404, vypnutá funkce → 403.
- `GET /api/portal/activity/:id/recording` – server-side proxy. Při každém
  požadavku znovu ověří vlastnictví, funkci `call_recordings` a existenci.
  Do klienta jde jen `/api/portal/activity/<id>/recording`, nikdy URL
  poskytovatele.

Data: pohled `client_activity` (migrace 012 + 015 + 022 + 025) sjednocuje kanály
`call`, `sms`, `whatsapp` a `outbound`. WhatsApp přidává **jeden řádek na konverzaci**
(poslední zpráva jako preview, stav konverzace jako badge), ne na jednotlivou
zprávu – jinak by seznam zahltily stovky bublin z jednoho chatu. Detail si
načte celé vlákno zvlášť (`whatsapp.messages`).

UI: seznam se stavem načítání, prázdným stavem, chybou s „Zkusit znovu“,
filtry a stránkováním; detail s průběhem hovoru, strukturovaným přepisem
(zprávy v pořadí s rolemi a časováním), fallbackem na prostý text a nahrávkou.
WhatsApp detail má navíc simulovaný banner, KPI a celé vlákno s označením
„Simulováno“ u každé zprávy.

Oprávnění jsou tři nezávislá: `activity_center`, `call_transcripts`,
`call_recordings`. Prázdná Activity Center zůstává dostupná. WhatsApp
konverzace se v seznamu i detailu objeví jen tehdy, když má klient
`whatsappAccess` (jinak se řádek skryje a cizí/vypnuté ID vrací 404).

Odchozí hovory přidávají **jeden řádek na logickou interakci**, ne na každý
přechod stavu. Řádek nese příjemce, asistenta, účel, délku a štítek
„Simulováno“; detail má časovou osu událostí. Příchozí `call`, SMS i WhatsApp
zůstávají beze změny a příznak `simulated` se u nich nenastavuje.

**Omezení:** hledání je jen podle telefonního čísla, ne v přepisu ani v textu
zpráv.

---

## 5. Feature Management

**Hotovo.** Migrace 013.

- Registr `premium_features` (10 funkcí) + zapnutí `client_features`.
- Tři stavy počítané v SQL (`server/features.ts`, `featureStateSql`):
  - `enabled` – administrátor povolil,
  - `configured` – existuje potřebná konfigurace (`internal` vždy true,
    `vapi` aktivní asistent s `external_id`, `sms`/`whatsapp` aktivní
    produkční služba, `none`/`NULL` false),
  - `operational` = `enabled && implemented && configured`.
- API ptá se na `operational`, ne na `enabled`. Vypnutý přepínač bez
  konfigurace data nepustí.
- Administrace: `GET/PATCH /api/admin/clients/:id/features[/:key]`, změna
  v auditu. Klient měnit nemůže (403 – ověřeno testem i curlem).
- Vysvětlení stavu (`explain`) říká, proč funkce nejede.

**Důležité:** `implemented = true` dnes znamená, že kód kanálu existuje: `sms`
a `whatsapp` jsou hotové v simulaci. U funkcí označených `implemented = false`
(odchozí hovory, automatizace, pokročilá analytika) je stav „zapnuto“ jen
povolení do budoucna. Nic se nespustí.

---

## 6. Rozpočty, ceny a fakturace

**Rozpočty: hotovo.** Peníze v celých haléřích (`server/money.ts`), half-up
zaokrouhlení shodné s `numeric(12,2)`. `budget_rates` (globální) a
`client_budget_rates` (override) – při založení klienta se sazby zkopírují,
takže změna globální sazby nemění cenu existujícího klienta. Post-budget:
`calls` nad limit se počítají zvlášť a asistent se pozastaví přes outbox
(`assistant_remote_state`), nikdy „naoko“.

**Fakturace: částečně.** Tabulky `invoices` a `payments` existují, přehled a
označení zaplacení funguje. Měsíční generování faktur je stub
(`billing.generate_monthly` jen loguje). Žádné platební brány.

---

## 7. Vapi ingestion

**Hotovo v kódu, neověřeno reálným provozem.**

- `POST /api/webhooks/vapi` (`server/routes/webhooks.ts`), raw body, ověření
  podpisu před parsováním.
- Podpora obou dokumentovaných režimů (`server/vapi-webhook.ts`): HMAC-SHA256
  nad `{timestamp}.{raw body}` (`x-timestamp`/`x-signature`) a statický token
  (`X-Vapi-Secret` / `Authorization: Bearer`). Bez konfigurace 503, nikdy
  fail-open. Replay okno 5 min (`VAPI_WEBHOOK_TOLERANCE_MS`).
- Idempotence `webhook_deliveries` (`UNIQUE (provider, external_id)`), klíč
  `{call.id}:{type}:{timestamp}`.
- Klient se určuje **jen** z `assistants.external_id`. Neznámý asistent →
  `ignored`, nekonzistentní vazba → `failed`.
- `calls.external_id` UNIQUE → jeden hovor = jeden řádek; pozdější událost
  jen doplní (`COALESCE`).
- Přepis: text i strukturované zprávy, pozdní webhook doplní.
- Nahrávka: ukládá se jen stabilní `recording_ref`, presigned URL se scrubují.
- Selhání → úloha `vapi.ingest_webhook` ve frontě.

**Neověřeno:** nikdy nedorazil skutečný webhook z Vapi. Všechny vzorky byly
poslané ručně podepsaným `curl`/skriptem. Proxy nahrávky nebyla nikdy volaná
proti reálnému úložišti Vapi.

---

## 8. SMS, WhatsApp, odchozí hovory, automatizace, analytika

| Funkce | Stav | Co existuje |
| --- | --- | --- |
| SMS | **Hotovo v simulaci** | `sms_messages` + `sms_message_events`, interní rozhraní `SmsProvider`, deterministický `SimulatorProvider`, portál (historie, odeslání, opakování) a admin simulátor (odchozí, příchozí, selhání, čekání). `implemented=true`, ale `configured=false`, dokud neexistuje aktivní **produkční** služba `kind='sms'`. |
| WhatsApp | **Hotovo v simulaci** | `whatsapp_conversations` + `whatsapp_messages` + `whatsapp_message_events`, interní rozhraní `WhatsappProvider`, deterministický `SimulatorProvider`, portál (vlákna, odeslání, opakování, příjem, stav, nepřečtené) a admin simulátor. `implemented=true`, ale `configured=false`, dokud neexistuje aktivní **produkční** služba `kind='whatsapp'`. |
| Odchozí hovory | **Hotovo v simulaci** | `outbound_calls` + `outbound_call_events`. Stavy `queued…cancelled`, čtyři scénáře (`completed`, `answered`, `no_answer`, `busy`, `failed`), deterministický posun po jednom kroku, zrušení a opakování s ID zachovaným. Portál (vytvoření, plánování, detail, historie, zrušení, opakování) a admin simulátor (filtry klient/asistent/stav/datum, scénář, posun, zrušení, opakování). Simulace nevytváří `usage_events`, takže nehýbe rozpočtem. `calls` zůstává jen pro hovory hlášené poskytovatelem; propojení `outbound_calls.call_id` je v 2C vždy `NULL`. |
| Automatizace | **Hotovo v simulaci (2D, Stage 4)** | Engine nad `automation_runs` + `automation_run_steps`: trigger ze hovoru, potvrzeného termínu i ruční podnět, dedupe, retry, cancel, detail s časovou osou. Připravená workflow jsou všechna: A (SMS), B (WhatsApp), E (naplánovaný odchozí hovor), C (rezervace termínů) a D (interní CRM handoff). Simulace nevytváří `usage_events` a neposílá nic ven. Worker má pořád stuby `usage.recompute_limits`, `notifications.email`, `billing.generate_monthly`. |
| Analytika | **Částečně** | Admin `overview` a měsíční řady z reálných dat; portálový přehled bez nákladů a marže. Samostatná sekce „Analytika“ ani `advanced_analytics` nejsou. |

`SMS_PROVIDER_API_KEY` a `WHATSAPP_ACCESS_TOKEN` jsou v `.env.example`
připravené, ale kód je nikde nečte. SMS i WhatsApp proto běží jen v simulaci:
demo klient (`clients.data_origin='mock'`) v neprodukčním prostředí. Simulace je
samostatný stav (`FeatureState.simulation`), nikdy se nevydává za `configured`
ani `operational` a v produkci se nezapne (`isProduction()`).

WhatsApp má vlastní datový model, ne řádek v `sms_messages`: konverzace
s jedním kontaktem (`UNIQUE (client_id, contact_phone)`), její životní cyklus
`open|pending|closed`, počet nepřečtených a historie stavů zpráv. Proto má
i vlastní endpointy a vlastní admin obrazovku. Simulátor je deterministický:
stejný vstup dá stejné ID i výsledek, scénář se předává explicitně
(`delivered|sent|read|failed|pending`), nikdy se neodhaduje z textu.

**Stav 2D (Stage 3 hotová):** engine umí tři workflow – A SMS po nedovolaném
hovoru, B WhatsApp follow-up a E naplánovaný odchozí hovor. Každé spuštění má
jeden `dedupe_key`, jeden výstup s klíčem `auto:<run_id>:…` a jeden záznam
v Activity Center. B používá stávající `startConversation` a odmítne zapsat do
provozního vlákna (`conversation_not_simulated`); E používá `createOutboundCall`
a termín drží na `automation_runs.run_at`, takže požadavek vzniká až při
provedení jako `queued`. Vypnutá funkce, vypnuté workflow, chybějící číslo
nebo cizí asistent znamenají `skipped` s jasným důvodem, nikdy tichý úspěch.
Celá Fáze 2D zůstává jen simulace: `configured` i `operational` jsou `false`,
žádné `usage_events`, žádné reálné volání ani zpráva.

**Stav 2D (Stage 4 hotová):** C (rezervace termínů) a D (interní CRM handoff)
jsou hotové v simulaci. Termíny mají vlastní tabulky, mřížku podle otevírací
doby, částečný unikát proti dvojí rezervaci, idempotentní přesun a historii.
Handoff má povolené přechody, historii a optimistické zamykání přes `version`.
Admin obrazovky `/admin/rezervace` a `/admin/crm`, klientské
`/portal/rezervace` a `/portal/pozadavky`. Klient vidí jen souhrn a stav;
přiřazení, verze ani interní historie se do portálu neposílají. Žádný externí
kalendář ani CRM se nevolá, reálná integrace zůstává ve Fázi 8.

---

## 9. Simulovaná data a reálné integrace

**Reálné integrace:** pouze Vapi (`server/vapi.ts` – `PATCH /phone-number/:id`,
`GET /phone-number/:id`). Odchozí hovory žádnou reálnou integraci nemají –
`outbound_calls` je čistě simulační tabulka bez volání poskytovatele. Volá se jen když je `VAPI_API_KEY` nastavený; jinak
`not_configured`. Ani tato integrace nebyla ověřená skutečným hovorem.

**Simulovaná data:** demo seed (`server/seed.ts`, `data_origin='mock'`) –
klienti, asistenti, hovory, faktury, SMS a WhatsApp konverzace a odchozí
hovory. Demo se v produkci nikdy nespouští (`RBOARD_SEED_DEMO` se v produkci ignoruje).
`data_origin` rozlišuje `production`/`mock`, takže se demo nepočítá jako
konfigurace funkce. U zpráv a konverzací nesou `simulated` příznak zvlášť
(`data_origin = 'mock'` nebo `simulation_scenario IS NOT NULL`) a UI je vždy
označí „Simulováno“ – i v auditní stopě (`whatsapp.*_simulated`).

**Nic externího v produkci neběží.** Žádné odchozí hovory, SMS ani WhatsApp.

---

## 10. Aktuální omezení

1. Vapi ingestion je ověřený jen testy a ručními vzorky, ne reálným provozem.
2. Fakturace negeneruje měsíční faktury (stub).
3. SMS, WhatsApp i odchozí hovory jsou hotové jen v simulaci – chybí reálná
   brána, produkční credentials a u zpráv webhook pro doruženky. Automatizace
   nejsou implementované.
4. Simulátor existuje pro SMS, WhatsApp a odchozí hovory; Vapi simulátor nemá
   vlastní UI (vzorky se posílají skriptem).
5. Odchozí hovory nikdy nevolají poskytovatele. Chybí obousměrné propojení se
   skutečným hovorem (`outbound_calls.call_id` zůstává `NULL`) i plánovací
   worker, který by hovor v reálném čase odeslal.
6. Redis běží, ale kód ho nepoužívá (fronta je v PostgreSQL).
7. E-mailové notifikace nefungují (worker jen loguje).
8. Hledání v Activity Center je jen podle čísla, ne v přepisu ani textu zpráv.
9. Analytika nemá samostatnou sekci ani export.
10. Worker musí běžet jako samostatný proces (`RBOARD_WORKER_ENABLED`), jinak
   se opakování webhooků a synchronizace asistentů neprovedou.
11. Demo data v dev databázi se po čistém clusteru musí znovu naseedovat.
12. WhatsApp neumí šablonové zprávy mimo 24hodinové okno, média ani skupiny –
    to patří až do reálné integrace (Fáze 8).
