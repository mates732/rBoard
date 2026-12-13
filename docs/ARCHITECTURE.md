# Architektura rTech 1.0

> Ověřeno proti repozitáři k 8. 12. 2026. Diagramy popisují skutečné zapojení,
> ne plán.

## 1. Přehled

rTech je **modulární monolit**: jeden repozitář, jedna databáze, dvě procesní
role (API a worker ze stejného image). Není to mikroslužbová architektura.
Fronta je v PostgreSQL, Redis existuje v compose, ale kód ho dnes nečte.

```mermaid
flowchart LR
  Browser[Prohlížeč<br/>React SPA] -->|HTTPS| Caddy[Caddy<br/>TLS, reverse proxy]
  Caddy -->|:3000| API[API<br/>Express 5 + Bun]
  API -->|rboard_app RLS| PG[(PostgreSQL 15)]
  API -->|rboard_auth RLS bypass| PG
  Worker[Worker<br/>Bun] -->|rboard_auth| PG
  Worker -->|VAPI_API_KEY| Vapi[Vapi API]
  API -->|VAPI_API_KEY| Vapi
  Vapi -->|webhook| API
  API -.->|nepoužívá| Redis[(Redis 7)]
```

## 2. Repozitář

| Cesta | Obsah |
| --- | --- |
| `server/` | Backend (Express 5, `pg`, `zod`). |
| `server/routes/` | `auth.ts`, `admin.ts`, `portal.ts`, `webhooks.ts`. |
| `src/` | Frontend (React 19, React Router 7, TanStack Query, Vite+). |
| `src/pages/` | Admin a portálové stránky. |
| `db/migrations/` | 25 migrací, každá v transakci, historie neměnná. |
| `tests/` | 21 testovacích souborů, `bun test` proti izolované `rboard_test`. |
| `scripts/` | `db.sh`, `migrate.sh`, `test-db.sh`, `backup.sh`, `restore.sh`, `dev.ts`. |
| `deploy/` | `Caddyfile`, systemd timery. |

## 3. Backend

```mermaid
flowchart TB
  Start[server/start.ts] --> Mig[server/migrate.ts<br/>advisory lock 918273645]
  Mig --> Boot[server/bootstrap.ts<br/>první admin]
  Boot --> Index[server/index.ts]
  Index --> MW[express.json 5mb + verify rawBody<br/>cookie-parser, CSP, session]
  MW --> R1[/api/auth]
  MW --> R2[/api/admin]
  MW --> R3[/api/portal]
  MW --> R4[/api/webhooks]
```

- **`server/index.ts`** – middleware, bezpečnostní hlavičky, session, mount
  routerů. `express.json` s `verify` ukládá raw body pro podpis webhooku.
- **`server/auth.ts`** – session token (32 B base64url), v DB jen SHA-256 hash,
  cookie `httpOnly`/`sameSite=lax`/`secure` v produkci, expirace 7 dní.
  `requireUser`/`requireAdmin`/`requireClient`.
- **`server/features.ts`** – jediné místo, kde se počítají stavy funkcí (SQL).
- **`server/db.ts`** – dva pooly (viz oddíl 5) a `withTenant()`.
- **`server/budget.ts`**, **`money.ts`**, **`budget-config.ts`** – rozpočty.
- **`server/metrics.ts`** – měsíční řady; `clientMonthlySeries()` je oddělený
  dotaz bez nákladů a marže.
- **`server/vapi.ts`**, **`vapi-webhook.ts`**, **`vapi-ingest.ts`**,
  **`assistant-sync.ts`** – integrace Vapi.
- **`server/sms.ts`** – rozhraní `SmsProvider`, deterministický
  `SimulatorProvider`, validace čísel/textu/klíčů, `sendSms`/`retrySms`/
  `receiveSms`, DTO a bezpečné chybové věty. Žádný reálný poskytovatel se
  nevolá; `resolveSmsProvider(simulated)` vrací při živém režimu `null`, dokud
  brána neexistuje.
- **`server/whatsapp.ts`** – stejný vzor pro konverzace: rozhraní
  `WhatsappProvider`, deterministický `SimulatorProvider`, validace, služby
  `startConversation`/`sendWhatsappMessage`/`retryWhatsappMessage`/
  `receiveWhatsapp`/`updateConversationStatus`/`markConversationRead`, DTO
  a `safeWhatsappError`. `resolveWhatsappProvider(false)` vrací `null`; zpráva
  se pak uloží jako `failed` s naším kódem `unavailable`, ne jako „odesláno“.
  DTO nikdy nenese `provider`, `provider_message_id` ani `simulation_scenario`.

## 4. Frontend

```mermaid
flowchart LR
  Main[src/main.tsx] --> App[src/App.tsx]
  App -->|GET /auth/me| API
  App -->|role admin| Admin[Admin stránky]
  App -->|role client| Portal[Portálové stránky]
  App --> Guard{features obsahuje<br/>activity_center?}
  Guard -->|ano| Act[/portal/aktivita]
  Guard -->|ne| Redirect[Navigate /portal]
```

- SPA s `BrowserRouter`, chráněné routy podle `role` z `/auth/me`.
- Menu filtruje `src/components/ui.tsx` podle `features` – kosmetika, ne
  bezpečnost; backend rozhoduje znovu.
- Data přes `useApi` (`src/api.ts`) nad TanStack Query.
- Vizuální systém je v `src/index.css` (tokeny, shell, karty, tabulky,
  tlačítka, login). Jediný akcent je jade `#00705c`, plochy `#fbfbfd`,
  písmo Inter s metrikami SF (`cv11`, `ss01`). Stránky nemají vlastní barvy.

## 5. Autentizace, autorizace a izolace tenantů

Tři databázové role:

| Role | Použití | RLS |
| --- | --- | --- |
| `rboard_master` | jen inicializace clusteru | superuser |
| `rboard_auth` | vlastník schématu, migrace, session, systémové zápisy | obchází RLS |
| `rboard_app` | klientský provoz přes `withTenant()` | vynuceno |

```mermaid
sequenceDiagram
  participant B as Prohlížeč
  participant A as API
  participant P as rboard_app (pool)
  participant D as PostgreSQL
  B->>A: GET /api/portal/activity (cookie)
  A->>D: loadSessionUser (rboard_auth)
  D-->>A: user + client_id + features
  A->>P: BEGIN
  A->>P: set_config('app.client_id', <ze session>)
  A->>P: SELECT ... FROM client_activity WHERE client_id = $1
  P->>D: dotaz pod RLS
  D-->>P: jen řádky tenanta
  A->>P: COMMIT
  A-->>B: JSON (bez nákladů a marže)
```

Klíčová pravidla:

- `client_id` se bere **jen ze session**, nikdy z těla ani query.
- Každý portálový dotaz má navíc `WHERE client_id = $1` – obrana v hloubce,
  ne jediná obrana.
- RLS politiky: čtení `USING (app_is_admin() OR client_id = app_client_id())`,
  zápis `WITH CHECK (app_is_admin())`. Výjimka jsou stavové tabulky kanálů
  (`sms_messages`, `whatsapp_messages`, `whatsapp_conversations`): tenant má
  vlastní UPDATE politiku, ale column-level grant dovolí jen provozní sloupce –
  u zpráv stav, časy, pokusy, chybový kód a ID od poskytovatele (nikdy text,
  příjemce ani idempotency klíč), u konverzací stav, počítadla, časy a
  zobrazené jméno kontaktu/asistenta z upsertu (nikdy `client_id` ani telefon).
- Portál nepoužívá `SELECT *`; DTO skládá jmenovitě, aby nový interní sloupec
  sám neunikl.

### Pohledy a RLS (migrace 017)

Pohledy byly dřív bez `security_invoker`, takže je PostgreSQL spouštěl právy
vlastníka a RLS se neuplatnilo. Migrace 017 nastavuje
`security_invoker = true` u `client_activity`, `client_budget_status`,
`assistant_remote_status` a `vapi_webhook_health`; poslední jmenovaný navíc
odebírá grant `rboard_app`. Ověřeno: tenant vidí jen svoje řádky, admin
přehledy fungují dál, `vapi_webhook_health` je pro klienta „permission denied“.

## 6. Datové schéma

```mermaid
erDiagram
  clients ||--o{ users : "přihlášení"
  clients ||--o{ assistants : "vlastní"
  clients ||--o{ calls : "hovory"
  clients ||--o{ client_services : "služby"
  clients ||--o{ client_features : "funkce"
  clients ||--o{ client_budget_rates : "sazby"
  clients ||--o{ invoices : "faktury"
  clients ||--o{ notifications : "upozornění"
  clients ||--o{ usage_events : "spotřeba"
  assistants ||--o{ calls : "vede"
  assistants ||--|| assistant_remote_state : "stav u Vapi"
  premium_features ||--o{ client_features : "registr"
  clients ||--o{ sms_messages : "zprávy"
  sms_messages ||--o{ sms_message_events : "historie stavů"
  clients ||--o{ whatsapp_conversations : "vlákna"
  whatsapp_conversations ||--o{ whatsapp_messages : "zprávy"
  whatsapp_messages ||--o{ whatsapp_message_events : "historie stavů"
  clients ||--o{ outbound_calls : "požadavky"
  assistants ||--o{ outbound_calls : "vyřizuje"
  outbound_calls ||--o{ outbound_call_events : "historie stavů"
  clients ||--o{ client_automations : "nastavení workflow"
  premium_features ||--o{ client_automations : "workflow"
  client_automations ||--o{ automation_runs : "spuštění"
  automation_runs ||--o{ automation_run_steps : "kroky"
  invoices ||--o{ payments : "platby"
  budget_rates ||--o{ client_budget_rates : "override"
```

Důležité tabulky:

| Tabulka | Význam |
| --- | --- |
| `clients` | Klient, kontakt, `data_origin`, rozpočet. |
| `assistants` | Asistent, `external_id` (Vapi), `status`, `config`. |
| `calls` | Jeden hovor = jeden řádek, `external_id` UNIQUE, přepis, `recording_ref`. |
| `webhook_deliveries` | Doručené webhooky, `UNIQUE (provider, external_id)`. |
| `jobs` | Fronta (`pending/running/done/failed`), `FOR UPDATE SKIP LOCKED`. |
| `client_features` | Zapnutí funkce pro klienta. |
| `premium_features` | Registr funkcí, `implemented`, `integration`. |
| `usage_events` | Spotřeba, `budget_period`, částky v Kč. |
| `audit_log` | Změny v administraci. |
| `sms_messages` | Zpráva, směr, stav, `UNIQUE (client_id, idempotency_key)` a částečný unikát `(provider, provider_message_id)`. |
| `sms_message_events` | Historie přechodů stavu; `bigserial`, tenant má jen `USAGE` na sekvenci. |
| `whatsapp_conversations` | Jedno vlákno na `(client_id, contact_phone)`, stav `open/pending/closed`, `unread_count`, `last_message_at`. |
| `whatsapp_messages` | Zpráva ve vlákně (`queued/sent/delivered/read/failed/received`), `UNIQUE (client_id, idempotency_key)`, částečný unikát `(provider, provider_message_id)`. |
| `whatsapp_message_events` | Historie stavů zprávy; `bigserial`, tenant má jen `USAGE` na sekvenci. |
| `outbound_calls` | Simulovaný požadavek na hovor: příjemce, účel, `scheduled_at`, stav `queued…cancelled`, `simulation_scenario`, `retry_count`, `call_id` (v 2C vždy `NULL`). Bez provider sloupců. |
| `outbound_call_events` | Historie přechodů (`bigserial`); událost vzniká jen tehdy, když podmíněný `UPDATE … WHERE status = …` skutečně prošel. |
| `client_automations` | Nastavení workflow na klienta: `enabled`, `delay_seconds`, `template`, `assistant_id`, `max_attempts`, `last_scan_at`, `watching_since`. Unikát `(client_id, workflow_key)`. |
| `automation_runs` | Jedno logické spuštění: `workflow_key`, `trigger_type`, `dedupe_key` (unikát na klienta), `status` (`scheduled/running/succeeded/failed/skipped/cancelled`), `run_at`, `attempts`, `output_kind`/`output_id`. |
| `automation_run_steps` | Časová osa spuštění (`trigger/schedule/condition/action/result/cancel`); výstup je navázaný `output_id` a unikátní `(client_id, output_kind, output_id)`. |
| `appointments` | Termín: kontakt, služba, `starts_at`/`ends_at`, stav `requested/confirmed/cancelled/completed/no_show`, `source_channel`, `rescheduled_from`, `cancel_reason`, `data_origin`, `UNIQUE (client_id, idempotency_key)`. Částečný unikát `appointments_active_slot_idx` drží nejvýš jeden aktivní termín na `(client_id, starts_at)`. |
| `appointment_events` | Append-only historie termínu; tenant má jen SELECT/INSERT. |
| `crm_handoffs` | Interní fronta: souhrn, priorita, stav `new/assigned/in_progress/closed`, `assigned_to`, zdroj, `version` pro optimistické zamykání, `UNIQUE (client_id, idempotency_key)`. |
| `crm_handoff_events` | Append-only historie stavů a přiřazení. |

## 7. API

REST pod `/api`, JSON, session cookie.

| Skupina | Prefix | Ochrana |
| --- | --- | --- |
| Auth | `/api/auth` | veřejné přihlášení, jinak session |
| Admin | `/api/admin` | `requireAdmin` |
| Portál | `/api/portal` | `requireClient` + funkce |
| SMS (portál) | `/api/portal/sms` | `requireClient` + `smsAccess` (`live`/`simulation`) |
| SMS (admin) | `/api/admin/sms` | `requireAdmin` + `smsSimulationAllowed` |
| WhatsApp (portál) | `/api/portal/whatsapp` | `requireClient` + `whatsappAccess` (`live`/`simulation`) |
| WhatsApp (admin) | `/api/admin/whatsapp` | `requireAdmin` + `whatsappSimulationAllowed` |
| Odchozí hovory (portál) | `/api/portal/outbound-calls` | `requireClient` + `outboundAccess` (`live`/`simulation`) |
| Odchozí hovory (admin) | `/api/admin/outbound-calls` | `requireAdmin` + `outboundSimulationAllowed` |
| Automatizace (admin) | `/api/admin/automations` | `requireAdmin` + `automationAccess` (`simulation`) |
| Termíny (admin) | `/api/admin/appointments` | `requireAdmin` + zapnutá `appointment_booking` |
| CRM fronta (admin) | `/api/admin/crm/handoffs` | `requireAdmin` + zapnutá `crm_handoffs` |
| Termíny (portál) | `/api/portal/appointments` | `requireClient` + funkce, `Idempotency-Key`, vlastnictví termínu |
| Požadavky (portál) | `/api/portal/handoffs` | `requireClient` + funkce, jen čtení a bez interních polí |
| Webhook | `/api/webhooks` | podpis, ne session |
| Health | `/api/health`, `/healthz`, `/readyz` | veřejné |

`/readyz` vrací 503, když je fronta zpožděná (nejstarší pending > 15 min).

## 8. Worker a fronta

```mermaid
flowchart LR
  Q[(jobs)] -->|claimJob<br/>SKIP LOCKED| W[worker.ts]
  W --> H1[vapi.sync_assistant]
  W --> H2[vapi.ingest_webhook]
  W --> H3[maintenance.retention]
  W -.-> S1[usage.recompute_limits stub]
  W -.-> S2[notifications.email stub]
  W -.-> S3[billing.generate_monthly stub]
  W -->|failJob + attempts| Q
```

- Fronta v PostgreSQL – přežije restart, nepotřebuje další službu.
- Worker je samostatný proces (`RBOARD_WORKER_ENABLED=true`), v dev je vypnutý,
  proto ingestion běží inline a do fronty jde jen opakování.
- Heartbeat `/tmp/rboard-worker-heartbeat` pro Docker healthcheck.
- Stuby jen logují – to je záměr, ne hotová funkce.

### Automatizační engine (Fáze 2D)

Simulovaný engine stojí vedle fronty, ale nepoužívá `jobs` ani jiný proces.
Spuštění jsou řádky v `automation_runs`, která drží i termín (`run_at`):

```mermaid
flowchart LR
  T[trigger<br/>call / manual] -->|createRun + dedupe| R[(automation_runs)]
  R -->|claimDueRuns<br/>FOR UPDATE SKIP LOCKED| E[engine.ts]
  E -->|switch workflow.action| A1[executeSmsAction]
  E --> A2[executeWhatsappAction]
  E --> A3[executeOutboundAction]
  E --> A4[executeAppointmentAction]
  E --> A5[executeHandoffAction]
  A1 --> S[sms_messages]
  A2 --> W[whatsapp_messages]
  A3 --> O[outbound_calls]
  A4 --> AP[(appointments)]
  A5 --> H[(crm_handoffs)]
  E -->|output_id| P[(automation_run_steps)]
```

- **Registry rozhoduje, co smí běžet.** Od Stage 4 mají `ready=true`
  všechny workflow: A (SMS), B (WhatsApp), E (naplánovaný hovor),
  C (rezervace termínů) a D (interní CRM handoff). `ready` není
  `operational`; simulace zůstává oddělená.
- **Engine jen skládá existující služby.** Volá `createOutboundSms`,
  `startConversation` a `createOutboundCall`; žádná druhá logika odesílání
  ani čtvrtý kanál v Activity Center nevzniká. Jeden výstup = jeden řádek
  Activity.
- **Idempotence je na úrovni výstupu.** Klíč `auto:<run_id>:sms|wa|outbound`
  zaručí, že opakované provedení ani opakovaný scan nevytvoří druhý výstup.
  Termín hovoru drží `automation_runs.run_at`; požadavek vzniká až
  v okamžiku provedení jako `queued`, takže se neposílá minulé datum.
- **Permission se kontroluje dvakrát.** Při založení spuštění (kanál, workflow,
  šablona) i při provedení (funkce, kanál, `assistant_id` patří klientovi,
  vlákno je `data_origin='mock'`). Cizí asistent nebo provozní vlákno =
  `skipped`, nikdy tichý úspěch.
- **Scan je fail-closed.** Bere jen `data_origin='mock'` události po
  `watching_since`; `last_scan_at` posouvá přes `authPool`, protože RLS
  dovoluje konfiguraci měnit jen administrátorovi.
- **Simulace nikdy neúčtuje.** Ani B, E, C, ani D nevytvoří `usage_events`;
  `enabled`, `configured`, `operational` a `simulation` zůstávají oddělené.
- **C a D mají vlastní služby.** `createAppointment` ověří mřížku a minimální
  předstih, kolizi drží unikát v DB (`slot_taken`), přesun zruší původní
  termín s `cancel_reason='rescheduled'` a nový odkáže přes `rescheduled_from`.
  `createHandoff`/`updateHandoff` povolí jen přechody
  `new → assigned → in_progress → closed` a změnu přiřazení s ověřením
  `expectedVersion`. Portál dostává jen souhrn a stav, nikdy přiřazení,
  verzi ani historii.
- **Termín nevytváří spotřebu.** Notifikace k termínu je běžná simulovaná
  SMS/WhatsApp zpráva s klíčem `auto:<run_id>:notify`; samotný termín ani
  handoff nezapisuje `usage_events`.

## 9. Feature Management

`featureStateSql(clientRef)` vrací pro každou funkci `enabled`, `configured`,
`operational` a důvod. `configured` se odvozuje z dat:

| `integration` | `configured` |
| --- | --- |
| `internal` | vždy `true` |
| `vapi` | aktivní asistent s `external_id` |
| `sms`/`whatsapp` | aktivní `client_services` s `data_origin='production'` |
| `none`/`NULL` | `false` |

`operational = enabled && implemented && configured`. Gate na API se ptá na
`operational`. Nula hovorů není chybějící konfigurace.

## 10. Integrace

```mermaid
flowchart LR
  Vapi[Vapi] -->|podepsaný webhook| WH[/api/webhooks/vapi/]
  WH -->|raw body + podpis| Verify[vapi-webhook.ts]
  Verify --> Ingest[vapi-ingest.ts]
  Ingest -->|assistants.external_id| DB[(calls, webhook_deliveries)]
  DB --> Portal[Activity Center]
  Portal -->|proxy s klíčem| VapiArtifacts[Vapi artifacts]
```

- Příchozí: webhook → ověření → idempotentní upsert.
- Odchozí: pauza/obnovení asistenta přes outbox, ověření čtením.
- Tajemství jen v prostředí, nikdy v logu ani v odpovědi.

### Simulované kanály (SMS, WhatsApp)

SMS ani WhatsApp nemají živého poskytovatele. Oba moduly ale sdílejí stejné
rozhraní, takže reálná brána se doplní jako adaptér, ne přepisem služeb:

```mermaid
flowchart LR
  P[/API portál nebo admin/] --> M[server/sms.ts<br/>server/whatsapp.ts]
  M -->|INSERT queued| DB[(zpráva + událost)]
  M -->|simulation| S[SimulatorProvider]
  S -->|delivered/sent/read/failed/pending| M
  M -->|UPDATE stav + událost| DB
  M -.->|live, dnes null| X[reálný adaptér<br/>Fáze 8]
```

- `resolveSmsProvider(true)` / `resolveWhatsappProvider(true)` vrací simulátor;
  s `false` vrací `null`. Chybějící adaptér se nikdy netváří jako úspěch.
- Idempotence: nejdřív `INSERT … ON CONFLICT DO NOTHING` s klíčem od klienta,
  teprve potom volání poskytovatele. Dva souběžné požadavky neodešlou dvakrát.
- Simulace je povolená jen demo klientovi (`data_origin='mock'`) v neprodukčním
  prostředí, se zapnutou a implementovanou funkcí a **bez** produkční služby.
- UI i audit nesou „Simulováno“; `FeatureState.simulation` je oddělený stav.
- Portál dostane jen naše DTO a naše chybové věty, nikdy odpověď poskytovatele.

### Odchozí hovory (simulace, bez poskytovatele)

```mermaid
flowchart LR
  C[/portál: Nový požadavek/] --> L[server/outbound-calls.ts]
  A[/admin: Nová simulace/] --> L
  L -->|INSERT queued + event| DB[(outbound_calls<br/>outbound_call_events)]
  L -->|advance / cancel / retry| DB
  DB -->|client_activity| AC[Activity Center]
  L -.->|žádná cesta| X[Vapi / telefon]
```

- Simulátor je deterministický: scénář se vybírá explicitně
  (`completed|answered|no_answer|busy|failed`), každé volání posune stav o jeden
  krok, délka je `45 + hash % 195` sekund. Žádné čekání ani síť.
- Povolený je jen demo klient (`data_origin='mock'`) v neprodukčním prostředí
  s aktivní službou `voice` a zapnutou funkcí `outbound_calls`. Produkční klient
  dostane 403 `feature_disabled`.
- Portálové DTO nikdy neobsahuje `provider`, `provider_call_id`,
  `simulation_scenario`, `data_origin`, `idempotency_key`, `requested_by` ani
  `business_phone`. Klient nemůže simulaci přepnout ani z ní udělat reálný hovor.
- Opakování zachovává stejný řádek i ID, mění jen stav a `retry_count`
  (max. 3); scénář se nemění. Zrušení je možné jen z nestartovaných stavů.

## 11. Nasazení

```mermaid
flowchart TB
  Internet --> Caddy[Caddy<br/>80/443, TLS]
  Caddy --> API
  subgraph internal[interní síť]
    API[api]
    Worker[worker]
    PG[(db)]
    Redis[(redis)]
  end
  API --> PG
  Worker --> PG
  Backup[backup, profil ops] --> PG
```

- Jeden image pro API, worker i migrace.
- `db` a `redis` nejsou vystavené ven; jen `proxy` má porty.
- Persistent volumes: `db-data`, `redis-data`, `caddy-data`, `caddy-config`.
- Healthchecky: API `/healthz`, worker heartbeat, DB `pg_isready`.
- Zálohy `scripts/backup.sh` (custom formát, ověření), obnova
  `scripts/restore.sh` jako `rboard_auth`.

## 12. Rozhodnutí, která je dobré znát

- **Peníze** jen v celých haléřích (`server/money.ts`).
- **Migrace** jsou neměnné; nová změna = nový soubor.
- **`withTenant` řadí dotazy** za sebe – jedno `pg` spojení neumí paralelní
  dotazy.
- **Žádné backticky v komentářích SQL template literalů** – ukončí string.
- **`LATERAL`** je nutné, když stavový poddotaz odkazuje na vnější sloupec.
- **Kanál = vlastní tabulky.** WhatsApp není řádek v `sms_messages`; konverzace
  má vlastní životní cyklus a `UNIQUE (client_id, contact_phone)`.
- **Activity Center = jeden řádek na konverzaci** a **jeden řádek na logickou
  interakci** u odchozího hovoru, ne na každý přechod stavu.
- **Odchozí hovory jsou vlastní tabulka.** `calls` zůstává jen to, co hlásí
  poskytovatel; simulovaný požadavek se do něj nezapisuje. Propojení
  `outbound_calls.call_id` je v 2C vždy `NULL`.
- **Simulovaný hovor nikdy nevytvoří `usage_events`** – žádná billable spotřeba,
  žádný pohyb rozpočtu.
- **Přechod stavu je podmíněný `UPDATE`.** Když `WHERE status = …` nezabere,
  API vrátí 409 (`stays`/`not_cancellable`/`not_retryable`/`terminal`) a událost
  se nezapíše. Nikdy nevznikne falešné 200.
- **Admin a klientské DTO se liší explicitním příznakem**, ne podle toho, jestli
  je nastavený filtr klienta. Jinak by admin při filtru ztratil `client_name`
  a `assistant_name`.
- **Částečný unikát se v `ON CONFLICT` musí zopakovat** i s predikátem
  `WHERE provider_message_id IS NOT NULL`.
- **`client_activity` je `security_invoker`**; nový pohled to musí mít taky.
- **Automatizace jsou simulace, ne integrace.** Engine běží jen pro
  `simulationEligible()` klienta a nesahá na produkční credentials ani
  webhooky. `ready` v registru je jiná věc než `operational`; B a E jsou
  připravené, ale provozní nikdy nebudou, dokud neexistuje reálná brána.
- **Termín = `automation_runs.run_at`, ne `scheduled_for`.** `createOutboundCall`
  správně odmítá minulost, takže engine plánuje na jedné vrstvě a požadavek
  zakládá až při provedení.
