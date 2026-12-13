# Fáze 2D – automatizace: audit a návrh architektury (Stage 0)

> **Stav: k posouzení. Nic z tohoto dokumentu není implementované.**
> Návrh vychází z auditu repozitáře ze 8. 12. 2026 (25 migrací, 21 testovacích
> souborů, 330 testů). Žádná migrace nebyla aplikovaná, žádný kód se nezměnil,
> nic se nenasadilo ani necommitlo a neproběhlo žádné síťové volání.

Tento dokument je podklad pro schválení Fáze 2D. Popisuje, co v repozitáři už
existuje a dá se znovu použít, jak má automation engine vypadat, jaký datový
model potřebuje, jak funguje trigger a životní cyklus spuštění a v jakých
krocích se to bude implementovat. Implementace začne až po schválení.

---

## 0. Shrnutí pro rozhodnutí

1. **Postavíme pět konkrétních workflow, ne obecnou platformu.** Definice
   triggerů a kroků budou v kódu (`server/automations/registry.ts`). Data budou
   jen konfigurace klienta, spuštění, kroky, termíny a CRM handoffy. Žádný
   vizuální builder, žádný DSL, žádné skriptování.
2. **Engine = tabulka spuštění + dávkové vyzvednutí `FOR UPDATE SKIP LOCKED`.**
   Stejný princip, jaký už používá fronta `jobs`; žádná nová stavová služba,
   žádný Redis.
3. **Activity Center nedostane pátý kanál.** Automatizace vytváří skutečné
   zprávy a hovory přes existující služby, takže se do Activity Center dostanou
   právě jednou jako `sms`, `whatsapp` nebo `outbound`. Spuštění automatu mají
   vlastní historii na stránce Automatizace. Kdyby se přidal kanál `automation`,
   každá interakce by byla v seznamu dvakrát.
4. **2D je výhradně simulační.** V produkci se workflow nespustí ani s
   nakončenou konfigurací. Do registru funkcí proto přibude `simulation_only`,
   aby `operational` nikdy nelhalo o připravenosti do provozu.
5. **Retry nemůže zdvojit zprávu, termín ani hovor.** Klíč idempotence
   downstream služby se odvozuje z ID spuštění, ne z času ani z počitadla.
6. **Sedm nových tabulek ve dvou migracích** (026 engine, 027 termíny + CRM),
   plus sloupec v registru funkcí. Podrobnosti v části 3.
7. **Klientská konfigurace je v 2D jen pro čtení.** Workflow zapíná a nastavuje
   administrátor; klient vidí stav a historii a sám si může jen požádat
   o termín, zrušit ho nebo přesunout. Rozšíření na samoobslužné nastavení je
   samostatné rozhodnutí (část 11).

### Mapa požadavků na návrh

| Požadavek ze zadání | Kde je v návrhu |
| --- | --- |
| Automation definitions | Registry v kódu, část 2.2 |
| Client-specific configuration | `client_automations`, část 3.1 |
| Trigger definitions | `TriggerType` + registry, část 3.5 a 4.1 |
| Trigger conditions | `conditions` + kód, část 4.2 |
| Execution records / steps / status | `automation_runs`, `automation_run_steps` |
| Retry policies | `max_attempts`, backoff, část 4.4 |
| Scheduling | `run_at`, část 4.3 |
| Cancellation | přechod stavu + endpoint, část 4.5 |
| Idempotency | `dedupe_key` + klíče downstream, část 4.6 |
| Execution history | kroky spuštění, část 4.7 |
| Failure reporting | `last_error`, notifikace, část 4.8 |
| Audit events | `audit_log` + kroky, část 7.5 |

---

## 1. Audit stávajícího stavu

### 1.1 Co už existuje a použijeme to

| Vrstva | Soubor | Co z toho plyne |
| --- | --- | --- |
| SMS služba | `server/sms.ts` | `sendSms()` validuje číslo i text, založí zprávu idempotentně přes `ON CONFLICT (client_id, idempotency_key)`, zapíše historii a vrátí DTO. Automatizace ji může volat přímo. |
| WhatsApp služba | `server/whatsapp.ts` | `startConversation()` založí/otevře vlákno a odešle první zprávu; idempotence je na úrovni zprávy. Vhodné pro follow-up. |
| Odchozí hovory | `server/outbound-calls.ts` | `createOutboundCall()` umí `scheduled_for`, scénář simulátoru a idempotentní zápis. Automatizace jen předá data. |
| Activity Center | `db/migrations/025_outbound_calls.sql` | Pohled `client_activity` sjednocuje `call`, `sms`, `whatsapp`, `outbound`. Nový kanál není potřeba. |
| Fronta | `server/queue.ts`, `server/worker.ts` | Osvědčený claim `FOR UPDATE SKIP LOCKED`, exponenciální backoff a heartbeat. Použijeme vzor, ne tabulku `jobs` (důvod v 2.3). |
| Feature registry | `server/features.ts`, migrace 013 | `enabled` / `configured` / `operational` / `simulation` je přesně slovník, který zadání žádá. Rozšíříme ho, neobejdeme. |
| RLS a role | migrace 001–025 | Tenant čte jen svoje, admin vše, worker používá `authPool`. Nové tabulky musí mít stejný vzor. |
| Audit | `audit_log` | Admin akce (změna konfigurace, ruční spuštění, zrušení, přiřazení) se zapisují sem. Systémové kroky patří do historie spuštění. |
| Peníze | `server/money.ts`, `server/budget.ts` | Nedotčené. Automatizace v simulaci nesmí volat `recordUsage()`. |
| Testovací základ | `tests/helpers.ts`, `tests/db-isolation.test.ts` | Izolovaná `rboard_test`, klient na test, RLS testy jako vzor. |

Klíčové rozhraní, které budeme znovu používat (bez kopírování logiky):

```ts
sendSms(q, { clientId, assistantId, from, to, body,
             idempotencyKey, simulated: true, actor: "system" })

startConversation(q, { clientId, assistantId, contactPhone, contactName,
                       body, idempotencyKey, simulated: true, actor: "system" })

createOutboundCall(q, { clientId, assistantId, recipientPhone, contactName,
                        purpose, scheduledFor, scenario, idempotencyKey,
                        simulated: true, actor: "system" })
```

### 1.2 Co chybí

- **Žádný event bus ani outbox.** Doménové změny (nedovolaný hovor, potvrzený
  termín) nikdo neohlásí. Řešíme čtením append-only zdrojů (část 4.1).
- **Žádný plánovač doménových úloh.** `jobs` umí `run_at`, ale nemá tenant RLS
  ani historii viditelnou klientovi. Pro spuštění automatu potřebujeme vlastní
  stav.
- **Žádné termíny ani CRM handoffy.** Chybí tabulky i služby.
- **`actor` v TypeScriptu nezná `system`.** Databáze ho u všech tří kanálů
  povoluje (`CHECK actor IN ('system','client','admin')`), ale
  `SendSmsInput`, `StartConversationInput` a `CreateOutboundCallInput` mají jen
  `client | admin`. Rozšíření typu je nutné a je to jediná změna v existujících
  službách.
- **Rozlišení odesílatele je duplikované.** Portálové routy i odchozí hovory
  znovu řeší „číslo asistenta, jinak číslo klienta“. Automatizace by byla
  čtvrtá kopie; přesuneme to do jednoho helperu.
- **Registr funkcí neumí „jen simulace“.** `implemented = true` dnes znamená
  „kód existuje a smí do provozu“. Pro automation to neplatí.

### 1.3 Nálezy z auditu, které musí návrh řešit

1. **Pravidla simulace jsou na pěti místech.** `smsSimulationAllowed`,
   `whatsappSimulationAllowed`, `outboundCallsSimulationAllowed`,
   `featureStates()` a SQL v `server/auth.ts` opakují stejnou podmínku
   (neprodukční prostředí, `data_origin='mock'`, zapnuto, implementováno,
   chybí produkční konfigurace). Přidat páté workflow tímto způsobem znamená
   pátou kopii. V 2D je sjednotíme do jednoho predikátu.
2. **`enabledFeatures()` není nikde volané.** Menu řeší session SQL v
   `server/auth.ts`. Funkce zůstává jako druhá, rozejitá definice. Buď ji
   použijeme jako jediný zdroj, nebo odstraníme; nenecháme ji jako mrtvý kód.
3. **`calls` nemá `created_at`.** Má `started_at` a od migrace 012 `updated_at`.
   Pro skenování použijeme `updated_at` s překryvem a dedupe klíčem; jinak by
   hovor importovaný později mohl zapadnout.
4. **Worker je v preview vypnutý** (`RBOARD_WORKER_ENABLED=false`). Automatizace
   proto nesmí být závislá jen na workeru. Engine dostane synchronní „drain“
   volaný z administrace a v neprodukčním prostředí i lehký in-process ticker.
5. **`scheduled_for` u odchozích hovorů nemá dispatcher.** Fáze 2C ho jen
   ukládá. Workflow E proto zakládá požadavek; posun stavu zůstává ruční nebo
   simulační, stejně jako dnes.
6. **Portál nesmí používat `SELECT *`.** Platí i pro nové endpointy: jmenovité
   sloupce a DTO. Týká se hlavně `context`, `last_error` a interních ID.
7. **Activity Center dnes nefiltruje SMS podle funkce** (na rozdíl od WhatsApp
   a odchozích hovorů). Není to chyba pro 2D, ale při přidávání automatických
   SMS nesmíme na tuto skutečnost zapomenout v testech viditelnosti.

---

## 2. Architektura

### 2.1 Tok dat

```mermaid
flowchart LR
  subgraph Zdroje
    C[calls<br/>outcome=missed/answered]
    O[outbound_call_events<br/>no_answer/busy/failed]
    A[appointment_events<br/>confirmed]
    M[ruční podnět<br/>admin/klient]
  end

  subgraph Engine
    S[trigger scan<br/>dedupe_key]
    R[(automation_runs)]
    D[drain due runs<br/>SKIP LOCKED]
    X[workflow steps]
  end

  subgraph Existující služby
    SMS[sendSms]
    WA[startConversation]
    CALL[createOutboundCall]
    APPT[appointments]
    CRM[crm handoffs]
  end

  C --> S
  O --> S
  A --> S
  M --> S
  S -->|podmínky splněny| R
  R --> D
  D --> X
  X --> SMS
  X --> WA
  X --> CALL
  X --> APPT
  X --> CRM
  SMS --> AC[client_activity]
  WA --> AC
  CALL --> AC
```

Engine nikdy nekomunikuje s poskytovatelem. Volá jen interní služby, které už
dnes rozhodují o simulaci a zapisují historii. Tím zůstává jediná
implementace odesílání i jediný zdroj pravdy o interakcích.

### 2.2 Komponenty

| Soubor (návrh) | Odpovědnost |
| --- | --- |
| `server/automations/registry.ts` | Definice pěti workflow: klíč, název, povolené triggery, konfigurační schéma (zod), podmínky, kroky. Jediné místo, kde se workflow rozšiřuje. |
| `server/automations/triggers.ts` | Skenování append-only zdrojů, výpočet `dedupe_key`, založení spuštění. Umí i ruční podnět. |
| `server/automations/engine.ts` | Plánování (`run_at`), claim, provádění kroků, retry, cancel, skip, drain. Nezná konkrétní kanály; dostane definici workflow. |
| `server/automations.ts` | Veřejné API enginu pro routy: seznam/skupina spuštění, detail, cancel, retry, run-now, DTO. |
| `server/appointments.ts` | Termíny: volné sloty z konfigurace, vytvoření, potvrzení, zrušení, přesun, historie. Používá ho portál, admin i workflow. |
| `server/crm-handoffs.ts` | CRM handoff: vznik, přiřazení, stav, historie. Žádné externí CRM. |
| `server/contact-points.ts` | Jeden helper „číslo asistenta, jinak číslo klienta“ pro SMS, WhatsApp, hovory i automatizace. |
| `src/pages/admin-automations.tsx` | Administrace workflow a spuštění. |
| `src/pages/portal-automations.tsx` | Klientský přehled stavu a historie (bez interních detailů). |

Workflow definice je datově malá:

```ts
type WorkflowDefinition = {
  key: AutomationKey;                 // sms_followups, …
  triggerTypes: TriggerType[];        // call.missed, manual, …
  configSchema: ZodType;              // validace při uložení
  matches(ctx: TriggerContext): boolean;
  plan(ctx: TriggerContext, cfg: AutomationConfig): PlanStep[];
  execute(step, ctx, deps): Promise<StepResult>;
};
```

Žádné uživatelsky definované kroky. Když v budoucnu přibude workflow, přibude
jeden soubor a jeden záznam v registru — ne nová tabulka ani nový engine.

### 2.3 Proč nevzniká obecná workflow platforma

- **Žádný DSL ani JSON s cestou k akcím.** Podmínky jsou pojmenované a
  validované; nejsou to skripty.
- **Žádná tabulka `workflow_definitions`.** Definice je kód, který prochází
  code review a testy. Databáze drží jen to, co je opravdu per klient.
- **Žádná vlastní fronta.** Využíváme claim vzor z `queue.ts`, ale stav
  spuštění zůstává v `automation_runs`, protože ho potřebujeme vidět, filtrovat
  a historizovat po klientech. Kdyby byl v `jobs`, nemohl by mít tenant RLS ani
  klientskou historii.
- **Žádný event bus.** Zdroje jsou append-only tabulky, které už existují.
  Skenování s dedupe klíčem je pro objem rTech (jednotky klientů, tisíce
  interakcí) levnější a jednodušší než nová infrastruktura.
- **Žádný univerzální „condition builder“.** Pět workflow má dohromady sedm
  podmínek; ty patří do kódu.

---

## 3. Datový model

Dvě migrace, každá v transakci a idempotentní jako všechny předchozí:

- **026_automation_engine.sql** – registr funkcí, konfigurace, spuštění, kroky.
- **027_appointments_crm.sql** – termíny, CRM handoffy a jejich historie.

### 3.1 `client_automations` – konfigurace klienta

| Sloupec | Typ | Poznámka |
| --- | --- | --- |
| `id` | uuid PK | `gen_random_uuid()` |
| `client_id` | uuid NOT NULL | FK `clients`, `ON DELETE CASCADE` |
| `workflow_key` | text NOT NULL | FK `premium_features(key)`; API ověří, že jde o kategorii `automation` |
| `enabled` | boolean NOT NULL DEFAULT true | Vypnutí workflow bez odebrání entitlementu |
| `delay_seconds` | integer NOT NULL DEFAULT 0 | 0–604 800 (7 dní); u workflow E offset před hovorem |
| `template` | text | 1–1 000 znaků; nullable u workflow, která zprávu neposílají |
| `assistant_id` | uuid | FK `assistants`, `ON DELETE SET NULL`; volba odesílatele/hlasu |
| `conditions` | jsonb NOT NULL DEFAULT '{}' | Jen známé klíče, validace zod při zápisu |
| `settings` | jsonb NOT NULL DEFAULT '{}' | Workflow-specifická data (business hours, služby, fronta) |
| `max_attempts` | integer NOT NULL DEFAULT 3 | 1–10 |
| `watching_since` | timestamptz NOT NULL DEFAULT now() | Od kdy se mají brát nové podněty; zabrání retroaktivnímu floodu demo dat |
| `last_scan_at` | timestamptz | Optimalizace skenu, ne zdroj pravdy |
| `created_at`, `updated_at` | timestamptz | `updated_at` se nastavuje vždy při zápisu |
| `updated_by` | uuid | FK `users`, `ON DELETE SET NULL` |

`UNIQUE (client_id, workflow_key)`. **`configured` v registru funkcí se odvodí
právě z existence řádku s `enabled = true`.** Žádný uložený „configured“
příznak, žádný přepínač, který by lhal.

### 3.2 `automation_runs` – spuštění

| Sloupec | Typ | Poznámka |
| --- | --- | --- |
| `id` | uuid PK | Zároveň základ downstream idempotency klíčů |
| `client_id` | uuid NOT NULL | FK `clients` |
| `workflow_key` | text NOT NULL | FK `premium_features(key)` |
| `trigger_type` | text NOT NULL | `call.missed`, `call.completed`, `outbound.no_answer`, `appointment.confirmed`, `manual` |
| `dedupe_key` | text NOT NULL | Stabilní identita podnětu, viz 4.6 |
| `status` | text NOT NULL | `scheduled`, `running`, `succeeded`, `failed`, `cancelled`, `skipped` |
| `run_at` | timestamptz NOT NULL DEFAULT now() | Kdy má být spuštění provedeno (delay) |
| `started_at`, `finished_at` | timestamptz | Průběh |
| `attempts` | integer NOT NULL DEFAULT 0 | Počet pokusů |
| `max_attempts` | integer NOT NULL DEFAULT 3 | Kopie z konfigurace v okamžiku vzniku; změna configu neovlivní běžící spuštění |
| `last_error` | text | Naše bezpečná věta, max. 1 000 znaků; nikdy surová odpověď |
| `reason` | text | Proč `skipped`/`cancelled` (např. `feature_disabled`, `condition_not_met`, `too_late`) |
| `source_channel` | text | `call`, `outbound`, `appointment`, `manual` |
| `source_id` | uuid | ID zdrojové interakce; pro pravidlo „jeden follow-up na interakci“ |
| `subject_phone`, `contact_name` | text | Kopie pro výpis a provedení později; vstup se může změnit |
| `context` | jsonb NOT NULL DEFAULT '{}' | Minimální data pro kroky (účel hovoru, služba, vybraný slot); žádný přepis |
| `created_at`, `updated_at` | timestamptz | |

Klíčové constrainty:

```sql
UNIQUE (client_id, workflow_key, dedupe_key);      -- jednou a dost
CREATE INDEX ... ON automation_runs (run_at)
  WHERE status = 'scheduled';                       -- claim
CREATE INDEX ... ON automation_runs (client_id, created_at DESC, id DESC);
CREATE INDEX ... ON automation_runs (client_id, source_channel, source_id);
```

### 3.3 `automation_run_steps` – historie provedení

| Sloupec | Typ | Poznámka |
| --- | --- | --- |
| `id` | bigserial PK | Append-only |
| `run_id` | uuid NOT NULL | FK `automation_runs`, `ON DELETE CASCADE` |
| `client_id` | uuid NOT NULL | Pro RLS |
| `seq` | integer NOT NULL | 1, 2, 3… v rámci spuštění |
| `kind` | text NOT NULL | `trigger`, `condition`, `schedule`, `action`, `result`, `retry`, `cancel`, `skip`, `error` |
| `status` | text NOT NULL | `ok`, `skipped`, `failed` |
| `detail` | text | Naše věta pro UI |
| `output_kind` | text | `sms`, `whatsapp`, `outbound_call`, `appointment`, `crm_handoff` |
| `output_id` | uuid | ID vytvořené interakce |
| `created_at` | timestamptz | |

`UNIQUE (run_id, seq)`. Navíc částečný unikátní index:

```sql
CREATE UNIQUE INDEX ... ON automation_run_steps (client_id, output_kind, output_id)
  WHERE output_id IS NOT NULL;
```

Ten dokazuje, že jedna vytvořená interakce patří nejvýš jednomu spuštění. Zápis
kroku s výstupem proto používá `ON CONFLICT DO NOTHING`: retry může vrátit už
existující záznam a nesmí spadnout na unikátním indexu. Je to zároveň levný důkaz „Activity Center přesně jednou“ na úrovni dat.

### 3.4 `appointments` a `appointment_events`

`appointments`:

- `id`, `client_id`, `assistant_id` (nullable).
- `contact_name`, `contact_phone` (validace stejným normalizérem jako kanály).
- `service` (text, z konfigurace), `starts_at`, `ends_at`, `status`
  (`requested`, `confirmed`, `cancelled`, `completed`, `no_show`).
- `source` (`automation`, `portal`, `admin`), `notes`.
- `rescheduled_from` (uuid, FK na `appointments`), `cancel_reason`.
- `idempotency_key`, `data_origin` (`production`/`mock`), `created_by`.
- `created_at`, `updated_at`.

Constrainty:

```sql
UNIQUE (client_id, idempotency_key);
-- jeden aktivní termín v jednom čase; pro 2D jednomístný demo kalendář
CREATE UNIQUE INDEX ... ON appointments (client_id, starts_at)
  WHERE status IN ('requested', 'confirmed');
```

`appointment_events` je stejný vzor jako `sms_message_events`: `id bigserial`,
`appointment_id`, `client_id`, `status`, `note`, `actor`
(`system|client|admin`), `created_at`. Historie zrušení a přesunů musí být
dohledatelná i po přímé změně řádku.

**Sloty se neukládají.** Počítají se z `settings` (otevírací doba, délka slotu,
horizont) minus aktivní termíny. Žádná tabulka obsazenosti, žádný externí
kalendář.

### 3.5 `crm_handoffs` a `crm_handoff_events`

`crm_handoffs`:

- `id`, `client_id`.
- `contact_name`, `contact_phone`, `summary` (max. 2 000 znaků, náš text).
- `source_channel`, `source_id` (odkaz na hovor/termín, odkud handoff vznikl).
- `status` (`new`, `assigned`, `in_progress`, `closed`).
- `assigned_to` (text; interní jméno, žádný externí uživatel).
- `priority` (`normal`, `high`), `closed_at`.
- `idempotency_key`, `data_origin`, `created_by`, `created_at`, `updated_at`.

`UNIQUE (client_id, idempotency_key)`. Historie v `crm_handoff_events`
(stejný tvar jako výše). Žádná externí CRM integrace, žádné odesílání.

### 3.6 Registr funkcí

- Nový sloupec `premium_features.simulation_only boolean NOT NULL DEFAULT false`.
- Pět klíčů kategorie `automation`:

| Klíč | Workflow | Stav po 2D |
| --- | --- | --- |
| `sms_followups` | A – SMS po nedovolaném hovoru | `implemented = true`, `simulation_only = true` |
| `whatsapp_followups` | B – WhatsApp follow-up | nový klíč, totéž |
| `appointment_booking` | C – termíny | `implemented = true`, `simulation_only = true` |
| `crm_handoffs` | D – interní CRM handoff | nový klíč, `implemented = true`, `simulation_only = true` |
| `scheduled_calls` | E – naplánovaný hovor | nový klíč, totéž |

`crm_integration` zůstává nedotčený a `implemented = false` – je vyhrazený pro
budoucí skutečné napojení na CRM, které 2D nedělá.

`integration` musí být nová hodnota `automation`; rozšíří se uzavřený CHECK
z migrace 025 stejně, jako se to dělalo pro `outbound`. `configured` u těchto
klíčů znamená „existuje zapnutá konfigurace workflow“ (část 3.1).

`operational` se počítá jako
`enabled AND implemented AND configured AND NOT simulation_only`.
Tím je zaručeno, že v produkci žádné workflow není „operational“, dokud
nevznikne skutečná integrace. `simulation` zůstává samostatný příznak
(neprodukční prostředí + demo klient + zapnuto + implementováno); u automation
klíčů se neptá na `configured`, protože i nedokončená konfigurace má být
vidět jako „chybí nastavení“, ne jako nedostupná funkce.

### 3.7 RLS a granty

Vzor z 2C, žádné výjimky:

- `client_automations`: tenant SELECT, zápis jen admin (`app_is_admin()`).
- `automation_runs`, `automation_run_steps`: tenant SELECT a INSERT; UPDATE
  spuštění jen na průběhové sloupce (`status`, `run_at`, `attempts`,
  `started_at`, `finished_at`, `last_error`, `reason`, `updated_at`); kroky jsou
  append-only (žádný UPDATE, žádný DELETE pro aplikaci).
- `appointments`: tenant SELECT/INSERT; tenant UPDATE jen na stav, časy,
  `cancel_reason`, `rescheduled_from`, `updated_at`; admin vše.
- `appointment_events`, `crm_handoff_events`: tenant SELECT/INSERT, append-only.
- `crm_handoffs`: tenant SELECT/INSERT; tenant UPDATE jen stav, přiřazení,
  prioritu, `closed_at`, `updated_at`; admin vše.
- `bigserial` tabulky dostanou `GRANT USAGE, SELECT ON SEQUENCE`.
- `rboard_auth` má plná práva (worker, migrace, servisní zápisy).

Worker poběží každé spuštění **v tenant kontextu** (`withTenant` s rolí
`client`), ne pod `authPool` naslepo. I když worker RLS obcházet umí, nebude to
dělat; chyba v kódu tak nemůže přečíst cizí data. Skenování napříč klienty
použije `authPool` jen pro výběr ID konfigurací, samotné provedení je vždy
tenant-scoped.

---

## 4. Životní cyklus triggeru a spuštění

### 4.1 Trigger definitions a jejich zdroje

| Trigger | Zdroj | Kdy vzniká | `dedupe_key` |
| --- | --- | --- | --- |
| `call.missed` | `calls` | `outcome = 'missed'`, `updated_at` po `watching_since` | `call:<calls.id>` |
| `call.completed` | `calls` | `outcome IN ('answered','transferred')` | `call:<calls.id>` |
| `outbound.no_answer` | `outbound_call_events` | terminální `no_answer`, `busy`, `failed` | `outbound:<outbound_calls.id>` |
| `appointment.confirmed` | `appointment_events` | přechod na `confirmed` | `appointment:<id>:confirmed` |
| `manual` | API | admin/klient výslovně spustí | `manual:<uuid>` |

Skenování je inkrementální: `updated_at`/`created_at` > `last_scan_at`
s překryvem jedné minuty. Překryv může podnět dodat dvakrát, ale unikátní
`(client_id, workflow_key, dedupe_key)` zajistí, že druhé vložení nic neudělá.
`watching_since` při založení konfigurace zabrání tomu, aby se po zapnutí
workflow rozjely follow-upy na všechny historické demo hovory.

Sken má strop (např. 20 podnětů na workflow a průchod), aby jeden velký import
nezablokoval worker. Zbytek dožene další průchod.

### 4.2 Vyhodnocení podmínek

Podmínky se vyhodnocují **dvakrát**:

1. **Při vzniku spuštění** – má smysl zakládat spuštění, které určitě neproběhne?
2. **Při provedení** – mezi naplánováním a provedením mohl administrátor
   vypnout funkci, klient mohl ztratit kanál nebo mohl být termín zrušen.

Společné podmínky:

- workflow je zapnuté (`enabled`) a má konfiguraci;
- `automationAccess()` vrátí `simulation` (v 2D; `live` neexistuje);
- cílový kanál je dostupný (`smsAccess` / `whatsappAccess` /
  `outboundCallsAccess` v režimu `simulation`);
- kontakt má použitelné telefonní číslo;
- zdrojová interakce ještě nemá follow-up (viz 4.6; pravidlo se uplatní, jen
  když je `source_id` vyplněné);
- volitelně klidové hodiny (`quiet_hours`) a maximální počet kontaktů na číslo
  za 24 h.

Pokud podmínka při provedení neplatí, spuštění skončí `skipped` s `reason`
(`feature_disabled`, `channel_unavailable`, `condition_not_met`,
`source_gone`). Není to chyba, neposílá se notifikace.

### 4.3 Stavy a přechody

```mermaid
stateDiagram-v2
  [*] --> scheduled: trigger + delay
  scheduled --> running: claim (SKIP LOCKED)
  scheduled --> cancelled: admin/klient zruší
  running --> succeeded: všechny kroky OK
  running --> skipped: podmínka už neplatí
  running --> scheduled: chyba, zbývá pokus (backoff)
  running --> failed: chyba, pokusy vyčerpány
  failed --> scheduled: ruční retry
  succeeded --> [*]
  cancelled --> [*]
  skipped --> [*]
  failed --> [*]
```

Přechody jsou podmíněné `UPDATE … WHERE status = …`, stejně jako v 2C. Kdo
prohraje souběh, dostane 409, ne falešné 200. Claim:

```sql
WITH next AS (
  SELECT id FROM automation_runs
   WHERE status = 'scheduled' AND run_at <= $1
   ORDER BY run_at, id
   FOR UPDATE SKIP LOCKED
   LIMIT $2
)
UPDATE automation_runs r
   SET status = 'running', started_at = coalesce(started_at, now()),
       attempts = attempts + 1, updated_at = now()
  FROM next WHERE r.id = next.id
RETURNING r.*;
```

`$1` je čas, ne `now()` natvrdo. Testy tak mohou posunout čas bez spánku a
administrace může spustit „co je naplánované“.

### 4.4 Retry politika

- Počet pokusů: `max_attempts` z konfigurace (výchozí 3, max 10).
- Backoff: 30 s, 2 min, 8 min, 32 min… stejný vzorec jako `queue.ts`
  (`30 * 4^(n-1)`).
- Retry zvyšuje `attempts` a vrací stav na `scheduled` s `run_at = now() + odklad`.
- Každý pokus zapíše krok `retry` s naším textem; `last_error` nese poslední
  bezpečnou větu.
- Po vyčerpání: `failed`, krok `error`, admin notifikace (jedna na spuštění,
  ne na pokus).
- Ruční retry je povolen jen u `failed`; nastaví `attempts = 0`, zapíše krok
  `retry` s příznakem `manual`, jinak zachová stejné ID. Downstream idempotence
  zaručí, že už odeslaná zpráva nevznikne podruhé.

### 4.5 Zrušení

- `POST …/runs/:id/cancel` smí jen `scheduled` → `cancelled`, jinak 409
  (`too_late`, `terminal`).
- Zrušení zapíše krok `cancel` s autorem (admin/klient) a důvod.
- Vypnutí funkce nebo konfigurace nemaže naplánovaná spuštění; ta se při
  provedení přeskočí jako `skipped`. Mazání historie by porušilo audit.
- Zrušení termínu neznamená zrušení už naplánované SMS; to je samostatné
  spuštění a má vlastní stav. UI to musí ukázat.

### 4.6 Idempotence a „přesně jednou“

Tři nezávislé vrstvy:

| Vrstva | Klíč | Co brání |
| --- | --- | --- |
| Podnět | `(client_id, workflow_key, dedupe_key)` | Dvojí doručení stejné události (sken + webhook, dva workery). |
| Spuštění | `UPDATE … WHERE status='scheduled'` | Dva workery nesmí provést totéž spuštění. |
| Interakce | `(client_id, idempotency_key)` v cílové službě | Retry nebo dvojí provedení nesmí vytvořit druhou zprávu/hovor/termín. |

Downstream klíč se **odvozuje z ID spuštění**, nikdy z času ani z počitadla
pokusů:

```
auto:<run_id>:sms
auto:<run_id>:whatsapp
auto:<run_id>:call
auto:<run_id>:appointment
auto:<run_id>:handoff
```

Stejné ID spuštění = stejný klíč = cílová služba vrátí existující záznam
s `duplicate: true`. Z toho plyne, že ruční retry i automatický retry jsou
bezpečné a testy to musí dokázat na úrovni počtu řádků, ne jen odpovědi API.

Navíc platí pravidlo **jeden follow-up na zdrojovou interakci**: před
založením spuštění se hledá existující spuštění se stejným `source_id`
v některém z follow-up workflow (`sms_followups`, `whatsapp_followups`) ve stavu
`scheduled`, `running` nebo `succeeded`, případně už existující výstup. Když
něco z toho existuje, nové spuštění se nezaloží. Skončené `skipped`/`cancelled`
bez výstupu neblokuje – nic se neodeslalo. Zabraňuje to tomu, aby klient dostal
SMS i WhatsApp za jeden hovor. Pravidlo je záměrně konzervativní; případné
rozšíření bude vědomé rozhodnutí, ne náhoda.

### 4.7 Historie a výstup

Každé spuštění má číslované kroky (`seq`). Příklad pro workflow A:

| seq | kind | detail | output |
| --- | --- | --- | --- |
| 1 | trigger | „Nedovolaný hovor od +420…“ | – |
| 2 | condition | „SMS kanál dostupný v simulaci.“ | – |
| 3 | schedule | „Odeslání naplánováno za 30 minut.“ | – |
| 4 | action | „Odesílám simulační SMS.“ | `sms` + id |
| 5 | result | „SMS vytvořena (simulace).“ | – |

Detail spuštění v administraci z kroků složí časovou osu a odkazy na vytvořené
interakce. Klientský detail dostane jen bezpečný výřez (stav, čas, kanál,
výsledek), nikdy `last_error` ze serveru ani interní ID, která nejsou potřeba.

### 4.8 Selhání a notifikace

- Selhání kroku nikdy nesmaže už vytvořený výstup; krok `action` a `result`
  jsou oddělené, aby bylo vidět „zpráva vznikla, ale zápis výsledku selhal“.
- Při terminálním `failed` vznikne jedna admin notifikace (`notifications`,
  `audience='admin'`, `severity='warning'`, odkaz na spuštění). Klient dostane
  chybu jen tehdy, když si o spuštění sám požádal (např. rezervace).
- Surová chyba poskytovatele se nikdy neukládá ani nezobrazuje; `last_error` je
  naše věta (`safeAutomationError`), stejně jako `safeSmsError` a spol.
- Detail spuštění je vždy dohledatelný i po vypnutí workflow.

---

## 5. Workflow A–E

### A. Automatický SMS follow-up po nedovolaném hovoru

- **Triggery:** `call.missed` (příchozí hovor s `outcome='missed'`) a
  `outbound.no_answer` (simulovaný odchozí hovor skončil `no_answer`, `busy`
  nebo `failed`).
- **Konfigurace:** `delay_seconds` (výchozí 1 800), `template`, `assistant_id`
  (volitelně), `conditions.quiet_hours`, `max_attempts`.
- **Podmínky:** SMS kanál v simulaci, číslo příjemce, žádný předchozí follow-up
  k této interakci, volitelně mimo klidové hodiny.
- **Kroky:** trigger → podmínky → schedule → `sendSms` →
  `automation_run_steps(output_kind='sms')`.
- **Výsledek:** jeden řádek v `sms_messages`, tedy jeden řádek v Activity
  Centru. Šablona smí obsahovat jen známé placeholdery (`{jmeno}`, `{firma}`,
  `{cas}`); nahrazují se hodnotami z kontextu, nikdy SQL.
- **Selhání:** simulátor umí `failed`; retry podle 4.4, po vyčerpání
  `failed` + admin notifikace.

### B. WhatsApp follow-up

- **Triggery:** `call.completed` (hovor skutečně proběhl) nebo `manual`.
- **Konfigurace:** `delay_seconds` (výchozí 0), `template`, `assistant_id`.
- **Podmínky:** WhatsApp kanál v simulaci, číslo, žádný follow-up k interakci,
  kontakt není v konverzaci uzavřený? (ne – zavřené vlákno se smí znovu otevřít,
  `startConversation` to už umí).
- **Kroky:** `startConversation` s idempotentním klíčem; výstup `whatsapp` +
  ID zprávy; do kroku se uloží i ID konverzace do `detail` (bez textu zprávy).
- **Activity:** WhatsApp je v pohledu po vláknech, takže follow-up aktualizuje
  existující řádek, nebo založí jeden nový. Nikdy nevznikne druhý řádek za
  stejnou zprávu.
- **Rozdíl proti A:** A je reakce na nedovolaný hovor, B na proběhlý hovor
  (poděkování / shrnutí / další krok). Nejsou to dvě verze téhož.

### C. Rezervace termínu

- **Služba:** `server/appointments.ts`, nezávislá na enginu. Používá ji portál,
  admin i workflow.
- **Konfigurace (`settings`):** otevírací hodiny po dnech, délka slotu (30 min),
  služby, minimální předstih, horizont (14 dní), `notify_channel`
  (`sms`/`whatsapp`/`none`).
- **Tok:**
  1. `GET slots` – spočítá volné časy z konfigurace minus aktivní termíny.
  2. `POST appointments` – založí `requested` s idempotentním klíčem; pokud je
     slot obsazen, vrátí 409 `slot_taken` (unikátní index je pojistka).
  3. `confirm` – `requested` → `confirmed`, zapíše událost, odešle jednu
     simulovanou notifikaci zvoleným kanálem.
  4. `cancel` – `requested`/`confirmed` → `cancelled`, událost, volitelně
     notifikace.
  5. `reschedule` – zruší původní (`reason='rescheduled'`) a založí nový termín
     s `rescheduled_from`; jedna notifikace, ne dvě.
- **Engine:** portálová rezervace jde přímo do služby (synchronně), protože
  čekat na frontu u uživatelské akce nedává smysl; historie je
  v `appointment_events`. Workflow C v enginu používá trigger `manual` pro
  ukázkové založení termínu z administrace. Kdyby v budoucnu měl automat
  rezervovat termín z hovoru, přibude pojmenovaný trigger vědomě; z 2D ho
  nevymýšlíme.
- **Activity:** notifikace je jedna SMS/WhatsApp interakce. Termín sám není
  kanálová interakce a do `client_activity` se nepřidává; je na stránce
  Rezervace a v historii spuštění.
- **Žádný externí kalendář.** Žádné ICS, žádné Google/Outlook API.

### D. CRM handoff

- **Služba:** `server/crm-handoffs.ts`.
- **Triggery:** `appointment.confirmed`, `call.completed`, `manual`.
- **Konfigurace:** `settings.queue` (název fronty / výchozí přiřazení),
  `conditions.only_high_priority` (volitelně).
- **Tok:** vznik `crm_handoffs` s kontaktem, shrnutím interakce (max. 2 000
  znaků, bez přepisu), zdrojem a prioritou; stav `new`; přiřazení a přechody
  `assigned → in_progress → closed` zapisují `crm_handoff_events`.
- **Idempotence:** klíč `auto:<run_id>:handoff`; jeden zdroj = jeden handoff.
- **Žádné externí CRM.** Žádné webhooky, žádné odesílání kontaktů.

### E. Naplánovaný odchozí hovor

- **Triggery:** `appointment.confirmed` (připomínka), `manual`.
- **Konfigurace:** `delay_seconds` = offset před termínem (výchozí 86 400),
  `template` = účel hovoru, `assistant_id`.
- **Tok:** vznik spuštění `scheduled` s `run_at = termín - offset`; po provedení
  zavolá `createOutboundCall` s `scheduled_for` a `scenario` (simulace),
  výstup `outbound_call`.
- **Co to neumí:** hovor skutečně uskutečnit. Požadavek zůstane ve stavu
  `scheduled`/`queued` a posouvá se ručně v simulátoru, stejně jako v 2C.
  Dispatcher je součást budoucí integrační fáze, ne 2D.
- **Activity:** jeden řádek `outbound` za požadavek, přesně jako dnes.

---

## 6. Feature Management

### 6.1 Mapování

| Workflow | Funkce | Podmínka `configured` | Kanál navíc |
| --- | --- | --- | --- |
| A | `sms_followups` | zapnutá konfigurace workflow | `sms` v simulaci |
| B | `whatsapp_followups` | zapnutá konfigurace workflow | `whatsapp` v simulaci |
| C | `appointment_booking` | zapnutá konfigurace + platné slot nastavení | `sms`/`whatsapp` jen pro notifikaci |
| D | `crm_handoffs` | zapnutá konfigurace | žádný |
| E | `scheduled_calls` | zapnutá konfigurace | `outbound_calls` v simulaci |

Platí: **zapnutí workflow samo nezapne kanál.** Admin musí mít zapnuté obojí.
UI to musí říct nahlas („workflow je nastavené, ale SMS kanál není dostupný“),
ne tiše nic nedělat.

### 6.2 Stavy, které se neslévají

- **Enabled** – administrátor povolil funkci klientovi (`client_features`).
- **Configured** – existuje zapnutá konfigurace workflow, tedy je co spustit.
- **Operational** – `enabled && implemented && configured && !simulation_only`.
  V 2D je u automation vždy `false`; to je správně, protože engine neumí provoz.
- **Simulation** – neprodukční prostředí + demo klient + zapnuto + implementováno.
  Není to `configured` ani `operational`.

`automationAccess(q, clientId, key)`:

```ts
if (await featureEnabled(...)) return "live";        // v 2D nikdy nenastane
if (await automationSimulationAllowed(...)) return "simulation";
return null;                                          // 403 feature_disabled
```

`featureEnabled` díky `simulation_only` v produkci vždy vrátí `false`, takže
„live“ cesta v 2D neexistuje. Až vznikne skutečná integrace, změní se jeden
příznak a přibude test, ne nová větev v pěti souborech.

### 6.3 Kde se pravidla sjednotí

- Jeden helper `simulationEligible(featureRow, clientOrigin, isProduction)`
  v `server/features.ts`; používají ho všechny `*SimulationAllowed` funkce.
- Jeden SQL fragment pro session (`server/auth.ts`), který řeší i
  `simulation_only`; `enabledFeatures()` se buď napojí na stejný fragment, nebo
  odstraní.
- `featureStates()` přestane mít vlastní hardcoded seznam integrací a použije
  stejný helper.
- Test `feature-registry.test.ts` se rozšíří o automation klíče a o to, že
  `operational` je v simulaci `false` a `simulation` `true`.

---

## 7. Bezpečnost, izolace a účtování

### 7.1 Tenant izolace

- Každý nový řádek nese `client_id`; RLS politiky jsou v části 3.7.
- Portálové endpointy berou `clientId` výhradně ze session, nikdy z těla.
- Admin endpointy smí cizí klienta, ale jen s `requireAdmin`.
- Worker provádí spuštění v `withTenant({ role: 'client', clientId })`, i když
  by mohl použít `authPool`. RLS tak zůstává vynucené i na pozadí.
- Testy: klient A nevidí spuštění, termíny ani handoffy klienta B; UPDATE cizího
  řádku zasáhne 0 řádků; cizí ID v API vrací 404, ne 403 (nevynáší existenci).

### 7.2 Ochrana proti zneužití konfigurace

- `workflow_key` se validuje proti registru a kategorii `automation`; nejde
  vložit libovolný klíč.
- `template` je prostý text s limitem; placeholdery jsou uzavřený seznam.
  Nikdy se neskládá SQL z textu ani z JSON.
- `settings` a `conditions` validuje zod při zápisu i při čtení (defenzivně).
  Neznámé klíče se odmítnou, ne tiše zahodí.
- Maximální délky: template 1 000, summary 2 000, `last_error` 1 000, telefon
  normalizovaný stejně jako u SMS/WhatsApp/hovorů.
- Žádné přepisy ani nahrávky v `context`; jen to, co workflow potřebuje.

### 7.3 Žádná síťová volání

- `server/automations/*` nesmí importovat `fetch`, `http` ani poskytovatele.
- Testy spustí všechny workflow s `globalThis.fetch`, které vyhodí výjimku;
  průchod musí uspět. Tím se dokáže, že engine komunikuje jen s lokálními
  službami.
- Simulace se pozná podle `data_origin='mock'` a `simulation_scenario`, ne podle
  toho, že „to tak nějak vypadá“.

### 7.4 Rozpočet a spotřeba

- Automatizace nikdy nevolá `recordUsage()` ani nezakládá `usage_events`.
- Simulovaná SMS/WhatsApp/hovor jsou už dnes bez billable spotřeby; testy 2C to
  hlídají a 2D přidá stejnou kontrolu po celém průchodu workflow.
- Peníze zůstávají v celých haléřích (`server/money.ts`); 2D na ně nesahá.
- Live kontrola před/po (počet událostí a součet) bude součástí QA, stejně jako
  v 2C.

### 7.5 Audit

Do `audit_log` patří:

- změna konfigurace workflow (`automation.config_changed`),
- ruční spuštění (`automation.run_manual`),
- zrušení spuštění (`automation.run_cancelled`),
- ruční retry (`automation.run_retried`),
- změna termínu administrátorem (`appointment.*`),
- přiřazení/uzavření handoffu (`crm_handoff.*`).

Systémové kroky jdou do `automation_run_steps`; nezapisují se dvakrát do
auditu. Klientské akce (rezervace, zrušení) zapisují `appointment_events`
s aktérem `client`; admin je vidí v detailu.

### 7.6 Co se nikdy neposílá do portálu

`last_error`, `context`, `settings`, `conditions`, `assigned_to` (pokud se
nerozhodne jinak), interní ID zdrojů, `idempotency_key`, `data_origin`
(u zpráv už řešeno `simulated`) a jakékoli údaje o nákladech. Portálové DTO
vypisuje pole jmenovitě, žádné `SELECT *`.

---

## 8. API a UI

### 8.1 Administrace

| Metoda a cesta | Účel |
| --- | --- |
| `GET /api/admin/clients/:id/automations` | Stavy pěti workflow, konfigurace, počty spuštění. |
| `PUT /api/admin/clients/:id/automations/:workflow` | Upsert konfigurace (zod), audit. |
| `GET /api/admin/automation-runs` | Filtr klient/workflow/stav/zdroj, stránkování 1–100. |
| `GET /api/admin/automation-runs/:id` | Kroky, výstupy, odkazy. |
| `POST /api/admin/automation-runs/:id/cancel` | Jen `scheduled`, jinak 409. |
| `POST /api/admin/automation-runs/:id/retry` | Jen `failed`. |
| `POST /api/admin/automation-runs/:id/run-now` | Přeskočí delay, zapíše krok. |
| `POST /api/admin/automations/scan` | Sken + drain (pro demo/QA; v produkci jen worker). |
| `POST /api/admin/automations/trigger` | Ruční podnět pro ukázku. |
| `GET/POST /api/admin/appointments` | Seznam a založení termínu. |
| `POST /api/admin/appointments/:id/{confirm,cancel,reschedule}` | Přechody. |
| `GET /api/admin/appointments/slots` | Volné časy. |
| `GET /api/admin/crm/handoffs` | Fronta. |
| `PATCH /api/admin/crm/handoffs/:id` | Přiřazení, stav, priorita. |

### 8.2 Klientský portál

| Metoda a cesta | Účel |
| --- | --- |
| `GET /api/portal/automations` | Stavy workflow a vlastní spuštění (bez interních polí). |
| `GET /api/portal/automation-runs/:id` | Bezpečný detail časové osy. |
| `GET /api/portal/appointments` | Vlastní termíny. |
| `GET /api/portal/appointments/slots` | Volné časy. |
| `POST /api/portal/appointments` | Žádost o termín (idempotentní). |
| `POST /api/portal/appointments/:id/{cancel,reschedule}` | Zrušení a přesun. |
| `GET /api/portal/crm/handoffs` | Jen pro čtení, pokud bude schváleno (část 11). |

Všechny portálové cesty jsou za `requireClient` a `automationAccess` /
`appointmentAccess`. Vypnutá funkce zavře i přímé API, ne jen menu.

### 8.3 Obrazovky

| Obrazovka | Obsah |
| --- | --- |
| `/admin/automatizace` | Výběr klienta, pět karet workflow se stavem Enabled/Configured/Simulation, konfigurační panel, seznam spuštění s filtry, detail s časovou osou a akcemi. |
| `/admin/rezervace` | Týdenní seznam termínů, žádost, potvrzení, zrušení, přesun, výběr slotu. |
| `/admin/crm` | Fronta handoffů, přiřazení, stav, historie. |
| `/portal/automatizace` | Co je zapnuté, co se stalo; bez interních detailů. |
| `/portal/rezervace` | Žádost o termín, seznam, zrušení, přesun. |

Layout: nové tabulky mají nejvýš pět sloupců, nebo se na užších displejích
zobrazí jako karty. Pro 1365 px se znovu použije `.oc-form-layout` a žádná
tabulka nesmí schovat akci. QA poběží na 1365, 1440 a 390 px stejně jako v 2C.

---

## 9. Testovací strategie

### 9.1 Unit a integrační testy

| Oblast | Co se dokazuje |
| --- | --- |
| Registry a podmínky | Neznámý workflow/klíč se odmítne; chybějící konfigurace = skip, ne pád; placeholdery jen z uzavřeného seznamu. |
| Idempotence podnětu | Dvojí doručení stejného `dedupe_key` založí jedno spuštění; dva workery provedou jedno. |
| Retry | Selhání → `scheduled` s backoffem; po `max_attempts` → `failed`; ruční retry nezaloží druhou zprávu. |
| Cancel | Jen `scheduled`; po claimu 409; zrušené spuštění nikdy neodešle. |
| Scheduling | `run_at` v minulosti se claimuje, v budoucnosti ne; `run-now` zapíše krok. |
| Workflow A | Nedovolaný hovor → čekání → jedna SMS → jeden řádek v Activity; `usage_events` beze změny. |
| Workflow B | Proběhlý hovor → jedno WhatsApp vlákno/zpráva; druhé spuštění nevytvoří druhou zprávu. |
| Workflow C | Sloty respektují otevírací dobu a obsazenost; dvojí rezervace = 409; zrušení a přesun; jedna notifikace. |
| Workflow D | Jeden handoff na zdroj; přiřazení a uzavření zapíše událost; žádné síťové volání. |
| Workflow E | Vznikne `outbound_calls` se `scheduled_for`; `call_id` zůstává NULL; žádný hovor. |
| Activity | Každý vytvořený výstup má právě jeden řádek; žádný nový kanál; `output_id` unikátní napříč spuštěními. |
| Rozpočet | Po průchodu všemi workflow stejný počet a součet `usage_events`; `calls` nedotčené. |
| Bez sítě | Všechny workflow projdou s `fetch`, které vyhazuje. |

### 9.2 Bezpečnost a izolace

Rozšíří se `tests/db-isolation.test.ts`:

- tenant A nevidí `client_automations`, `automation_runs`, `automation_run_steps`,
  `appointments`, `appointment_events`, `crm_handoffs`, `crm_handoff_events`
  tenanta B;
- UPDATE cizího řádku zasáhne 0 řádků;
- klient na admin routě = 403, cizí ID = 404;
- vypnutá funkce zavře API i přímý odkaz;
- portálové DTO neobsahuje `last_error`, `context`, `settings`, `conditions`,
  `idempotency_key`, `data_origin` ani interní ID;
- v produkčním režimu (`NODE_ENV=production`) vrátí automation endpoint 403
  i demo klientovi, protože `simulation_only` blokuje `operational`.

### 9.3 Migrace a build

- 27/27 migrací na prázdné databázi, druhý běh bez změn.
- Kontrola integrity: 0 osiřelých kroků, 0 spuštění bez klienta, 0 výstupů
  s dvěma spuštěními, 0 duplicitních `dedupe_key`, 0 aktivních termínů ve
  stejném čase.
- Tři typechecky (`tsconfig.node/app/test`) a `bun run build`.
- Celá sada musí zůstat zelená; cílový stav je 330 + nové testy, žádný
  přeskočený ani oslabený test.

### 9.4 Browser QA

- `artifacts/qa/phase-2d/qa.mjs` pro 1440 a 390 px,
  `qa-1365.mjs` pro 1365 px, stejná metodika jako 2C (skutečný prohlížeč,
  měření geometrie, screenshoty).
- Scénáře: admin nastaví workflow → ruční podnět → čekání → „Spustit hned“ →
  vznikne SMS → objeví se v Activity právě jednou; rezervace slotu, potvrzení,
  zrušení, přesun; CRM handoff přiřazení; pokus o cizí data přes API.
- Bez horizontálního přesahu na 1365/1440/390; akce nesmí být oříznuté.

---

## 10. Implementační plán

Postup je sekvenční, každá etapa končí ověřením a krátkým shrnutím. Mezi
etapami se nic nenasazuje ani necommituje.

### Stage 1 – Základ, registr a migrace 026

- Nový sloupec `premium_features.simulation_only`.
- Pět klíčů workflow, `integration = 'automation'`, rozšíření CHECKu.
- Migrace 026: `client_automations`, `automation_runs`, `automation_run_steps`,
  RLS, granty, indexy, kontrola idempotence.
- Sjednocení simulačních pravidel (`simulationEligible`, session SQL,
  `featureStates`), doplnění `simulation_only` do `FeatureState`.
- `server/contact-points.ts` a rozšíření `actor` unionů o `system`.
- Testy: registr, gating, RLS nových tabulek, migrace, žádná regrese 2C.

**Výstup:** funkce jdou zapnout a rozpoznat stav, engine ještě neexistuje.
**Gate:** krátká revize schématu a gatingu.

### Stage 2 – Engine + workflow A (první použitelný milník)

- `registry.ts`, `triggers.ts`, `engine.ts`, `automations.ts`.
- Sken `call.missed` a `outbound.no_answer`, `watching_since`, překryv.
- Workflow A: delay, šablona, `sendSms`, kroky, výstupy, retry, cancel, skip.
- Admin API: seznam, detail, cancel, retry, run-now, scan, ruční trigger.
- Minimální admin obrazovka `/admin/automatizace` (seznam spuštění + detail +
  konfigurace A), aby se dalo předvést end-to-end.
- In-process ticker v neprodukčním prostředí, pokud je worker vypnutý; worker
  smyčka volá `drainAutomations()` každých několik sekund (bez nového typu
  úlohy v `jobs`).
- Testy podle 9.1 pro A, idempotence, retry, cancel, RLS, Activity, rozpočet.

**Výstup:** nedovolaný hovor → čekání → simulovaná SMS → přesně jeden záznam
v Activity Center. **Toto je první ukázka, kterou lze předvést.**
**Gate:** revize enginu před přidáním dalších workflow.

### Stage 3 – Workflow B a E

- WhatsApp follow-up přes `startConversation`, pravidlo jednoho follow-upu na
  interakci, napojení na Activity.
- Naplánovaný hovor přes `createOutboundCall` se `scheduled_for`, bez
  dispatcheru.
- Rozšíření admin obrazovky o B a E, filtry a výstupy.
- Testy: dvojí podnět, retry, zrušení, jedno vlákno, jeden požadavek.

### Stage 4 – Termíny a CRM (migrace 027)

- `appointments`, `appointment_events`, sloty, potvrzení, zrušení, přesun,
  notifikace přes existující kanál.
- `crm_handoffs`, `crm_handoff_events`, fronta a přechody.
- Portálové a admin API, stránky `/admin/rezervace`, `/admin/crm`,
  `/portal/rezervace`.
- Testy: obsazenost, dvojí rezervace, přesun, jedna notifikace, izolace,
  historie.
- **Gate:** revize všech pěti workflow před UI dokončením.

### Stage 5 – Klientské UI, QA, dokumentace, uzávěrka

- `/portal/automatizace`, doplnění stavů a historie, bez interních polí.
- Volitelně odznak „Vytvořeno automatizací“ v detailu aktivity (join na
  `automation_run_steps`), bez nového kanálu a bez duplicit.
- Browser QA 1365/1440/390, screenshoty, oprava reálných vad.
- Dokumentace `PRODUCT-STATUS`, `ARCHITECTURE`, `ROADMAP-STATUS`,
  `TECHNICAL-DEBT`, `AGENTS.md`, závěrečná zpráva `docs/PHASE-2D-COMPLETION.md`.
- Finální běh testů, typechecků, buildu a migrací; explicitní potvrzení, že
  neproběhlo žádné reálné volání ani nasazení.

### Co se naopak nebude dělat

- žádný vizuální builder workflow,
- žádná obecná tabulka definic ani skriptovací jazyk,
- žádné napojení na Vapi, SMS bránu, WhatsApp API, kalendář nebo CRM,
- žádný přesun stávajících kanálů na novou implementaci,
- žádná změna `client_activity` o nový kanál,
- žádná změna rozpočtů, sazeb ani `money.ts`.

---

## 11. Rozhodnutí k potvrzení

1. **Konfigurace jen v administraci (doporučeno).** Klient v 2D vidí stav
   a historii, ale nemění šablony ani prodlevy. Samoobsluha by přidala
   klientský zápis nad obsahem zpráv a otázku souhlasu; to je samostatná fáze.
2. **CRM handoff jen v administraci (doporučeno pro 2D).** Klientské
   read-only zobrazení je možné doplnit později; v 2D by zvětšilo povrch bez
   nové hodnoty pro demo.
3. **Jeden follow-up na zdrojovou interakci napříč SMS a WhatsApp
   (doporučeno).** Jinak může jeden hovor vyvolat dvě zprávy. Pravidlo je
   v kódu a testu; rozšíření bude vědomé.
4. **Jeden aktivní termín na klienta a čas (doporučeno pro 2D).** Demo má
   jednomístný kalendář. Pro více poboček/asistentů se index rozšíří později.
5. **Zapnutí workflow nezapíná kanál (doporučeno).** Zůstává explicitní
   admin krok; UI ukáže, který kanál chybí.

Pokud některé rozhodnutí schválíte jinak, mění se jen Stage 4/5, ne základ
enginu.

---

## 12. Známá omezení návrhu

1. **Jen simulace.** Žádná reálná SMS, WhatsApp, hovor, kalendář ani CRM.
   V produkci je automation `operational = false`.
2. **Žádný souhlas/opt-out.** Model nezná `do_not_contact`; před produkcí by
   musel vzniknout. Pro demo je to vědomé omezení, ne opomenutí.
3. **Jedna časová zóna** (`Europe/Prague`) a jednomístný kalendář.
4. **Žádný dispatcher naplánovaných hovorů.** Workflow E vytvoří požadavek;
   jeho posun zůstává ruční/simulační.
5. **Skenování, ne event bus.** Zpoždění mezi zdrojovou událostí a podnětem je
   do jednoho průchodu (řádově sekundy až minuty). Pro rTech objem dostačuje.
6. **Historie spuštění se nemaže.** Retenční politika pro terminální spuštění
   je úkol pro Stage 5 až po dohodě; dnes by rostla lineárně.
7. **Žádné doruženky.** SMS/WhatsApp simulátor vrací deterministický výsledek;
   stav „delivered“ není potvrzení od operátora.
8. **In-process ticker** je jen pro vývoj/ukázku. Worker je určen pro běh
   mimo web proces, ale v 2D se uplatní jen v neprodukčním prostředí – produkce
   je pro automation zavřená. Workspace se po nečinnosti uspí, takže
   naplánované věci běží jen při aktivním prostředí; proto má administrace
   tlačítko „Spustit naplánované“.

---

## 13. Explicitní potvrzení

- **Nebyl změněn žádný zdrojový soubor ani migrace.** Vznikl pouze tento
  návrhový dokument.
- **Nebyla aplikována žádná migrace**, nespustil se seed ani testovací data.
- **Nebylo provedeno žádné síťové volání** na Vapi, SMS/WhatsApp bránu,
  kalendář, CRM ani jinou službu.
- **Nic nebylo nasazeno ani commitnuto.** Projekt stále není Git repozitář.
- Fáze 2D implementačně nezačala; čeká se na schválení tohoto návrhu.
