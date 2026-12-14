# Fáze 3 – integrace do `main` a deployment approval balíček (2026-12-14)

Kontrolovaná integrace větví s cenovým enginem (031), komerčním vynucováním
(032+033) a produkční připraveností (034) do hlavní větve, plná validace,
PG15 validace migrací a read-only preflight produkce na Dellu. **Tahle fáze
nic nenasadila** – produkce (Dell i Vercel) je nedotčená a nasazení vyžaduje
samostatnou explicitní deployment autorizaci (viz §6).

## Souhrn stavu

| Oblast | Stav |
|---|---|
| Lokální `main` | `e2a7173` (fast-forward přes `eb964f0` → `beeaf62` → `e2a7173`) |
| `origin/main` | stále `4350ade` – push záměrně zadržen (viz §5) |
| Bezpečnostní reference | tag `pre-phase3-main-4350ade` (pushnut na origin) |
| Typechecky | `tsc -b` OK, `tsc --noEmit -p tsconfig.test.json` OK |
| Build | `bun run build` OK (pouze známé varování o velikosti chunku) |
| Testy na `main` | **513 pass / 0 fail** (PG15.20, 31 souborů – shoda s baseline fáze 2) |
| PG15 migrace 001–034 | čistá instalace OK i upgrade 030→034 s daty OK |
| Dell preflight | read-only OK, produkce beze změny (migrace po 030) |

## 1. Git integrace

- Řetěz potvrzen lineární: `4350ade` (main) → `eb964f0` (pricing engine)
  → `beeaf62` (commercial enforcement) → `e2a7173` (production readiness).
  Merge-base `main...feature` = `4350ade`, divergence `0 / 3` → čistý
  fast-forward, historie zachována, žádný merge commit nebyl potřeba.
- Před mergem vytvořen tag `pre-phase3-main-4350ade` na tehdejším `main`
  (pushnut na origin) jako bezpečnostní reference pro návrat.
- Po fast-forwardu zkontrolovány duplicity: 53 rout pricing routerů bez
  duplicit, 6 worker handlerů bez duplicit, mounty v `server/index.ts`
  po jednom, migrace 001–034 bez mezer a duplicitních prefixů.
- Feature větve `feature/pricing-engine`, `feature/commercial-enforcement`
  a `feature/commercial-production-readiness` zůstávají na origin;
  `feature/commercial-production-readiness` = `e2a7173` = lokální `main`.
- Untracked soubor `artifacts/deploy/preflight-20261214T085944Z.txt` byl
  z integrace vyloučen (nestagován, nemazán, necommitnut).

## 2. Validace na `main`

```text
bunx tsc -b                                  OK
bunx tsc --noEmit -p tsconfig.test.json      OK
bun run build                                OK
RBOARD_PGSOCK=/tmp/rboard-pg15 RBOARD_PGPORT=5433 RBOARD_TEST_DB=rboard_test \
  bun test --preload ./tests/setup.ts        513 pass / 0 fail, 2297 expect()
```

## 3. PG15 validace migrací 031–034

Izolovaný kontejner `rboard-pg15-check` (PostgreSQL 15.20), dvě disposable
databáze, obě po validaci smazány.

**Čistá instalace (`rboard_clean034`)**: všech 34 migrací aplikováno;
ověřeny tabulky `fx_rates`, `cost_components`, `tariffs`,
`customer_agreements`, `provider_cost_records`, `financial_adjustments`,
`financial_ledger`, `usage_limit_states`, `assistant_usage_limits`,
`billing_subscriptions`, `subscription_charges`; sloupce `usage_events`
(`tariff_id`, `agreement_id`, `pricing_snapshot`, `provider_cost_czk`);
`customer_agreements.hybrid_assistant_caps`; CHECK `financial_adjustments`
obsahuje `refund`; RLS zapnuté na nových tabulkách; unikátní index
`(subscription_id, period_key)` na `subscription_charges`.

**Upgrade cesta (`rboard_upg030`)**: databáze postavená jen do 030, osazená
produkčně podobnými daty (1 klient s `credit_balance_czk=12345.67`,
1 asistent, 2 legacy `usage_events`, součet `amount_czk=59.25`), poté
aplikovány 031–034 přes produkční `server/migrate.ts`:

- počty i součty zachovány 1:1, kredit klienta nedotčen,
- legacy řádky mají nové pricing sloupce `NULL` (žádné zpětné dopočty),
- nové tabulky prázdné až na jediný seeding migrace 031: komponenta
  `vapi-voice-default` (planning assumption 0,10 USD/min – interní odhad
  nákladů, nikdy zákaznická cena),
- opakované spuštění migrátoru = „databáze je aktuální“ (idempotence).

Migrace nejsou reverzibilní dolů – rollback produkční DB je jen obnova ze
zálohy nebo forward-fix; žádné down-migrace neslibovat.

## 4. Dell preflight (read-only, 2026-12-14 19:06 UTC)

Stroj `rflow-server` (tento host; Tailscale `100.84.229.18`), produkční
compose stack z `/home/rflowadmin/projects/rBoard`. Provedeno jen čtení:
`scripts/commercial-preflight.sh --db`, `docker ps/inspect`, `df`, `free`,
`tailscale funnel status`, SELECT dotazy, `sha256sum -c`.

| Kontrola | Výsledek |
|---|---|
| Host | up 21 dní, load ~0,94; RAM 15 GiB (8,1 GiB volných); disk 9 % (494 GB volných) |
| Nástroje | Docker 29.1.3, Compose 2.40.3, bun 1.4.5 |
| Kontejnery | `db`, `redis`, `api`, `worker`, `proxy` healthy, restarts 0 |
| Image | `rboard:latest` = `d358672591f9` (6 h starý, obsahuje jen produkční kód do 030) |
| Databáze | PostgreSQL 15.20, 10 MB; `clients=1`, `assistants=1`, `usage_events=0`, `calls=0` |
| Migrace produkce | aplikováno do `030_client_delete_grant`; žádné pricing tabulky |
| Fronta úloh | pouze `done=6`; `/readyz` = ready, queue idle |
| Worker | healthy, heartbeat běží |
| `.env` | práva 600, vlastník `rflowadmin`; klíče přítomny vč. `VAPI_API_KEY` a webhook secretů (hodnoty netištěny) |
| Klíčové flagy | `RBOARD_RUN_MIGRATIONS=true`, `RBOARD_SEED_DEMO=false`, `RBOARD_VERSION=dell1-20261214` |
| Zálohy | `backups/rboard-20261214T091835Z.dump` + `.sha256` ověřen OK; před nasazením povinná nová čerstvá záloha |
| Funnel | `:10000` → `127.0.0.1:8081` i `:443` → `127.0.0.1:5555` beze změny |
| Health | `proxy :8081/healthz` = 200 |
| Vapi | `api.vapi.ai` dosažitelná (HTTP 200 bez klíče) |

**Kritický poznatek:** `RBOARD_RUN_MIGRATIONS=true` znamená, že nový image
migrace 031–034 aplikuje sám při startu API. Nasazení image a migrace
schématu jsou tedy jedna nedělitelná událost – pořadí „nejdřív záloha,
pak teprve `docker compose up`“ je závazné a rollback po aplikaci migrací
není pouhý návrat image (viz §7).

## 5. Proč `main` nebyl pushnut: Vercel

Vercel projekt `mates-projects-f1486734/rboard` je napojený na GitHub
repo `mates732/rBoard` s produkční větví `main`. Push do `main` by tedy
s největší pravděpodobností spustil produkční deploy frontendu **před**
nasazením backendu na Dell – nový frontend proti starému API (bez
pricing endpointů) by rozbil např. zakládání klientů s komerční sekcí.

Nalezený nesoulad k dořešení vlastníkem před pushem:

- `vercel.json` říká `bun install --frozen-lockfile` / `bun run build`
  a v repu existuje jen `bun.lock`,
- dashboard projektu ukazuje `npm install` / `npm run build`.

Doporučené pořadí v rámci **jednoho schváleného deployment okna**:
(1) nasadit Dell z lokálního `main` přes `scripts/deploy.sh`,
(2) ověřit API (§6), (3) teprve potom pushnout `main` a nechat Vercel
nasadit frontend. Alternativy: vypnout Git auto-deploy ve Vercelu
a frontend nasadit ručně, nebo `main` dále držet nepushnutý.

## 6. Deployment approval checklist (samostatná autorizace)

Approval na merge/integraci **není** approval na nasazení. Před spuštěním
produkčního nasazení musí být explicitně schváleno vše níže; bez toho se
nic nenasazuje na Dell ani Vercel a produkční DB nedostane migrace.

- [ ] Čerstvá záloha produkční DB (`scripts/deploy.sh` ji dělá jako první
      krok; nikdy `--skip-backup`), ověřen `.sha256` checksum.
- [ ] Vědomí, že `RBOARD_RUN_MIGRATIONS=true` aplikuje 031–034 při startu
      nového API; naplánované okno a přítomnost obsluhy.
- [ ] `./scripts/deploy.sh` (build verzovaného image, předchozí image
      uložen jako `rboard:rollback`, healthchecky, auto-rollback image
      při selhání healthchecků).
- [ ] Po nasazení: `scripts/commercial-preflight.sh --db --require 034`,
      `scripts/prod-smoke.py`, kontrola `/readyz` a logů workeru
      (billing scheduler).
- [ ] Žádné změny env/firewall/DNS/Funnel; `:443` funnel mapování zůstává.
- [ ] Žádná komerční konfigurace (tarify, dohody, předplatné, limity,
      FX přesnosti naslepo) bez samostatného schválení – nasazuje se
      schéma a kód, ne obchodní data. Výchozí komponenta
      `vapi-voice-default` je plánovací odhad, ne zákaznická cena.
- [ ] Teprve po ověření Dell API push `main` → Vercel frontend (§5),
      po potvrzení build cesty (bun vs npm) vlastníkem.
- [ ] Samostatný ops krok ve Vapi dashboardu (ne součást deploye):
      testovací telefonní číslo bez pevného `assistantId`/`squadId`,
      aby `assistant-request` autorizace mohla fungovat; ověřit jen
      na testovacím asistentovi.
- [ ] Produkčních 20 Vapi asistentů a existující klienti se nemění;
      žádné reálné charge/pauzy přes UI bez samostatné autorizace.

## 7. Rollback politika

- Selže-li healthcheck při deployi, `deploy.sh` vrátí předchozí image
  (`rboard:rollback`) automaticky.
- Pokud už migrace 031–034 proběhly a do nových tabulek se zapsala
  komerční data, bezpečný rollback je **obnova DB z přednasazovací
  zálohy** (`scripts/restore.sh` + `scripts/post-restore.sql`, obnova
  jako `rboard_auth`) a teprve pak starý image. Aplikované migrace se
  nikdy needitují; náprava jen novou aditivní migrací.
- Před prvním komerčním zápisem je návrat starého image na migrované DB
  prakticky bezpečný (nové tabulky jsou aditivní, legacy chování
  beze změny), ale i tak platí: po komerčních zápisech jen restore.

## 8. Co fáze 3 neudělala

- Nenasadila nic na Dell ani Vercel; produkce zůstává na migracích 030
  a image `d358672591f9`.
- Neaplikovala migrace 031–034 na produkční DB (jen PG15 testovací DB).
- Nezměnila produkční `.env`, firewall, DNS ani Funnel mapování.
- Nevytvořila žádné tarify, dohody, předplatné ani reálné charge.
- Nepushla `main` (záměrně, §5) a necommitla vyloučený untracked artefakt.
