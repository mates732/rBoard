# rBoard – další kroky integrace Vapi (14. 12. 2026)

> Navazuje na nasazení na Dell. Vapi živá integrace **nebyla** v této
> relaci prováděna (žádné credentials, žádné reálné volání). Tento
> dokument je přesný kontrolní seznam pro pozdější řízenou integraci.
> Technické pozadí a shoda s dokumentací: `RBOARD_VAPI_INTEGRATION_READINESS.md`.

## 1. Aktuální stav (ověřeno na nasazené instanci)

| Oblast | Stav | Důkaz |
| --- | --- | --- |
| `VAPI_API_KEY` | Nenastaven (prázdný v `.env`) | — |
| `VAPI_WEBHOOK_SECRET` / `VAPI_WEBHOOK_TOKEN` | obě prázdné | `POST /api/webhooks/vapi` → **503** „Webhook není nakonfigurovaný.“ |
| Synchronizace asistentů | `not_configured` | worker log + audit `assistant.remote_not_configured`, žádný síťový pokus |
| Vzdálený stav TEST asistenta | desired dle rozpočtu, applied nepotvrzený u poskytovatele | `assistant_remote_state.last_error` = „VAPI_API_KEY není nastaven…“ |
| Webhook příjem/ingestion/idempotence | hotové v kódu, testy 427/427 na PG 15 | `server/vapi-webhook.ts`, `server/vapi-ingest.ts` |

Stavy, které systém rozlišuje a nikdy je neplete: *nenakonfigurováno*
(503 / `not_configured`), *nakonfigurováno, neověřeno* (klíč nastaven,
`verified_at` u asistenta prázdný), *připojeno* (zpětný GET u Vapi potvrdil
stav, `applied_status` = desired s `verified_at`), *chyba integrace*
(trvalá chyba v `last_error`, opakování přes outbox).

## 2. Co doplnit na straně rBoardu (`.env` na Dellu, práva 600)

| Proměnná | Hodnota / odkud |
| --- | --- |
| `VAPI_API_KEY` | Privátní klíč Vapi organizace (Dashboard → Settings → API Keys). Bez něj pauza/obnovení a proxy nahrávek neběží; příjem webhooků ano. |
| `VAPI_WEBHOOK_SECRET` | Tajemství HMAC — **právě jedno** ze SECRET/TOKEN. Vygenerovat `openssl rand -hex 32` a stejné zadat při vytváření credentialu ve Vapi (výchozí nastavení, viz níže). |
| `VAPI_WEBHOOK_TOKEN` | Nepoužívat současně s SECRET. |
| `VAPI_WEBHOOK_TOLERANCE_MS` | Volitelné; má být větší než celkové rozpětí retryů na straně Vapi (výchozí 300 000). |
| `VAPI_API_BASE_URL`, `VAPI_TIMEOUT_MS` | Výchozí ponechat (`https://api.vapi.ai`, 8000). |

Po každé změně: `docker compose restart api worker` a ověřit
`/healthz` a logy (žádné tajemství se neloguje).

## 3. Co nastavit na straně Vapi (provádí vlastník, s asistencí dle potřeby)

1. **HMAC credential s výchozím nastavením** — sha256, hex podpis,
   hlavičky `x-timestamp`/`x-signature`, podepisovaný obsah
   `{timestamp}.{body}`, secret není base64. Jiné nastavení rBoard
   nepodporuje (vše skončí 401 — fail-closed, nic se tiše nepřijme).
2. **`server` blok s `credentialId`** na asistentovi, jinak na telefonním
   čísle, jinak na organizaci. Zároveň `url` = webhook URL instance:
   `https://<veřejné jméno instance>/api/webhooks/vapi` (později veřejná
   doména; přes Tailscale IP veřejný webhook od Vapi nedorazí — potřebuje
   veřejně dostupnou HTTPS adresu, tedy nejprve doménu).
3. **`serverMessages`**: `status-update`, `end-of-call-report`,
   `transcript`, `hang`.
4. **`timeoutSeconds` a `backoffPlan`**: rBoard potvrzuje až po zpracování
   (nyní vědomý kompromis). Timeout nastavit bezpečně nad reálnou odezvu
   (výchozí 20 s), `backoffPlan.maxRetries ≥ 2`. Součet zpoždění retryů
   musí vejít do `VAPI_WEBHOOK_TOLERANCE_MS`.
5. **Testovací asistent a číslo** pro TEST CLIENTa (oddělené od produkce),
   jejich skutečná ID níže.

## 4. Mapování asistenta TEST CLIENTa

Současný asistent je zástupný mock (`TEST-CLIENT-MOCK-001`, provisioning)
— nesmí se na něj napojovat reálné hovory. Po založení skutečného
asistenta ve Vapi:

1. V rBoardu založit produkčního asistenta (`data_origin=production`,
   skutečné `external_id` a ideálně `phone_number_id`).
2. Ověřit, že `external_id` není vedené duplicitně (API to odmítne).
3. Mock zástupce smazat, nebo ponechat s příznakem mock (nikdy u něj
   neočekávat reálné události; ingestion určuje klienta pouze podle
   `external_id` skutečného asistenta).
4. Nový kontrakt: události chodí na `assistants.external_id` — webhook
   se nikdy neřídí `client_id` z payloadu.

## 5. Kontrolované živé ověření (po naplnění 2+3, samostatná autorizace)

1. Testovací webhook z dashboardu → podepsaný požadavek projde; záznam
   v `webhook_deliveries`; špatný podpis → 401; bez konfigurace → 503.
2. Testovací hovor na TEST asistenta → `end-of-call-report` zpracován:
   hovor u TEST CLIENTa v Activity, přepis vyplněný, `recording_ref`
   uložený (presigned URL se neukládá).
3. Přehrání nahrávky přes portál klienta (proxy ověřuje vlastnictví před
   každým stažením; selhání upstreamu vrací poctivých 502).
4. Pauza: nastavit TEST CLIENTovi malý rozpočet a nechat proběhnout
   vyčerpání → `desired_status=paused`; potvrzení zpětným GET u Vapi →
   `applied_status=paused` + `verified_at`. Volající na číslo musí
   skutečně narazit na odpojeného asistenta (ověřit chování `null`
   oddělení u daného typu čísla — živě dosud neověřené).
5. Obnovení po zvýšení rozpočtu → `applied_status=active` po ověření.
6. Duplicitní doručení → jeden záznam hovoru, druhá zpráva idempotentně
   přeskočená; retry po výpadku DB → interní úloha `vapi.ingest_webhook`.
7. Pozorovaná rizika z dokumentační analýzy držet v patrnosti:
   `assistant-request` při pauze (rBoard nyní vrací obecné `ignored`),
   neukládání `structuredOutputs` a nákladů poskytovatele, parciální
   přepisy přepisující finální (viz `RBOARD_VAPI_INTEGRATION_READINESS.md`).

## 6. Minimalní zbývající vstupy vlastníka pro Vapi

1. Veřejná doména + DNS + autorizace veřejného HTTPS (jinak webhook od
   Vapi nemá kam volat).
2. Vapi organizace, privátní API klíč, HMAC credential (výchozí nastavení)
   a jeho secret stejný jako v `.env`.
3. Testovací asistent + číslo ve Vapi (jejich ID pro mapování).
4. Povolení provést testovací hovory a pauza/obnovovací zkoušku (oddíl 5).
