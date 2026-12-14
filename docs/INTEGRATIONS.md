# Integrace – co přesně potřebujete a co kód umí

Datum: 11. 12. 2026 · Prostředí ověření: produkční Docker stack (`docs/DEPLOYMENT.md`).

Tento dokument odpovídá na dvě otázky pro každou integraci:

1. **Jaké údaje je potřeba od poskytovatele získat** (checklist credentials).
2. **Jde integraci zapnout bez změny kódu?** Ne „mělo by to jít“, ale co
   skutečně dělá tento build.

Souhrn:

| Integrace | Živý adaptér v kódu | Lze zapnout jen konfigurací? |
| --- | --- | --- |
| Vapi (hovory, webhook, nahrávky) | **ano** (`server/vapi.ts`, `server/vapi-webhook.ts`) | **ano** |
| SMS | **ne** (jen simulátor) | **ne** – chybí adaptér |
| WhatsApp | **ne** (jen simulátor) | **ne** – chybí adaptér |
| Odchozí hovory | **ne** (jen simulátor) | **ne** – chybí adaptér |

Od 11. 12. 2026 stavový model rozlišuje `configured` (data: klient má
produkční řádek služby) a `adapter_ready` (kód: existuje živý adaptér).
Funkce bez adaptéru se v administraci **nehlásí jako provozuschopná**, i když
má produkční řádek – místo falešného slibu ukáže „Integrace je připravená
v datech, ale rBoard zatím nemá živý adaptér.“ Ověřeno v nasazeném stacku
skriptem `artifacts/qa/channel-gate-probe.py` (7/7).

---

## 1. Vapi – připraveno, stačí credentials

### Checklist credentials

| Proměnná | Odkud | Povinné | Poznámka |
| --- | --- | --- | --- |
| `VAPI_API_KEY` | Vapi Dashboard → Settings → API Keys | **ano** | Privátní klíč, nikdy do prohlížeče ani do kódu. |
| `VAPI_WEBHOOK_SECRET` | Vapi Dashboard → Server URL → Secret (HMAC) | ano¹ | Preferovaný způsob. Ověřuje `X-Signature` nad `timestamp.body`. |
| `VAPI_WEBHOOK_TOKEN` | Vlastní hodnota zadaná ve Vapi | ano¹ | Alternativa k HMAC (`X-Vapi-Secret` / `Authorization: Bearer`). |
| `VAPI_WEBHOOK_TOLERANCE_MS` | volitelné | ne | Výchozí 300 000 ms (5 min). Zvyšte, pokud Vapi opakuje doručení později. |
| `VAPI_API_BASE_URL` | volitelné | ne | Výchozí `https://api.vapi.ai`. Pro proxy/staging. |
| `VAPI_TIMEOUT_MS` | volitelné | ne | Timeout volání Vapi, výchozí 8 000 ms (`server/vapi.ts`). |

¹ Nastavte **právě jedno** z `VAPI_WEBHOOK_SECRET` / `VAPI_WEBHOOK_TOKEN`.
Když není nastavené ani jedno, webhook vrací **503** a nic nezapíše. Starší
název `RBOARD_WEBHOOK_SECRET` funguje jako alias pro HMAC, ale nově se
dokumentuje jen `VAPI_WEBHOOK_SECRET`.

### Nastavení ve Vapi

1. Server URL pro webhook: `https://<vaše-doména>/api/webhooks/vapi`
   (musí být veřejně dostupná přes HTTPS; Caddy limit těla 1 MB stačí).
2. Události: `status-update`, `end-of-call-report`, `transcript`, `hang`.
   `tool-calls` a jiné neznámé typy se uloží jako `ignored`.
3. U každého asistenta vyplňte **Server URL** nebo ji nastavte globálně.
4. `assistants.external_id` v rBoardu musí odpovídat ID asistenta ve Vapi –
   podle něj se určuje klient. `client_id` z payloadu se nikdy nepoužívá.

### Co ověřit po nasazení (bez odeslání hovoru)

```bash
# 1. Webhook bez podpisu musí odmítnout (401), ne 500.
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<doména>/api/webhooks/vapi \
  -H 'Content-Type: application/json' -d '{"message":{"type":"status-update"}}'

# 2. Podepsaný požadavek projde – pošlete testovací událost z Vapi Dashboardu
#    (tlačítko pro test webhooku), pak zkontrolujte:
docker compose logs --tail=50 api | grep vapi
# 3. Hovor se objevil u správného klienta:
docker compose exec db psql -U rboard_master -d rboard -c \
  "SELECT external_id, client_id, outcome, recording_ref IS NOT NULL FROM calls ORDER BY created_at DESC LIMIT 3;"
```

**Nikdy neukládejte presigned URL.** `recording_ref` odmítne odkaz s podpisem
v query stringu (`X-Amz-Signature`, `token=`, `Expires=`), protože by v záloze
zůstal trvalý credential. Stabilní `recordingUrl` se ukládá a server ho při
přehrání posílá s `VAPI_API_KEY`.

### Omezení

- Živý hovor ani reálné přehrání nahrávky nebyly testované – chybí credentials
  a svolení volat externí službu.
- Vapi je jediná integrace, která je v kódu hotová. Ostatní tři níže ne.

---

## 2. SMS – kód chybí, konfigurace nestačí

### Co dnes kód dělá

`server/sms.ts` obsahuje **jen simulátor**. `resolveSmsProvider(false)` vrací
`null`, takže produkční odeslání nemá čím odejít. Funkce se proto nově
nehlásí jako provozuschopná, i když klient má aktivní produkční řádek
`client_services.kind = 'sms'`.

Proměnné `SMS_PROVIDER_API_KEY` ani jiné SMS klíče kód **nikde nečte**.
Jejich nastavení nic nezapne.

### Co bude potřeba (checklist pro budoucí adaptér)

| Údaj | Příklad / poznámka |
| --- | --- |
| URL brány a metoda | REST endpoint poskytovatele (POST), případně soap/xml |
| Autentizace | API klíč / Bearer token / HTTP Basic – podle poskytovatele |
| Odesílatel | číslo nebo alfanumerický sender ID, musí být u poskytovatele schválený |
| Formát čísla | mezinárodní `+420…`; kód normalizuje mezery a závorky |
| Idempotency | hlavička nebo pole, aby retry nevytvořil duplicitní SMS |
| Mapování stavů | doručeno / nedoručeno / odmítnuto → `delivered` / `failed` |
| Webhook doruženek | URL, podpis, tolerance času (obdoba Vapi) |
| Limity a ceny | max délka zprávy, dělení na části, cena za část |

### Co je hotové a zůstane

- Validace čísla a textu, idempotency klíč, historie `sms_messages`,
  stavový log, retry endpoint, simulátor pro demo klienty.
- Chybí jediné: `LiveSmsProvider` implementující `SmsProvider.send()` a jeho
  zapojení do `resolveSmsProvider` (plus env proměnné a webhook doruženek).
- Odhadem 1–2 dny práce včetně testů proti sandboxu poskytovatele.

### Co nedělat

Nespouštějte reálné odesílání „na zkoušku“ z produkce. Sandbox režim
poskytovatele je bezpečná varianta; do té doby zůstává SMS jen simulace.

---

## 3. WhatsApp – kód chybí, konfigurace nestačí

### Co dnes kód dělá

`server/whatsapp.ts` má stejnou strukturu jako SMS: jen simulátor,
`resolveWhatsappProvider(false) === null`. `WHATSAPP_ACCESS_TOKEN` kód nečte.

### Co bude potřeba (checklist pro budoucí adaptér)

| Údaj | Příklad / poznámka |
| --- | --- |
| Meta Business účet | ověřený Business Manager |
| WhatsApp Business Account ID (WABA) | ID účtu, ke kterému patří číslo |
| Phone Number ID | ID odesílacího čísla (ne samotné číslo) |
| Trvalý access token | System User token s právem `whatsapp_business_messaging` |
| Ověření webhooku | `verify_token` (vlastní řetězec) + `App Secret` pro `X-Hub-Signature-256` |
| Šablony zpráv | schválené template names a jazykové mutace (mimo 24h okno) |
| Předplatné webhooku | `messages` pole pro doruženky a příchozí zprávy |

### Co je hotové a zůstane

- Validace příjemce a textu, idempotency, historie `whatsapp_messages`,
  stavový log, retry, simulátor.
- Chybí: `LiveWhatsappProvider`, mapování šablon, ověření webhooku
  (`X-Hub-Signature-256`) a doruženky.

### Pozn. k číslům a šablonám

WhatsApp nepovoluje volný text mimo 24hodinové okno – adapter musí umět
poslat schválenou šablonu. To je věc adaptéru, ne konfigurace.

---

## 4. Odchozí hovory – kód chybí, konfigurace nestačí

`server/outbound-calls.ts` má jen simulátor. Produkční hlasová služba
(`client_services.kind = 'voice'`) sama o sobě funkci nezprovozní; nově se
proto nehlásí jako `operational`. Pro živý režim je potřeba adaptér, který
vytvoří hovor (Vapi to umí – `server/vapi.ts` už má REST vrstvu, chybí
napojení na frontu odchozích hovorů) a zpracuje výsledek.

---

## 5. Společná pravidla pro všechny integrace

- Tajemství jen v `.env` na serveru (práva `600`), nikdy v kódu, gitu ani
  v odpovědi API.
- `docker inspect` ukáže env běžících kontejnerů – kdo má Docker socket,
  vidí hesla. Server musí mít jen důvěryhodné administrátory.
- Integrace se ověřuje proti sandboxu poskytovatele, ne na živých zákaznících.
- Reálné zprávy a hovory jen s výslovným svolením provozovatele.
- Po zapnutí zkontrolujte `/api/admin/system` a stav funkce u klienta:
  `operational: true` znamená, že data i adaptér jsou v pořádku.
