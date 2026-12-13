# Audit produkční připravenosti rBoardu

Datum: 11. 12. 2026 · Rozsah: celá aplikace (API, portál, admin, DB, nasazení) · Prostředí: izolovaná vývojová DB `rboard` a `rboard_test`, lokální PostgreSQL 15, žádné externí služby.

## A. Rozsah a metoda

Audit nebyl code review. Aplikace běžela, testy se spouštěly proti izolované databázi a proti běžícímu serveru se posílaly adversariální požadavky. Každý nález má reprodukci, opravu v kódu a regresní test.

Mimo rozsah: živé volání Vapi, odesílání SMS a WhatsApp zpráv. V prostředí nejsou produkční credentials a audit nesmí odesílat reálné zprávy.

## B. Prostředí a reprodukce

- Node/Bun: Bun 1.4.5, PostgreSQL 15 (`/usr/lib/postgresql/15/bin`).
- Spuštění: `bun run scripts/dev.ts` s `RBOARD_SEED_DEMO=true`, worker vypnutý.
- Testovací DB: `bash scripts/test-db.sh` (drop + 30 migrací od nuly).
- Demo účty: admin `majitel@recepce.tech` / `Admin123!`, klient `martin@fitline.cz` / `Klient123!` (jen mimo produkci).
- Probe skripty: `artifacts/qa/attack.mjs`, `artifacts/qa/budget-probe.mjs`, `artifacts/qa/webhook-probe.mjs`.

## C. Funkční E2E

| Oblast | Výsledek |
|---|---|
| Přihlášení admina i klienta, session cookie, odhlášení | PASS |
| Admin přehled, klienti, sazebník, spotřeba, fakturace, audit | PASS |
| Portál: přehled, asistenti, hovory, spotřeba, rozpočet, fakturace, nastavení | PASS |
| Založení klienta s asistentem a sazbami, úprava, archivace, smazání prázdného klienta | PASS (smazání opraveno, viz H3) |
| Rezervace a CRM fronta (Stage 4) | PASS, 414 testů z dřívějška + nové |
| Uložení kontaktních údajů klientem | PASS (opraveno, viz H1) |
| Webhook Vapi: platný podpis, replay, neznámý asistent, odmítnutí | PASS (16/16, viz H6) |

## D. Bezpečnost a autorizace

Proti běžícímu serveru prošlo 56/56 kontrol:

- Authz matice: 13 admin cest × anon (401) a klient (403) — všechny správně.
- IDOR: klient A nedostane aktivitu, nahrávku ani asistenta klienta B (404).
- SQL injection v `page` → 400, žádná 500.
- Validace: rozbitý JSON 400, špatné typy 400, přes dlouhý text 400, tělo > 5 MB 413.
- Webhook: bez podpisu, špatný podpis i starý timestamp → 401.
- Hlavičky: CSP, `nosniff`, `X-Frame-Options: DENY`, žádný CORS wildcard, žádné `X-Powered-By`.
- Cookie: `HttpOnly`, `SameSite=Lax`, v produkci `Secure`.
- Login rate limit: 8 pokusů / 10 min → 429.
- Cross-site zápis: cizí `Origin` → 403, same-origin projde (nově, viz H4).
- Portál nikdy nevrací `costCzk`, `revenueCzk`, metadata usage, konfiguraci asistenta ani poznámky klienta.

Omezení: rate limit je in-memory, tedy per instance. Při více replikách API je potřeba sdílený store.

## E. Data, RLS a migrace

- Čistá DB: všech 30 migrací proběhne od nuly, 36 tabulek, 68 politik.
- Bez RLS jsou jen `app_meta`, `jobs`, `sessions` — záměrně; `jobs` a `sessions` používá jen auth pool, `app_meta` jen čte a jako jediná má grant i pro `rboard_app`.
- Tenant bez kontextu nevidí nic (0 řádků), admin kontext vidí data.
- Záloha a obnova: `pg_dump` custom formát, `pg_restore` + `scripts/post-restore.sql`; po obnově 7 klientů, 3 935 hovorů a 860 usage událostí, aplikační role má přístup, tenant nevidí cizí data.
- Migrace jsou idempotentní a spouští se pod advisory lockem.

## F. Finanční integrita

Proti běžícímu serveru (7/7):

- 6 paralelních událostí při rozpočtu 30 Kč: právě 3× 201 a 3× 402, nikdy víc než rozpočet.
- 402 nese `code: over_budget_blocked` a stav rozpočtu.
- Duplicitní `external_id` → 200 `duplicate`, spotřeba se nezmění.
- Testy pokrývají i post-budget režim, obnovu v novém období a souběh duplicit.

## G. Odolnost a chybové stavy

- Rozbitý JSON a překročený limit těla už nevrací 500, ale 400/413.
- Neexistující API cesta → 404 JSON, ne HTML.
- Neúspěšný upstream nahrávky → 502/504, proces nespadne.
- Graceful shutdown zavírá oba DB pooly (nově, viz H5).
- Health: `/healthz` a `/readyz` rozlišují DB, migrace a zpoždění fronty.

## H. Nalezené a opravené vady

1. **Uložení nastavení z portálu padalo na 500.** RLS politika `clients_tenant` měla `WITH CHECK (app_is_admin())` a auditní zápis blokovala `audit_log_admin`. Oprava: migrace 029 (vlastní řádek, trigger povolí jen kontaktní sloupce, INSERT policy pro vlastní audit). Test: `tests/portal-settings.test.ts`.
2. **Chyby parseru vracely 500.** Oprava: `server/http-errors.ts`. Test: `tests/http-errors.test.ts`.
3. **Smazání prázdného klienta vždy 500** — `rboard_app` neměl DELETE. Oprava: migrace 030. Test v `tests/clients.test.ts`.
4. **`RBOARD_TRUSTED_ORIGINS` se nikdy nečetl** a chyběl guard proti cross-site zápisu. Oprava: `server/origin-guard.ts` + middleware. Test: `tests/origin-guard.test.ts`. Při ověření v preview jsem zároveň opravil false positive, kdy se same-origin preview lišil od `RBOARD_PUBLIC_URL`.
5. **Shutdown nezavíral aplikační pool.** Oprava: `closePools()` v `server/db.ts`.
6. **Do `recording_ref` se ukládala podepsaná URL** i s tokenem. Oprava: `looksSigned()` v `server/vapi-ingest.ts`; efemérní odkaz se neuloží, stabilní reference ano. Test ve `tests/vapi-ingestion.test.ts`.
7. **Drobnost v UI:** „-57 %“ se na 390 px lámalo na dva řádky. Oprava: `nowrap` na hodnotu delta.

## I. Nasazení a provoz (Docker validace)

Ověřeno 11. 12. 2026 v izolovaném Linux prostředí: Docker 20.10.24, Compose
v2.29.7, image `rboard:latest` (268 MB, `oven/bun:1.4-alpine`).

| Krok | Výsledek |
| --- | --- |
| `docker build` | PASS po opravě Dockerfile (viz I1) |
| `docker compose up -d` | PASS: api/db/redis/worker healthy, proxy běží |
| Healthchecky | PASS: `/healthz` `database: up`, worker heartbeat 1 s |
| Migrace v kontejneru | PASS: 30 migrací, poslední `030_client_delete_grant` |
| Role a RLS | PASS: `rboard_master` superuser, `rboard_auth`/`rboard_app` bez superuseru, 0 tabulek s RLS bez politiky |
| Admin i klientský login přes Caddy | PASS: 15/15 (`artifacts/qa/deploy-check.py`) |
| HTTPS a hlavičky | PASS: HTTP→HTTPS 308, CSP, HSTS, nosniff, X-Frame-Options DENY |
| Demo účty | PASS: `/api/demo-accounts` → `{"accounts":[]}` |
| Záloha | PASS: `docker compose run --rm backup`, checksum ověřen mimo kontejner |
| Obnova | PASS: nová DB, 30 migrací, granty `rboard_app`, tenant izolace po obnově |
| Žádné tajemství v image ani v logech | PASS: `artifacts/qa/secret-scan.py`, 0 nálezů |
| SMS/WhatsApp/odchozí hovory bez adaptéru | PASS: nehlásí `operational`, odeslání skončí 403 (`artifacts/qa/channel-gate-probe.py`) |

Porty: publikuje jen proxy (80/443). `db` ani `redis` nemají port na hostiteli.
Testovací DB pro obnovu byla po ověření smazaná; produkční volume zůstalo nedotčené.

### Vady nalezené a opravené během Docker validace

1. **`bun install --production=false` v Dockerfile** — Bun 1.4 bere `--production`
   jako přepínač, ne hodnotu; build spadl. Opraveno na `bun install --frozen-lockfile`
   ve fázi buildu a `--production` ve fázi runtime závislostí.
2. **Worker healthcheck v Compose** — neescapovaný `$((…))` rozbil interpolaci a
   `docker compose up` skončil chybou. Opraveno na `$$(( … ))`.
3. **Checksum zálohy obsahoval absolutní cestu** `/backups/…`, takže ověření
   `sha256sum -c` mimo kontejner selhalo. Nyní se ukládá relativní název.
4. **`ANALYZE` po obnově** se pokoušel i o systémové katalogy a pod `rboard_auth`
   varoval „only superuser“. Nyní analyzuje jen tabulky schématu `public`.
5. **`configured` nebral v potaz existenci adaptéru** — produkční řádek
   `client_services` stačil k tomu, aby se SMS/WhatsApp/odchozí hovory hlásily
   jako `operational`, přestože kód umí jen simulátor. Přidáno `adapter_ready`
   (jediný seznam `LIVE_ADAPTERS`); `operational = enabled && implemented &&
   configured && adapter_ready`. Vysvětlení v UI říká pravdu: „chybí živý
   adaptér“, ne „chybí nastavení“. Test v `tests/feature-registry.test.ts`.
6. **`RBOARD_WEBHOOK_SECRET` z `.env.example` kód nečetl** — webhook poslouchal
   jen `VAPI_WEBHOOK_SECRET` a s tímto nastavením vracel 503. Doplněn alias a
   `.env.example` srovnán s kódem (Vapi proměnné, worker, migrace).

### Co zůstává neověřené (a nesmí se vydávat za prošlé)

- **Let's Encrypt certifikát**: v izolovaném prostředí byla doména `localhost`
  se self-signed certifikátem. Ověřeno jen HTTPS přes Caddy, ne vydání
  veřejného certifikátu.
- **Živé Vapi volání a přehrání nahrávky**: chybí `VAPI_API_KEY` a svolení
  volat externí službu. Webhook s vypočítaným HMAC podpisem ověřen (16/16).
- **SMS, WhatsApp, odchozí hovory**: živý adaptér v kódu neexistuje
  (`resolve*Provider(false)` vrací `null`). Checklist credentials a rozsah
  práce viz `docs/INTEGRATIONS.md`. Konfigurací je zapnout nelze.
- **Vydání/rotace tajemství a přístup k Docker socketu** jsou provozní věci
  hostitele; `docker inspect` env kontejnerů vidí každý s přístupem k socketu.

Známý dluh: `bun run lint` hlásí stylové chyby (`no-base-to-string`,
`no-floating-promises`). Není to blocker. Zbytek viz `docs/TECHNICAL-DEBT.md`.

## J. Verdikt

**CONDITIONALLY READY — deployment blockers uzavřené, čeká se na credentials**

Docker build, start celého stacku, healthchecky, migrace, login přes skutečný
reverse proxy, záloha i obnova v deployment prostředí jsou ověřené a prošlé.
Všech sedm nalezených vad je opravených s regresními testy (427/427 zelených).

Podmínky pro kontrolované produkční nasazení:

1. Na cílovém serveru nastavit doménu a nechat Caddy vydat Let's Encrypt
   certifikát (v izolaci nešlo).
2. Dostat `VAPI_API_KEY` a webhook secret; ověřit jeden testovací webhook
   z Vapi Dashboardu. Vapi je jediná integrace připravená bez změny kódu.
3. SMS, WhatsApp a odchozí hovory **nezapínat** – chybí živý adaptér. Funkce
   se správně nehlásí jako provozuschopná. Rozsah práce: `docs/INTEGRATIONS.md`.
4. Pro více instancí API přesunout login rate limit do sdíleného store
   (dnes in-memory, per instance).

Body 1–2 jsou provozní úkony na hostiteli, ne vady kódu. Aplikace je
připravená na kontrolované nasazení; plně ověřený produkční provoz vyžaduje
živé integrace s reálnými credentials.

**Produkční nasazení na veřejnou doménu nebylo provedeno** – v prostředí, kde
audit vznikl, není cílový server, DNS ani veřejné porty 80/443. Sekce K
popisuje, co bylo místo toho ověřeno a co musí provést operátor na serveru.

## K. Kontrolované nasazení – stav k 11. 12. 2026

### Co brání spuštění proti produkci z tohoto prostředí

| Podmínka | Stav |
| --- | --- |
| Cílový server (SSH, IP) | **není k dispozici** – workspace je izolovaná VM bez přístupu k hostiteli |
| Kontrola DNS domény | **není** – doménu nespravuje tento workspace |
| Veřejné porty 80/443 z internetu | **ne** – preview je dostupné jen přihlášenému vlastnímu účtu |
| Let's Encrypt certifikát | **nelze vydat** bez veřejné domény mířící na server |

Z těchto důvodů **nelze tvrdit, že je aplikace nasazená na produkční doméně.**
Nebylo by to ověřené tvrzení, ale domněnka.

### Co bylo místo toho ověřeno (skutečné běhy, ne odhad)

1. **Preflight na tomto stroji** – `scripts/preflight.sh` doběhl a správně
   označil prostředí jako nevhodný cíl: 1 blokátor (`RBOARD_DOMAIN=localhost`)
   a 6 varování (volné místo, NTP, zálohy na stejném filesystému, chybějící
   firewall). Report: `artifacts/deploy/preflight-*.txt`. Skript tedy blokátor
   pozná, nezastaví se až u selhaného certifikátu.
2. **Celý deploy skript** – `scripts/deploy.sh` proběhl end-to-end: záloha
   s ověřeným checksumem, build, označení předchozího image pro rollback,
   start stacku, healthchecky api/worker/proxy, ověření `/healthz` a `/readyz`
   přes Caddy a kontrola, že běží právě nasazená verze
   (`20261211T145519Z`). Výstup: `Nasazeno: 20261211T145519Z`.
3. **Produkční smoke test** – `scripts/prod-smoke.py` provedl 41 kontrol:
   **38 prošlo, 0 selhalo, 3 přeskočeny**. Přeskočené jsou právě ty, které
   vyžadují veřejnou doménu: DNS, TLS certifikát a HTTP→HTTPS přesměrování.
   Report: `artifacts/deploy/smoke-20261211T145359Z.md`. Mezi prošlými:
   admin i klientský login, cookie `HttpOnly`/`Secure`/`SameSite`, admin
   přehled, portál bez nákladů, izolace tenantů (403/401), cizí Origin 403,
   rozpočet (6 souběžných událostí → 3× 201 a 3× 402, spotřeba 12 Kč z 30),
   trvalost dat po restartu API, worker healthy s čerstvým heartbeat a reálné
   spuštění zálohy se shodným checksumem.
4. **Generátor produkčního `.env`** – `scripts/gen-env.sh` vytvořil v testu
   `.env` s právy 600, pěti různými hesly (40/40/40/40/24 znaků) a správnou
   veřejnou URL.
5. **Opravy konfigurace pro produkci** (bez architektonických změn):
   healthcheck proxy (dřív se tvářila jako „up“ bez kontroly), `stop_grace_period`
   60 s u PostgreSQL (dřív hrozil SIGKILL při restartu), `no-new-privileges`
   u api/worker/proxy, oddělení `adapter_ready` ve stavu funkcí.

### Co musí provést operátor na skutečném serveru

```bash
git clone https://github.com/mates732/rBoard.git /opt/rboard && cd /opt/rboard && mkdir -p backups
./scripts/gen-env.sh board.vasedomena.cz majitel@vasedomena.cz
# doplnit VAPI_API_KEY, případně RBOARD_ADMIN_EMAIL
./scripts/preflight.sh          # musí skončit "0 blokátorů"
./scripts/deploy.sh
./scripts/prod-smoke.py https://board.vasedomena.cz
```

Tři kontroly, které zde byly přeskočené, se na serveru spustí automaticky.
Teprve jejich PASS znamená ověřené produkční nasazení.

### Omezení, která zůstávají i po nasazení

- SMS, WhatsApp a odchozí hovory nemají živý adaptér – nezapínat
  (`docs/INTEGRATIONS.md`).
- Vapi je připravené, ale bez `VAPI_API_KEY` a jednoho testovacího webhooku
  není živý provoz ověřený.
- Login rate limit je in-memory, tedy per instance.
- Zálohy na stejném disku nechrání před výpadkem – kopírovat mimo server.

### Obnova po havárii (stručně)

1. Obnovit projekt a `.env` (`.env` je v záloze mimo server, nikdy v gitu).
2. `./scripts/deploy.sh --no-build` (nebo `docker compose up -d`).
3. Zastavit api a worker, obnovit databázi:
   `docker compose run --rm --entrypoint bash -e FORCE=true backup /scripts/restore.sh /backups/rboard-<čas>.dump`
4. `docker compose up -d api worker`, pak `./scripts/prod-smoke.py https://<doména>`.
5. Ověřit, že report nehlásí FAIL, a zkontrolovat `/healthz`.
