# rBoard – provozní příručka (runbook)

> Pro nasazení na cílový server. Ověřené příruční kroky z této relace jsou
> označené „ověřeno lokálně". Kroky vyžadující produkční prostředí jsou
> označené „vyžaduje autorizaci". Tajemství se do tohoto dokumentu nikdy
> neuvádějí; hodnoty patří výhradně do `.env` na cílovém serveru (právy 600).

## 1. Nasazení (cílový server)

Pořadí podle `deploy.sh` a `docs/DEPLOYMENT.md` (vyžaduje autorizaci):

1. `cp .env.example .env` — vyplnit na serveru; nebo `scripts/gen-env.sh` (náhodná hesla). Kontrola jen názvů klíčů: `cut -d= -f1 .env`.
2. `scripts/preflight.sh` — jen čte; nenulový kód = blokátor (např. chybějící proměnná, demo heslo jako produkční).
3. `scripts/deploy.sh` — záloha → build obrazu → start stacku → healthchecky → při selhání rollback.
4. Ověření: `curl -f https://<doména>/healthz` (200, `database:"up"`), `/readyz` (503, pokud je nejstarší čekající úloha starší než 15 min), `scripts/prod-smoke.py` (41 kontrol).
5. Docker stack (`docker-compose.yml`): služby `db` (PG 15, bez publikovaných portů), `redis` (interní síť), `api` (běží migrace při `RBOARD_RUN_MIGRATIONS=true`), `worker` (samostatný proces, `RBOARD_WORKER_ENABLED=true`), `proxy` (Caddy, 80/443), `backup` (profil `ops`).

Důležité env vazby: API běží i migrace i bootstrap administrátora
(`server/start.ts`: čekání na DB → migrace → bootstrap → volitelně demo seed).
Worker migrace **nespouští** (`RBOARD_RUN_MIGRATIONS=false`) — pořadí startu
hlídá compose (`worker` až po zdravém `api`).

## 2. Běžný provoz

| Úkon | Postup |
| --- | --- |
| Zdraví | `/healthz` (DB + fronta + verze buildu), `/readyz`; logy `docker compose logs -f api worker` |
| Záloha | denní cron/timer (viz `deploy/rboard-backup.timer`, `deploy/crontab.example` — 02:30). `scripts/backup.sh`: custom-formát dump, ověření `pg_restore --list`, relativní SHA256, retence 14 dní |
| Kontrola zálohy | adresář obsahuje `.dump` + `.sha256`; mimo cílový server občas ověřit `sha256sum -c` a `pg_restore --list` |
| Restore drill (týdně/měsíčně) | do scratch databáze, nikdy rovnou do produkce (viz oddíl 3) |
| Migrace | automaticky při startu API; ručně `scripts/migrate.sh` (advisory lock, každá migrace v transakci). Druhý běh je no-op (ověřeno testem) |
| Změna sazeb | globální změna **neovlivní** existující klienty (sazby se kopírují při založení klienta). Existujícího klienta přecenit přes jeho řádek sazebníka v administraci |
| Feature toggles | jen administrátor; každá změna končí v auditu (`client.feature_toggled`). Klient si funkce zapnout nemůže (403) |
| Měsíční fakturace | **ručně** — generování faktur je stub. Vystavit dle smlouvy, v administraci označit zaplacené; historii nikdy nemazat |

## 3. Obnova ze zálohy (restore)

`scripts/restore.sh <soubor>.dump` — ověřeno lokálně (včetně zachování grantů).

Pravidla, která se nesmí porušit:

- Obnova běží **jako `rboard_auth`** (vlastník schématu). Nikdy jako
  superuser/`rboard_master` — převzal by vlastnictví tabulek a aplikace by
  ztratila přístup. Skript superusera přímo odmítne.
- Nepoužívat `--no-privileges` ani `--no-owner` měnit svévolně: záloha nese
  GRANTy pro `rboard_app`; bez nich aplikace po obnově neběží.
- Před obnovou skript ověří SHA256 (pokud soubor existuje) a čitelnost archivu;
  bez `FORCE=true` vyžaduje potvrzení. Po obnově běží `scripts/post-restore.sql`
  a `ANALYZE`.
- Postup: zastavit zápisy (api+worker) → obnova → start → `/healthz` →
  přihlášení administrátora → kontrola počtů (klienti/hovory/migrace).

## 4. Incidentní příručka

### Webhook z Vapi vrací 503
Příčina: ani `VAPI_WEBHOOK_SECRET`/`RBOARD_WEBHOOK_SECRET`, ani
`VAPI_WEBHOOK_TOKEN` není nastavený. Doplnit jedno z tajemství a restartovat API.
Endpoint je fail-closed záměrně — 503 znamená „nic jsem nepřijal", ne chybu dat.

### Podepsané webhooly dostávají 401
Postupně ověřit (bez živého hovoru jde o konfiguraci credentialu):
1. HMAC credential ve Vapi má **výchozí** nastavení (sha256, hex,
   `x-signature`, `x-timestamp`, obsah `{timestamp}.{body}`, secret ne-base64).
2. Na asistentovi/čísle/organizaci je nastavené `server.credentialId` právě tohoto credentialu.
3. Server URL míří na nejvyšší prioritu (asistent → číslo → organizace) a je veřejně dosažitelná přes HTTPS.
4. Hodiny serveru jsou synchronizované; tolerance `VAPI_WEBHOOK_TOLERANCE_MS`
   je větší než celková doba retryů (retry zachovává původní timestamp).
5. Za Caddy/proxy se raw body nemění (žádný JSON přepis před podpisem).

### Hovor se neobjevil u klienta / událost je `ignored`
- `webhook_deliveries.error` rozlišuje: neznámý asistent → v rBoardu chybí
  `assistants.external_id` odpovídající ID z Vapi (doplnit/doopravit mapování).
- Nekonzistentní vazba (`failed`) → hovor už existuje u jiného klienta; ruční zásah do vazby asistenta.
- Zkontrolovat `serverMessages` na asistentovi (musí obsahovat `end-of-call-report`).

### Asistent má být pozastavený, ale volá dál
Interní stav není důkaz. Rozhoduje `assistant_remote_state`:
`desired_status` (co chceme) vs. `applied_status` (co Vapi potvrdilo) a `last_error`.
- `applied ≠ desired` + chyby `not_configured` → chybí `VAPI_API_KEY`.
- `invalid` (číslo obsluhuje jiného asistenta) → opravit `phone_number_id`/mapování; opakování nepomůže.
- Dočasné chyby (`http` 5xx/429, network, timeout) se opakují s backoffem; po úspěchu se `applied_status` vyrovná a zapíše auditní stopa systému.

### Fronta se zpožďuje / `/readyz` vrací 503
Běží worker? (`RBOARD_WORKER_ENABLED`, heartbeat soubor `/tmp/rboard-worker-heartbeat`).
Bez workeru se opakování webhooků a synchronizace neprovedou. Zkontrolovat tabulku `jobs` (nejstarší `pending`).

### Nahrávka nejde přehrát (502 od proxy)
Proxy stahuje `recording_ref` s API klíčem; poctivých 502 znamená, že upstream
odmítl (klíč/chybějící oprávnění/odkaz). Ověřit klíč a živě na testovacím hovoru;
presigned URL se nikdy neukládají ani neposílají klientovi.

### SMS/WhatsApp/odchozí hovory „nefungují" v produkci
To je **očekávaný stav** — živý adaptér neexistuje, funkce není `operational`
a odeslání vrací 503. V administraci stav vysvětluje `detail` funkce.
V neprodukčním demo režimu běží simulace a je vždy označená `simulated:true`.

### Přihlášení administrátora po prvním nasazení
Bootstrap běží při startu API z `RBOARD_ADMIN_*`. Odmítá demo hesla a hesla
kratší než 12 znaků. Demo seed (`RBOARD_SEED_DEMO`) se v produkci ignoruje;
účet demo administrátora z seedu neexistuje. Nikdy nenasazovat demo seed do produkce.

## 5. Neprodukční ověření na tomto serveru (současná realita)

Tento Dell server rBoard **nehostuje**; slouží jen jako vývojové prostředí:

```bash
# nástroje jsou uživatelské: Bun v ~/.npm-global/bin, PostgreSQL 18 v ~/.local/pg18
export PATH=$HOME/.npm-global/bin:$PATH
export LD_LIBRARY_PATH=$HOME/.local/pg18/usr/lib/x86_64-linux-gnu
export PGBIN=$HOME/.local/pg18/usr/lib/postgresql/18/bin
bun install --frozen-lockfile
bash scripts/test-db.sh        # lokální PG cluster + migrace testovací DB
bun run test                   # 427 testů (viz RBOARD_TEST_RESULTS.md)
bun run typecheck && bun run lint && bun run build
```

Dev DB a demo data: `scripts/db.sh` (cluster `~/.cache/rboard-pg`, socket
`/tmp/rboard-pg:5433`), `bun run seed:demo` pro demo data, API
`bun run server/index.ts` (vývojově, např. `PORT=3100`). Po ukončení práce lze
cluster zastavit (`pg_ctl -D ~/.cache/rboard-pg stop`) — data zůstanou pro příště.

## 6. Bezpečnostní pravidla provozu

- `.env` jen na serveru, práva 600, nikdy v gitu, logu ani odpovědi API. `docker inspect` ukazuje env kontejnerů — Docker socket = plný přístup k tajemstvím.
- Tři DB role se nesmí slévat: master jen init, aplikace jako `rboard_auth`/`rboard_app`. Migrace role neupravují.
- Nový pohled = `security_invoker = true`, jinak obejde RLS (historický kritický nález, migrace 017).
- Portál nikdy nedostane nákupní cenu, marži, `usage_events.metadata` ani `SELECT *` nad klienty/asistenty (hlídají testy).
- Zápisy chrání `server/origin-guard.ts` (`RBOARD_TRUSTED_ORIGINS` + kontrola `Host`).
- Finanční historii nemazat; opravy účtování řešit novými doklady/operacemi, ne přepisem historie.
- Změny produkční DB, DNS, certifikátů, credentials a živé hovory vyžadují samostatnou autorizaci provozovatele.
