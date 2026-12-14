# rBoard – nasazení na Dell server (14. 12. 2026)

> Skutečné nasazení provedené v této relaci na cílovém serveru. Výsledky
> testů jsou v `RBOARD_DEPLOYMENT_TEST_RESULTS.md`, provoz v
> `RBOARD_PRODUCTION_RUNBOOK.md`, další kroky pro Vapi v
> `RBOARD_VAPI_NEXT_STEPS.md`. Žádné tajemství není v tomto dokumentu.

## Verdikt: DEPLOYED WITH RESTRICTIONS

rBoard běží na Dell serveru v Docker stacku, je dosažitelný přes HTTPS
pouze z localhostu a z Tailscale sítě, má aplikované všechny migrace na
PostgreSQL 15 a prošel smoke testem včetně tenant izolace a rozpočtového
pozastavení. Omezení: přístup jen přes Tailscale (interní Caddy CA),
Vapi není nakonfigurované (žádný klíč ani webhook secret), SMS/WhatsApp/
odchozí hovory jsou pouze simulace a měsíční faktury se generují ručně.

## Identita serveru a prostředí

| Položka | Hodnota |
| --- | --- |
| Hostitel | `rflow-server` (dříve Dell, uživatel `rflowadmin`) |
| OS | Ubuntu 26.04.1 LTS, kernel 7.0.0-30-generic, x86_64 |
| Zdroje | 4 CPU, 15 GiB RAM, kořenový FS 565 GB (495 GB volno při nasazení) |
| Docker | 29.1.3, Compose 2.40.3 |
| Tailscale | 100.84.229.18, MagicDNS `rflow-server.tail315a8d.ts.net` |
| Déle běžící služby (nedotčeny) | Tailscale Funnel na 443 (tailscaled, cíl `127.0.0.1:5555` — konfigurace nezměněna), server-dashboard na `127.0.0.1:8900`, ukončené rFlow kontejnery |

Při inspekci neběžel žádný produkční PostgreSQL ani Redis a žádná jiná
proxy. Firewall (ufw) je nainstalovaný, ale jeho stav bez interaktivního
sudo nelze přečíst — nebyl měněn. Ochrana omezeného přístupu stojí na
bind adresách proxy (localhost + Tailscale IP), nezávisle na firewallu.

## Zdroj a ověřitelnost nasazené verze

- Nasazeno z kanonického klonu `/home/rflowadmin/projects/rBoard`
  (HEAD `21ae316` + lokální ověřené opravy — diff před nasazením zkontrolován,
  přesně odpovídal dříve testovaným změnám; žádný commit ani push se nedělal).
- Jediná dodatečná úprava zdroje před snapshotem: komentář u
  `VAPI_TIMEOUT_MS` v `.env.example` (15000 → 8000, shoda s kódem).
- Snapshot ověřeného zdroje:
  `/home/rflowadmin/projects/rboard-snapshots/rboard-src-20261214T085113Z.tar.gz`,
  SHA-256 `bb4fcbd1cfbb5f9a3e8604289679c56678ecf9a2c33ba7cbd0d76b893f72858c`
  (stejná hodnota je v souboru `rboard-src-20261214T085113Z.tar.gz.sha256`).
- Manifest jednotlivých souborů (199 souborů):
  `/home/rflowadmin/projects/rboard-snapshots/rboard-src-20261214T085113Z.manifest.sha256`.
  Po nasazení ověřeno `sha256sum -c` v kořeni projektu: **všech 199 souborů OK**.
  Nasazovací soubory tohoto serveru (`docker-compose.override.yml`,
  `deploy/Caddyfile.dell`, `.env`, `.env.test-client`, zálohy) nejsou součástí
  snapshotu kódu aplikace a jsou vyjmenované níže.
- Běhová verze aplikace: `RBOARD_VERSION=dell1-20261214` (vidět v `/healthz`).
- Image: `rboard:latest`, ID `92a4468110e9`, 402 MB, build z přesného snapshotu.

## Kontejnery, sítě, volumes, porty

| Kontejner | Image | Stav | Porty |
| --- | --- | --- | --- |
| `rboard-db-1` | `postgres:15-alpine` (PostgreSQL **15.20**) | healthy | žádné publikované (jen síť `rboard_internal`) |
| `rboard-redis-1` | `redis:7-alpine` | healthy | žádné publikované (jen interní síť) |
| `rboard-api-1` | `rboard:latest` | healthy | `3000/tcp` jen uvnitř sítí `internal` + `edge` |
| `rboard-worker-1` | `rboard:latest` | healthy | žádné publikované |
| `rboard-proxy-1` | `caddy:2-alpine` | healthy | `127.0.0.1:80→80`, `127.0.0.1:443→443` (+udp), `100.84.229.18:8443→443` |

Sítě: `rboard_internal` (internal, DB/Redis/worker/API), `rboard_edge` (proxy + API).
Volumes: `rboard_db-data`, `rboard_redis-data`, `rboard_caddy-data`, `rboard_caddy-config`.
Databáze: `rboard` v PG 15.20, role `rboard_master` (init superuser),
`rboard_auth` (vlastník schématu), `rboard_app` (RLS) — hesla jen v `.env` (600).
Migrace aplikovány při startu API: **30/30**, nejvyšší `030_client_delete_grant`.
Pozn.: `100.84.229.18:443` drží tailscaled (Funnel), proto tailnet bind používá 8443.

## Přístup

- Přes Tailscale (zařízení v tailnetu): **https://rflow-server.tail315a8d.ts.net:8443**
- Na serveru / přes SSH tunel: **https://localhost** (případně `ssh -L 443:127.0.0.1:443 rflow-server`)
- TLS: lokální Caddy CA (`tls internal`) — prohlížeč při první návštěvě
  zobrazí varování na interní certifikát. Kořen CA lze z volume vyexportovat:
  `docker compose exec proxy cat /data/caddy/pki/authorities/local/root.crt`
- Přímé volání na IP literál `https://100.84.229.18:8443` z hosta handshake
  selhalo (TLS alert) — používejte jméno výše; localhost i jméno ověřeny 200.
- Veřejná doména zatím neexistuje ani není autorizovaná; DNS, firewall ani
  certifikáty nebyly měněny. Veřejná HTTPS adresa je zbývající krok vlastníka.

## Přihlášení a počáteční identita

- Administrátor: `matyas@recepce.tech` (přejmenováno z bootstrap jména
  14. 12. 2026, nové náhodné 32znakové heslo; v DB jen scrypt hash).
  Heslo je pouze v `.env` na serveru (práva 600); návod k bezpečnému
  přečtení je v `RBOARD_PRODUCTION_RUNBOOK.md`. Demo účty se v produkci nezobrazují
  (`/api/demo-accounts` vrací prázdný seznam — ověřeno).
- `TEST CLIENT` (`test-client@rboard.local`, `data_origin` klienta produkční,
  asistent typu mock/provisioning `TEST-CLIENT-MOCK-001`) byl vytvořen přes
  admin API pro pozdější Vapi test. Jeho přihlášení je v `.env.test-client`
  (600, gitignored) na serveru. **Není zákazník** a nese jen syntetické údaje;
  není to `SPA SPA` ani žádný reálný subjekt.
- Dočasný klient B z testu izolace byl po ověření smazán přes API
  (stopa jen v auditu). V databázi po nasazení: 1 klient (TEST CLIENT),
  2 uživatelé (admin + TEST CLIENT), 3 smoke usage události (mock původ).

## Zálohy

- První produkční záloha: `backups/rboard-20261214T091835Z.dump` (208 kB),
  SHA256 ověřen (`sha256sum -c` OK). Obnova do scratch databáze v produkční
  PG 15 ověřena (počty i granty `rboard_app` sedí), scratch poté smazán.
- Plánování: uživatelský crontab každý den 02:30
  (`docker compose --profile ops run --rm backup`), retence skriptu 14 dní.
  Původní položka crontabu (server-dashboard) zůstala nedotčená.
- Zálohy leží na stejném FS jako aplikace — doporučeno kopírovat mimo server
  (zbývající krok vlastníka; cíl zálohování nebyl zadán).

## Preflight odchylky (očekávané v omezeném režimu)

`scripts/preflight.sh` skončil 2 FAIL / 3 WARN — oba FAIL se týkají jen
veřejné domény a jsou důsledkem zvoleného Tailscale-only režimu:

1. Port 443 hlásí tailscaled na tailnet IP (náš tailnet bind proto používá 8443; localhost 443 je volný a náš).
2. DNS jména míří na tailnet IP, ne na veřejnou IP serveru — veřejný certifikát se záměrně nevydává.

Zbytek preflightu (systém, Docker, `.env` práva i délky hesel, rozdílnost
hesel rolí, produkční příznaky, volné porty 80) prošel. Plný report:
`artifacts/deploy/preflight-20261214T085944Z.txt`.

## Nedotčené sousední systémy

Nebylo měněno: SSH ani Tailscale konfigurace (vč. aktivního Funnel),
firewall, DNS, žádný cizí kontejner/volume/databáze, `/opt/rflow`,
server-dashboard služby ani její cron položka. Git: žádný commit, žádný push.

## Zbývající vstupy vlastníka (konsolidováno)

1. Veřejná doména + DNS záznam + autorizace (pak: `RBOARD_DOMAIN`,
   `RBOARD_PUBLIC_URL`, původní `deploy/Caddyfile`, odstranění override).
2. Vapi API klíč a webhook secret — viz `RBOARD_VAPI_NEXT_STEPS.md`.
3. První přihlášení administrátora (`matyas@recepce.tech`, heslo v `.env`
   na serveru) — účet je nastavený a ověřený; po zavedení plné správy hesel
   hodnotu `RBOARD_ADMIN_PASSWORD` z `.env` odebrat (návod v runbooku).
4. Cíl pro kopírování záloh mimo server.
5. Vlastní pojmenovaní administrátoři (bootstrap účet je zástupné jméno
   na tailnet doméně); po Vapi testu TEST CLIENTa smazat/rotovat.

## Vercel frontend + Tailscale Funnel (2026-12-14)

- Vercel projekt `mates-projects-f1486734/rboard`, produkční URL `https://rboard-lilac.vercel.app` (veřejná, root 200), GitHub propojení `mates732/rBoard` aktivní (auto-deploy při pushi na `main`).
- `vercel.json`: build přes Bun (`bun install --frozen-lockfile`, `bun run build`), rewrites `/api/*`, `/healthz`, `/readyz` → `https://rflow-server.tail315a8d.ts.net:10000/...`, SPA fallback na `/index.html`.
- Dell cesta: Vercel → Funnel `:10000` → `http://127.0.0.1:8081` (Caddy loopback, `deploy/Caddyfile.dell`) → `api:3000`. Původní Funnel `:443` → `127.0.0.1:5555` nedotčen.
- `RBOARD_TRUSTED_ORIGINS` v Dell `.env` obsahuje `https://rboard-lilac.vercel.app` (ověřeno: povolený origin → 401 při špatném hesle, cizí origin → 403).
- Stav: produkce nasazena z CLI (zdroj = commit `c429146` lokálně). Push commitu `c429146` čeká na přidání existujícího deploy klíče `~/.ssh/github_rflow_write.pub` s právem zápisu do repozitáře `mates732/rBoard` (Settings → Deploy keys → Allow write access) vlastníkem na GitHubu; po pushi Vercel automaticky nasadí produkci z Gitu.
- Funnel port 10000 zatím nepovolený (rewrite `/healthz` přes Vercel vrací 502) — vyžaduje `sudo tailscale funnel --bg --yes --https=10000 http://127.0.0.1:8081` od vlastníka.

## Vapi napojení (2026-12-14)

- `VAPI_API_KEY` je vyplněný v Dell `.env` (hodnota se nikam nevypisuje); ověřeno read-only `GET /assistant` + `GET /phone-number` (200) i z kontejnerů api a worker.
- Nález: worker byl jen v síti `internal` bez egressu, takže volání na `api.vapi.ai` selhávala DNS (`EAI_AGAIN`). Oprava: worker má nově i síť `edge` (bez publikovaných portů). Bez toho by rozpočtový pause/resume ve workeru nikdy nefungoval.
- Testovací klient `TEST CLIENT VAPI` (`test-client@rboard.local`, trial, rozpočet 1 000 Kč) a testovací Vapi asistent `TEST rBoard napojení` (`7f0cdaa3-866d-4739-ab8a-40d1578389e0`, gpt-4o-mini) registrovaný v rBoardu; pro test použito volné SIP číslo `85b23778-…` (po testu zase bez asistenta).
- Ověřený cyklus oběma směry přes worker job `vapi.sync_assistant`: resume → číslo přiřadilo asistenta (rBoard `applied=active`, verified), pause → číslo asistenta odpojilo (`desired=applied=paused`, sync confirmed). Žádný z 20 produkčních asistentů v účtu nebyl testem dotčen.
- Zbývá pro příjem hovorových událostí: vyplnit `VAPI_WEBHOOK_SECRET` a nastavit na asistentovi server URL webhooku (cesta přes veřejnou adresu až po povolení Funnel portu 10000).

## Vapi webhook – bezpečnostní ověření (2026-12-14)

- Endpoint: `POST /api/webhooks/vapi` (v produkční cestě `https://rflow-server.tail315a8d.ts.net:10000/api/webhooks/vapi`, příp. přes Vercel rewrite `https://rboard-lilac.vercel.app/api/webhooks/vapi`). Veřejná cesta zatím není povolená (Funnel 10000 čeká na vlastníka) – ověření proběhlo synteticky přes lokální `:8081`.
- `VAPI_WEBHOOK_SECRET` (64 znaků) je v Dell `.env` a po rebuild/recreate běží v API kontejneru. Bez sekretu endpoint fail-closed vrací 503 (ověřeno před načtením do kontejneru).
- Ověření dle oficiální dokumentace Vapi: HMAC-SHA256 hex nad `{x-timestamp}.{raw body}`, hlavičky `x-timestamp` (Unix ms) a `x-signature`; raw body se bere z `express.json` verify callbacku před parse; porovnání přes `crypto.timingSafeEqual`; okno ±5 min (`VAPI_WEBHOOK_TOLERANCE_MS`, neplatná hodnota nově padá na default místo vypnutí okna přes NaN).
- Syntetický důkaz na Dellu: validní podpis → 200 `processed` a hovor+usage uloženy před odpovědí; duplikát → `ignored`, stále 1 hovor/1 usage; špatný podpis, pozměněné tělo, stale timestamp (−1 h), chybějící podpis/hlavička → 401 a nulový zápis; neznámý asistent → 200 `ignored` bez zápisu hovoru; podvržený `client_id` v payloadu se ignoruje (tenant výhradně z `assistants.external_id`); presigned/recording URL se do evidence ukládají jako `[redacted]`; v logách api/worker 0 výskytů sekretu, syntetického markeru ani tokenu. Syntetické řádky po ověření uklizeny.
- Oprava nalezená auditem: end-of-call-report dosud neúčtoval spotřebu do rozpočtu (jen historii hovorů). Ingest nyní pro terminální události s délkou > 0 zapisuje `usage_events` přes `recordBillableUsage` (klíče `vapi:call:<id>`, minuty × sazba klienta, idempotentní) – rozpočtová pauza tak funguje i z reálných hovorů. Regrese kryje 431 testů (nové případy v `tests/vapi-ingestion.test.ts`).
- Ve Vapi dashboardu je potřeba vytvořit HMAC credential se stejným sekretem (SHA-256, hex, `x-signature`, `x-timestamp`, `{timestamp}.{body}`, secretIsBase64 OFF) a přiřadit ho jako `server.credentialId` + `server.url` na asistentovi. Retry `backoffPlan` musí mít celkový delay kratší než toleranční okno (default 5 min), jinak nastavit `VAPI_WEBHOOK_TOLERANCE_MS` větší.
