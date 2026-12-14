# rBoard – výsledky testů nasazení na Dell (14. 12. 2026)

> Důkazy z této relace: PG15 kompatibilita, build, preflight a live smoke
> proti nasazené instanci (ne proti dev prostředí). Obecné testy aplikace
> viz `RBOARD_TEST_RESULTS.md`.

## 1. PostgreSQL 15 kompatibilita (brána před nasazením)

Izolovaný kontejner `rboard-pg15-check` (`postgres:15-alpine` = **PostgreSQL 15.20**),
socket `/tmp/rboard-pg15:5433`, po ověření kontejner, volume i socket smazány.

| Ověření | Výsledek |
| --- | --- |
| `SELECT version()` | PostgreSQL 15.20 on x86_64-linux-musl |
| Migrace na čerstvém clusteru | 30/30 (test-db vytvořilo role `rboard_auth`/`rboard_app` i DB) |
| Celá testovací sada `bun run test` proti PG 15 | **427 pass / 0 fail**, 1736 assertions, 117,6 s |
| Backup/restore nativně v PG 15 | dump `rboard_test` 213 619 B, SHA-256 `d195ae8fdb9e6ef7b81eeb7f908c636cce5d007e3b09aa5f044d4227ad89beb2`; obnova jako `rboard_auth` do scratch DB OK |
| Po obnově v PG 15 | migrations=30 (max `030_client_delete_grant`), `rboard_app` SELECT i DELETE na `clients` = true, RLS zapnuté na 32 tabulkách, 68 politik, 103 indexů, 4 pohledy se `security_invoker=true` |

Závěr: kód je kompatibilní s PG 15 beze změn migrací. Produkční databáze
byla založena čistá (žádný import dev/test dat).

## 2. Build a start stacku

| Krok | Výsledek |
| --- | --- |
| `docker compose config` (s override) | OK; proxy bindy potvrzeny v renderovaném configu (127.0.0.1 a tailnet IP) |
| `docker compose build api` | OK, image `rboard:latest` ID `92a4468110e9` (402 MB) z image buildu v `Dockerfile` (deps → build `bun run build` → prod-deps) |
| Preflight | 2 FAIL / 3 WARN — oba FAIL jsou důsledkem Tailscale-only režimu (viz `RBOARD_DELL_DEPLOYMENT.md`); produkční `.env` jinak prošel (40znaková hesla, tři různá DB hesla, práva 600) |
| Start API | migrace 001…030 aplikovány, bootstrap admin účtu vytvořen, `GET /healthz` 200 `{database:"up", version:"dell1-20261214"}` |
| Zdraví kontejnerů | db/redis/api/worker/proxy všichni `healthy` (worker heartbeat soubor + queue stav `idle`) |
| Frontend přes proxy | `GET /` 200 text/html; JS asset `/assets/index-*.js` 200 (570 kB). Prohlížečové QA neproběhlo — na hostiteli chybí Chromium; ověřeno HTTP chováním |
| Manifest zdroje po nasazení | `sha256sum -c` 199/199 OK |

## 3. Přístupnost proxy

- `https://localhost/healthz` → 200 (po doplnění `localhost` site bloku do `deploy/Caddyfile.dell` a restartu proxy).
- `https://rflow-server.tail315a8d.ts.net:8443/healthz` → 200 s týmž JSON.
- `https://100.84.229.18:8443/healthz` z hosta → TLS alert (internal error). Jméno funguje, IP literál se nedoporučuje; příčina nebyla dále řešena, protože jméno je kanonická přístupová cesta.
- Certifikáty vystavil lokální Caddy CA (log `certificate obtained successfully … issuer local` pro obě jména).

## 4. Live smoke proti nasazené instanci (HTTPS, produkční DB)

Provedeno přes `https://localhost` s reálnými session cookies; syntetická
data (TEST CLIENT + dočasný klient B, mock asistent, mock usage). Bez
externí komunikace a bez Vapi klíče.

| # | Kontrola | Výsledek |
| --- | --- | --- |
| 1 | Frontend odpovídá | 200 HTML + JS asset 200 |
| 2 | Admin login (bootstrap účet z `.env`) | 200 |
| 3 | Admin dashboard `GET /api/admin/overview` | 200 |
| 4 | Vytvoření syntetického klienta (TEST CLIENT, rozpočet 100 Kč) | 201 |
| 5 | Přidružení asistenta (mock původ, provisioning, `TEST-CLIENT-MOCK-001`) | 201 |
| 6 | Přihlášení klienta + portál (`/overview`, `/budget`, `/assistants`) | 200 / 200 / 200; v rozpočtu jen prodejní sazby (klíče budget/history/rates), asistenti jen vlastní |
| 7 | Tenant izolace: klient A nevidí asistenta klienta B v portálu | ověřeno (list obsahuje pouze vlastní ID) |
| 8 | Klient A → admin endpoint | 403 |
| 9 | Activity Center (po zapnutí funkce adminem): seznam + cizí/náhodné ID detailu | 200 / 404 |
| 10 | Usage se ukládá: 4 min × 15 Kč = 60,00 Kč | 201, `budget_amount 60, remainingCzk 40` |
| 11 | Idempotence usage (stejný `external_id`) | 200, `duplicate:true`, rozpočtový pohyb žádný |
| 12 | Překročení rozpočtu (dalších 60 Kč; rozpočet 100 Kč) | 201 s rozdělením 39,99 rozpočtu + 8,67 post-budget (usedCzk 99,99 — zaokrouhlení motoru), `paused` vzdálený stav nastaven |
| 13 | Další usage po vyčerpání při zapnutém post-budget režimu | 201 post-budget částka 6,50 Kč (nikoli 402 — 402 blokuje až vypnutý post-budget; chování odpovídá `budget.test.ts`) |
| 14 | Vzdálený stav asistenta (`assistant_remote_state`) | po vyčerpání desired=`paused`; po zvýšení rozpočtu na 1000 Kč desired=`active`, applied zůstává `paused`, `last_error` = „VAPI_API_KEY není nastaven…“ (mock asistent: pauza se aplikovala lokálně, obnovení čeká na klíč — čestný stav, žádný falešný úspěch) |
| 15 | Audit | záznamy `client.created`, `assistant.created`, `client.feature_toggled`, `usage.event_recorded` ×3, `budget.updated`, `client.deleted`, `assistant.remote_not_configured` všechny přítomny |
| 16 | Smazání dočasného klienta B | 200 `deleted:true`; DB poté clients=1, users=2, usage=3 |
| 17 | Restart `api`+`worker` (jen rBoard kontejnery) | oba healthy během sekund; `/healthz` 200; stará admin session dál funguje (200 na overview) |
| 18 | Worker zpracování bez Vapi klíče | log: úloha `vapi.sync_assistant` → `not_configured` (detail „VAPI_API_KEY není nastaven“), žádný síťový pokus o Vapi |
| 19 | Webhook bez konfigurace | `POST /api/webhooks/vapi` → 503 „Webhook není nakonfigurovaný.“ |
| 20 | Demo účty v produkci | `GET /api/demo-accounts` → `[]` |

## 5. Záloha a obnova na produkční PG 15

| Krok | Výsledek |
| --- | --- |
| `docker compose --profile ops run --rm backup` | dump `rboard-20261214T091835Z.dump` 208 kB, `pg_restore --list` ověření ve skriptu |
| SHA256 (`sha256sum -c` v `backups/`) | OK |
| Restore do scratch `rboard_restore_dell` (jako `rboard_auth`) | OK; clients=1, users=2, usage=3, migrations=30; `rboard_app` SELECT zachován |
| Úklid | scratch databáze smazána; produkční DB nedotčena |
| Plánování | crontab 02:30 denně (původní dashboard položka zachována) |

## 6. Známé neblokující odchylky

- Preflight FAIL ×2 výhradně kvůli omezenému režimu (viz deployment dokument).
- IP-literal HTTPS handshake z hosta selhává; kanonický přístup je jménem.
- Worker/Redis: Redis kontejner běží a je zdravý; kód frontu drží v PostgreSQL (Redis se zatím nepoužívá — známý stav repozitáře, ne regrese nasazení).
- Build varování o velikosti JS chunku > 500 kB (beze změny oproti lokálnímu buildu).
- Bezpečnost hlaviček a HSTS řeší Caddyfile.dell shodně tak jako veřejná varianta; certifikát je interní CA.
