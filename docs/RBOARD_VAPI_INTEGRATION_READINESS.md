# rBoard – připravenost integrace Vapi (14. 12. 2026)

> Porovnání implementace v repozitáři s oficiální dokumentací Vapi
> (docs.vapi.ai: „End-of-call report", „Server events", API reference
> „Update Phone Number" — načteno 14. 12. 2026). Bez platných credentials
> nebylo provedeno žádné živé volání na Vapi; „ověřeno dokumentací"
> znamená shodu s oficiálním popisem, ne shodu s živou službou.

## 1. Co kód umí

| Funkce | Kde | Chování |
| --- | --- | --- |
| Ověření webhooku HMAC / tokenem | `server/vapi-webhook.ts` | HMAC-SHA256 nad `{timestamp}.{raw body}`, konstantní čas, replay okno (výchozí 5 min); bez konfigurace 503, nikdy fail-open |
| Příjem zpráv | `server/routes/webhooks.ts` | raw body → ověření podpisu **před** parsováním → synchronní zpracování → při selhání úloha `vapi.ingest_webhook` (max. 5 pokusů, +30 s) |
| Ingestion | `server/vapi-ingest.ts` | typy `status-update`, `end-of-call-report`, `transcript`, `hang`; ostatní `ignored` s 200 |
| Určení klienta | `vapi-ingest.ts` | **výhradně** `assistants.external_id`; `client_id` z payloadu se nepoužívá; neznámý asistent → `ignored`; nekonzistentní vazba → `failed` |
| Idempotence | `webhook_deliveries` UNIQUE(provider, external_id), klíč `{call.id}:{type}:{timestamp}`; `calls.external_id` UNIQUE s `COALESCE` upsertem | opakování nevytvoří duplicitu |
| Přepis | `artifact.transcript`, `artifact.messages`, `message.transcript` | pozdní událost doplní dřívější |
| Nahrávka | jen stabilní `recording_ref`; presigned URL se scrubují; podepsaný odkaz v ref se odmítá | proxy v portálu znovu ověřuje vlastnictví a funkci, teprve pak stahuje s API klíčem (`server/routes/portal.ts`) |
| Pauza asistenta | `server/vapi.ts` `pauseAssistantRemote` | `PATCH /phone-number/:id {assistantId:null}` + ověření zpětným `GET`; číslo se hledá přes `GET /phone-number?limit=100` nebo ručně zadané `phone_number_id` s kontrolou vlastníka |
| Obnovení asistenta | `resumeAssistantRemote` | `PATCH {assistantId}` + ověření čtením |
| Outbox synchronizace | `server/assistant-sync.ts` | `desired_status` × `applied_status`, backoff 30/120/480/1920/7200 s, trvalé vs. dočasné chyby, úloha `vapi.sync_assistant` (max. 12 pokusů); interní `paused` se nikdy netvrdí bez potvrzení od Vapi |

Bez `VAPI_API_KEY` se žádné síťové volání neprovede: výsledek je
`not_configured` a stav u poskytovatele zůstává nepotvrzený. Transport je
nahrazovatelný (`setVapiFetch`) pro testy proti lokálnímu stubu
(`tests/vapi-transport.test.ts` — včetně scénáře „hang" a timeoutu).

## 2. Shoda s oficiální dokumentací

**Ověření podpisu — shoda.** Oficiální dokumentace (výchozí nastavení HMAC
credentialu) popisuje přesně to, co kód počítá: hlavičky `x-timestamp`
(epoch ms) a `x-signature` (hex HMAC-SHA256 nad `{timestamp}.{raw body}`),
kontrolu z raw body před parsováním, konstantní porovnání a krátké časové
okno. Příklad v dokumentaci je s kódem v `server/vapi-webhook.ts:99-105` totožný.

**Payload end-of-call-report — shoda.** Všechna pole, která kód čte,
dokumentace uvádí: `message.type`, `call.id`, `call.type`
(`inboundPhoneCall`/`outboundPhoneCall`), `customer.number`,
`phoneNumber.number`, `startedAt`, `endedAt`, `endedReason`,
`artifact.transcript`, `artifact.messages` (role/time/secondsFromStart),
`artifact.recordingUrl`, `artifact.presignedMonoUrl`,
`artifact.presignedUrlsExpiresAt`, `artifact.recording`, `analysis.summary`
(legacy), `timestamp` (retry zachovává původní hodnotu — proto klíč
idempotence obsahuje timestamp). Dokumentace také potvrzuje: objekt
`call` v payloadu může být neúplný — kód se na něj nespoléhá jako na jediný
zdroj (má fallbacky na message-level pole).

**Typy zpráv — podmnožina.** Kód zpracovává 4 typy; ostatní dokumentované
typy (`conversation-update`, `speech-update`, `model-output`,
`provider.failed` aj.) vrací 200 `ignored`. To je bezpečné pro příjem dat,
ale viz rizika u `assistant-request` a `tool-calls` níže.

**PATCH phone-number — částečně doloženo, živě neověřeno.** Endpoint
`PATCH https://api.vapi.ai/phone-number/:id` s `Authorization: Bearer`
privátním klíčem je v API referenci. Samotné `assistantId: null` pro
odpojení asistenta reference napevno nedokládá (schéma uvádí `assistantId`
jako string; podpora Vapi v minulosti odpojení nulou potvrzovala i
zpochybňovala podle typu čísla). RBoard je proti tomu chráněný konstrukcí:
po PATCH následuje kontrolní GET a výsledek se prohlásí za úspěšný jen,
pokud číslo asistenta skutečně nemá. Odmítne-li Vapi null, uživatel vidí
chybu a `applied_status` zůstane nepotvrzený — nikdy falešný úspěch.
**Živé chování pro daný typ čísla (BYO/Twilio/Vapi) je nutné ověřit testovacím hovorem.**

## 3. Rizika a mezery vůči aktuální dokumentaci

1. **Nestandardní nastavení HMAC credentialu kód nepodporuje.** Dokumentace
   umožňuje sha512/sha1, base64 podpis, jiné názvy hlaviček, prefix podpisu,
   jinou šablonu podepisovaného obsahu a base64 tajemství. Kód umí jen
   výchozí kombinaci. Při jiné konfiguraci credentialu budou všechny
   webhooly 401 (fail-closed, žádné tiché přijetí). **Podmínka nasazení:
   credential vytvořit s výchozím nastavením** (sha256, hex, `x-signature`,
   `x-timestamp`, `{timestamp}.{body}`, secret ne-base64).
2. **`server.credentialId` musí být nastavené na straně Vapi** (na asistentovi,
   čísle nebo organizaci). Bez něj může Vapi podepsat jiným credentialem
   organizace a ověření selže. Zároveň platí precedence server URL:
   asistent → telefonní číslo → organizace; do rBoardu musí mířit ta
   nejvyšší nastavená URL.
3. **`serverMessages` na asistentovi musí obsahovat** `end-of-call-report`
   (a dle potřeby `status-update`, `transcript`, `hang`). Jinak report
   nedorazí a kód o tom nemůže vědět.
4. **Synchronní zpracování před odpovědí 200** je vědomý kompromis
   (komentář v `server/routes/webhooks.ts`), ale dokumentace doporučuje
   opačné pořadí: nejprve 200, pak práce. Vapi čeká výchozně 20 s
   (`server.timeoutSeconds`, rozsah 1–300 s; při Static IP max. 10 s) a
   **bez `backoffPlan` zprávu neopakuje**. Pomalá DB při příjmu tedy může
   report nenávratně ztratit; interní fronta pomůže až po úspěšném převzetí.
   Doporučení: na straně Vapi nastavit `server.timeoutSeconds` reálně dle
   měřené odezvy a zvážit `backoffPlan` (maxRetries ≥ 2) — pozor na bod 5.
5. **Replay okno 5 min vs. backoff plán.** Retry zachovává původní
   timestamp; pokud součet zpoždění retryů přesáhne `VAPI_WEBHOOK_TOLERANCE_MS`
   (výchozích 300 000 ms), pozdní retry dostane 401. Nastavit toleranci nad
   celkové rozpětí opakování, nebo backoff držet krátký.
6. **`assistant-request` není obsloužené.** Při odpojeném asistentovi
   (stav pauzy) může Vapi poslat `assistant-request` a očekává do 7,5 s
   odpověď s `assistantId`/`assistant`/`destination`/`error`. RBoard odpoví
   200 `{ok, status:"ignored"}` — neplatnou odpověď pro tento typ. Hovor
   pak pravděpodobně skončí chybou `assistant-request-returned-error`
   (fail-closed výsledek, ale nekontrolovaná hláška volajícímu). Pro
   kontrolované odmítnutí by bylo vhodné vracet explicitní `{error: …}`.
   Změna vyžaduje produktové rozhodnutí — v této relaci neimplementováno.
7. **`tool-calls` nejsou obsloužené** (200 bez `results`). Relevantní jen,
   pokud asistenti používají serverové nástroje mířící na rBoard URL.
   V kódu žádná taková konfigurace není.
8. **Částečné přepisy mohou přepsat plný přepis.** `transcript` události
   nesou i parciální text; dokumentace upozorňuje, že pořadí zpráv není
   zaručené. Upsert vezme nejnovější neprázdnou hodnotu — pozdní parciální
   událost by mohla přepsat finální přepis z `end-of-call-report`.
   Varianta typu `transcript[transcriptType="final"]` navíc není v seznamu
   podporovaných typů (skončí `ignored`; finální text stejně přinese
   end-of-call-report).
9. **Náklady poskytovatele se neukládají.** `message.cost`/`costs` (USD)
   ingestion ignoruje; fakturace běží z vlastních sazeb × trvání. Marže
   vůči skutečné ceně Vapi se z rBoardu nedá rekonstruovat.
10. **`structuredOutputs` se neukládají** — čte se jen legacy
    `analysis.summary` (prázdné, pokud není nakonfigurovaný `analysisPlan`;
    dokumentace doporučuje structured outputs).
11. **Přehrávání nahrávky je živě neověřené.** Proxy stahuje uloženou
    `recordingUrl` s Bearer klíčem; dokumentace pro Vapi úložiště doporučuje
    artifact endpointy (`GET /call/{id}/mono-recording`). Pokud přímé URL
    klíč neočekává/nepřijímá, proxy vrátí poctivých 502. Ověřit testovacím hovorem.
12. **Drobnosti škálování:** vyhledávání čísla listuje `limit=100` bez
    stránkování; u čísla se squadem se při pauze nekontroluje `squadId`.

## 4. Přesné prostředí a nastavení pro zprovoznění (bez reálných hodnot)

rBoard (`.env` na serveru):

| Proměnná | Povinnost | Poznámka |
| --- | --- | --- |
| `VAPI_API_KEY` | povinné pro pauzu/obnovení a proxy nahrávek | bez něj webhook příjem funguje, ale vzdálené změny stavu ne |
| `VAPI_WEBHOOK_SECRET` | povinné, nebo token | HMAC; výchozí nastavení credentialu (viz riziko 1) |
| `VAPI_WEBHOOK_TOKEN` | alternativa | statický token `X-Vapi-Secret` / `Authorization: Bearer` |
| `VAPI_WEBHOOK_TOLERANCE_MS` | volitelné (300 000) | viz riziko 5 |
| `VAPI_API_BASE_URL` | volitelné | výchozí `https://api.vapi.ai` |
| `VAPI_TIMEOUT_MS` | volitelné (8 000, `server/vapi.ts`) | timeout volání Vapi API |

Vapi strana (provádí provozovatel, v této relaci neprováděno): privátní
API klíč organizace; server URL `https://<doména>/api/webhooks/vapi` s
`credentialId` HMAC credentialu; `serverMessages` dle bodu 3; volitelně
`backoffPlan` a `timeoutSeconds`; u každého asistenta v rBoardu vyplněné
`external_id` = ID asistenta ve Vapi a případně `phone_number_id`.

## 5. Plán živého ověření (vyžaduje samostatnou autorizaci)

1. Testovací webhook z dashboardu → podepsaný požadavek projde, záznam v `webhook_deliveries`.
2./Webhooly bez podpisu → 401; bez konfigurace → 503 (lokálně ověřeno).
3. Testovací hovor: `end-of-call-report` zpracován, přepis a `recording_ref` uloženy, hovor vidí správný klient v portálu.
4. Přehrání nahrávky přes proxy portálu.
5. Vyčerpání rozpočtu testovacího klienta → pauza potvrzená zpětným GET (stav v `assistant_remote_state.applied_status`), obnovení po dobití kreditu/testovacím přechodu období.
6. Duplicitní doručení (retry) → jeden záznam hovoru, druhá zpráva `ignored` jako duplicita.

## 6. Klasifikace kanálů

| Kanál | Adaptér | Stav v produkci |
| --- | --- | --- |
| Příchozí hovory (Vapi webhook) | reálný kód | funkční po nastavení credentials; živě neověřené |
| Pauza/obnovení asistenta (Vapi REST) | reálný kód | funkční po nastavení klíče; živě neověřené |
| SMS | pouze simulátor | nedostupné (503), nikdy se netváří jako odeslané |
| WhatsApp | pouze simulátor | nedostupné (503), nikdy se netváří jako odeslané |
| Odchozí hovory | pouze simulátor | nedostupné; žádné volání poskytovatele neexistuje |
| E-mail | — | worker jen loguje |
| Web chat | — | v rBoardu není modul; Vapi chat eventy se nezpracovávají (`ignored`) |
