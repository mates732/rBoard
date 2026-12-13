# Technický dluh – rTech 1.0

> Stav k 8. 12. 2026. Nalezené problémy jsou seřazené podle dopadu. Co je
> opravené, je označené **Opraveno** s odkazem na migraci nebo test.

## Legenda

| Priorita | Význam |
| --- | --- |
| **Kritická** | Únik dat, ztráta dat nebo nefunkční jádro. |
| **Vysoká** | Chybná funkce nebo bezpečnostní slabina s reálným dopadem. |
| **Střední** | Omezuje provoz nebo údržbu, obejít se dá. |
| **Nízká** | Kosmetika, hygiena kódu. |

---

## 1. Kritické

### 1.1 Pohledy obcházely RLS — **Opraveno**

**Problém.** Čtyři pohledy (`client_activity`, `client_budget_status`,
`assistant_remote_status`, `vapi_webhook_health`) byly vytvořené bez
`security_invoker`. PostgreSQL 15 je spouštěl právy vlastníka `rboard_auth`,
který RLS nepodléhá. Klientská role `rboard_app` přes `client_activity` viděla
všech 3 763 hovorů šesti klientů.

**Dopad.** Přes API nic neunikalo jen proto, že každý portálový dotaz měl navíc
`WHERE client_id = <ze session>`. Jedno zapomenuté `WHERE` v budoucím
endpointu = únik dat všech klientů.

**Oprava.** Migrace `017_views_respect_rls.sql`: `security_invoker = true` u
tří pohledů, u `vapi_webhook_health` navíc `REVOKE` pro `rboard_app`, a zúžení
`EXECUTE` na `client_effective_rates()`.

**Testy.** `tests/db-isolation.test.ts` (5 testů) – čte přímo jako `rboard_app`
s `app.client_id` a ověřuje, že cizí řádky nejsou vidět a že provozní pohled
je nedostupný.

**Zbytkové riziko.** Nový pohled musí `security_invoker` dostat taky. Test
kontroluje jen existující čtyři; přidání dalšího pohledu test nezachytí.

---

## 2. Vysoké

### 2.1 Vapi ingestion není ověřený reálným provozem

**Problém.** Webhook, přepis, nahrávka i proxy jsou ověřené jen testy a ručně
podepsanými vzorky. Nikdy nedorazil skutečný webhook z Vapi a proxy nikdy
nestahovala reálný soubor.

**Dopad.** Chyba v mapování polí nebo v autentizaci se projeví až v produkci.
Do té doby se „funkční“ tváří jen test.

**Stav.** Blokováno do Fáze 8 (reálná integrace). Do té doby se nesmí tvrdit,
že integrace funguje.

### 2.2 Worker je v dev vypnutý, opakování se neprovedou

**Problém.** `RBOARD_WORKER_ENABLED` je ve výchozím stavu `false`. Ingestion
běží inline, ale když se zápis nepovede, událost se zařadí do fronty a bez
workeru tam zůstane.

**Dopad.** V dev i v nasazení bez worker kontejneru se selhané webhooky
neopakují. Fronta roste, `/readyz` začne hlásit `queue_lagging`.

**Náprava.** Vždy provozovat worker kontejner (compose ho má). V dev zapnout
`RBOARD_WORKER_ENABLED=true`, pokud se testuje opakování.

### 2.3 Fakturace negeneruje měsíční faktury

**Problém.** `billing.generate_monthly` je stub, který jen loguje. Faktury
vznikají ručně nebo ze seedu.

**Dopad.** Bez ručního zásahu nevznikne měsíční faktura. Pro SaaS je to
blokující pro provoz, ne pro vývoj.

### 2.4 Žádná automatizace údržby fronty

**Problém.** `maintenance.retention` existuje, ale nikdo ho neplánuje. Úlohy
`usage.recompute_limits` a `notifications.email` jsou stuby.

**Dopad.** Staré úlohy zůstávají ve frontě; upozornění na 75/90/100 % rozpočtu
se neposílají e-mailem.

---

### 2.5 Horizontální přesah administrace na mobilu — **Opraveno**

**Problém.** Na 390 px přetékal přehled administrace o 41 px a tab „Rozpočet“
v detailu klienta o 35 px. Příčina: karty jsou položky gridu a grid item má
výchozí `min-width: auto`, takže široká tabulka uvnitř (`.table-wrap` s
`overflow-x: auto`) kartu roztáhla přes viewport.

**Oprava.** `src/index.css`: `.card { min-width: 0 }` a
`.grid > *, .stack > *, .grid-main > * { min-width: 0 }`. Tabulka se teď
posouvá uvnitř karty, dokument ne.

**Ověřeno.** `artifacts/qa/phase-1/qa.mjs` – po opravě `over=0` na všech
42 kombinacích stránka × šířka.

---

## 3. Střední

### 3.1 SMS, WhatsApp, odchozí hovory i automatizace běží jen v simulaci

**Problém.** SMS i WhatsApp mají hotovou celou cestu (schéma, události,
rozhraní poskytovatele, simulátor, portál, admin), ale žádný reálný
`SmsProvider` ani `WhatsappProvider`. `configured` zůstává `false`, dokud
neexistuje aktivní produkční služba, a `resolveSmsProvider(false)` /
`resolveWhatsappProvider(false)` vrací `null`. Doruženky, příjem ani potvrzení
o doručení v produkci tedy nemají webhook.

**Dopad.** Zprávy se nikam neodesílají. Simulace je označená v UI i v auditu a
v produkci se nezapne. Odchozí hovory jsou hotové ve stejném duchu – vlastní
tabulka, deterministický simulátor, portál i admin – ale také bez poskytovatele.
Automatizace jsou od 2D simulované: engine umí A (SMS), B (WhatsApp),
E (naplánovaný hovor), C (rezervace termínů) a D (interní CRM handoff), ale
žádné workflow nedosáhne na produkční credentials. Termín nikdy neopustí
databázi a handoff zůstává interní frontou, ne napojením na cizí CRM.

**Stav.** Reálná brána patří do Fáze 8. Do té doby se nesmí tvrdit, že SMS,
WhatsApp ani odchozí hovory fungují v produkci.

### 3.1b Odchozí hovory nejsou propojené se skutečným hovorem

**Problém.** `outbound_calls` je samostatná tabulka a `call_id` zůstává v 2C
vždy `NULL`. Neexistuje plánovací worker, který by požadavek odeslal, ani
mapování odpovědi poskytovatele zpět na řádek. Activity Center proto zobrazuje
simulovaný požadavek, ne provedený hovor.

**Dopad.** Po zapnutí reálné integrace bude potřeba doplnit adaptér, idempotentní
odeslání, webhook a párování `call_id`. Do té doby každá obrazovka nese
„Simulováno“ a API vrací `feature_disabled`, pokud klient není demo.

**Stav.** Záměrně mimo rozsah 2C; patří do Fáze 8.

### 3.1c Test odchozích hovorů závisí na seedovaném asistentovi

**Problém.** `filtr asistenta vrátí jen jeho hovory` v `tests/outbound-calls.test.ts`
očekává, že všichni asistenti v odpovědi patří filtrovanému klientovi. Při
prvním běhu na čerstvě založené `rboard_test` test selhal – v odpovědi byl
asistent jiného klienta. Po předchozím běhu ostatních souborů prochází.

**Dopad.** Výsledek závisí na tom, jaká data v `rboard_test` zůstala
z předchozích testů, ne na pořadí provedení. Nejde o vadu engine ani
produkčního kódu. Oprava patří do samostatného úklidu testů: test si má
založit vlastní asistenty a filtrovat podle nich, ne podle toho, co
v databázi zbylo.

**Stav.** Zdokumentováno, neopraveno. Stage 4 na tomto prostředí prošla
414/414 i po opakovaném běhu; před vydáním se má sada přesto spustit na nové
databázi, aby se tento šum nepletl se skutečnou regresí.

### 3.2 Simulátory jsou tři samostatné stránky, Vapi žádný nemá

**Problém.** Admin má oddělený „SMS simulátor“, „WhatsApp simulátor“ a
„Odchozí hovory“; všechny umí vlastní scénáře, ale nesdílejí komponenty ani
scénáře. Pro Vapi UI není – vzorky se posílají ručním skriptem.

**Dopad.** Nový kanál znamená další kopii stránky. Chybí jednotné rozhraní
simulátoru a společná sada scénářů (roadmapa 4.5/4.6).

### 3.3 Hledání v Activity Center jen podle čísla

**Problém.** `q` porovnává `caller_number` a `recipient_number`, ne přepis ani
shrnutí.

**Dopad.** Klient nenajde hovor podle obsahu. Menší UX dluh.

### 3.4 Analytika nemá samostatnou sekci

**Problém.** KPI a měsíční řady jsou v přehledech, ale `advanced_analytics`
nemá vlastní stránku ani export.

**Dopad.** Chybí historické trendy nad rámec přehledu.

### 3.5 Redis běží, ale nepoužívá se

**Problém.** Compose spouští Redis s heslem, kód ho nečte (`config.redis.url`
nikdo nepoužívá).

**Dopad.** Zbytečná služba a tajemství k údržbě. Buď se využije pro cache, nebo
se má z compose odstranit.

### 3.6 `withTenant` serializuje dotazy

**Problém.** Jedno `pg` spojení neumí paralelní dotazy, takže `Promise.all`
uvnitř `withTenant` se fakticky řadí za sebe.

**Dopad.** Vyšší latence u endpointů se souběžnými dotazy. Řešení by bylo
více spojení na transakci, což by komplikovalo RLS kontext.

### 3.7 Rate limit přihlášení je jen v paměti

**Problém.** `loginBlocked`/`noteFailedLogin` drží počty v `Map` na instanci.

**Dopad.** Po restartu se počty ztratí a při více instancích se limit násobí.
Pro jeden kontejner dostačuje.

### 3.8 Testy neověřují nově přidané pohledy

**Problém.** `tests/db-isolation.test.ts` pokrývá čtyři konkrétní pohledy.

**Dopad.** Nový pohled bez `security_invoker` test nezachytí. Vhodné doplnit
test, který projde `pg_class` a ověří `security_invoker` u všech pohledů.
`client_activity` byl v migraci 022 znovu vytvořený a `security_invoker` dostal
ručně – test to nehlídá.

### 3.9 WhatsApp nemá živou bránu ani webhook

**Problém.** `receiveWhatsapp` je služba, kterou dnes volá jen admin simulátor
(`POST /api/admin/whatsapp/inbound`). Veřejný webhook pro Meta Cloud API
s ověřením podpisu neexistuje, stejně jako šablony, média a 24hodinové okno.

**Dopad.** Příchozí zprávy v produkci nikam nedorazí. Patří do Fáze 8.

---

## 4. Nízké

### 4.1 Demo data se po čistém clusteru musí naseedovat

Dev databáze v `~/.cache/rboard-pg` je po čistém clusteru prázdná; bez
`seed({ force: true })` se nelze přihlásit. Není to chyba produktu, ale past
pro vývojáře.

### 4.2 Vite hlásí „port 3000 in use“

Dev server Vite+ vypisuje varování o obsazeném portu, i když se přepne na
`0.0.0.0:3000`. Kosmetické.

### 4.3 Dokumentace byla roztroušená v `AGENTS.md`

 Historické poznámky jsou v `AGENTS.md`; čtyři dokumenty ve `docs/` je
 sjednocují. `AGENTS.md` zůstává jako poznámkový blok.

### 4.4 Seed obsahuje ukázkové chybové služby

`server/seed.ts` zakládá službu se stavem `error` a textem „Webhook pro
kalendář neodpovídá (503)“. Je to demo, ale může mást při pohledu na data.

---

## 5. Co bylo opraveno dřív (kontext)

Tyto body nejsou otevřené, ale je dobré vědět, že existovaly:

- `?page=abc` shazovalo portál na 500 (`bigint NaN`) → validace `parsePage`.
- Portál posílal nákupní cenu a marži → `clientMonthlySeries()` bez nich.
- `SELECT *` v portálu → jmenovité sloupce a DTO.
- Oslovení „Dobrý den, MUDr.“ → `src/names.ts` přeskakuje tituly.
- Vodorovné posouvání na mobilu → skrytí jména v hlavičce pod 860 px.
- Historie rozpočtu nešla sečíst → dopočet u starých událostí.
- Detail interakce vracel URL poskytovatele → proxy endpoint.
- `calls.outcome` NOT NULL bránil průběžnému záznamu → migrace 016.

---

## 6. Souhrn podle priority

| Priorita | Otevřeno | Opraveno v této fázi |
| --- | --- | --- |
| Kritická | 0 | 1 (pohledy a RLS) |
| Vysoká | 4 | 0 |
| Střední | 9 | 0 |
| Vysoká – opraveno | — | 2.5 (mobilní přesah) |
| Nízká | 4 | 0 |

**Doporučené pořadí:** 2.2 (worker) a 3.8 (test pohledů) jsou levné a snižují
riziko. 2.1, 3.9 a 2.3 patří do Fáze 8, respektive do fáze fakturace.
