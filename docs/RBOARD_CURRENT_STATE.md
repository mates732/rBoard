# rBoard – aktuální stav (ověřeno 14. 12. 2026)

> Tento dokument vznikl nezávislým ověřením na tomto serveru (Dell, uživatel
> `rflowadmin`). Tvrdí jen to, co bylo v této relaci skutečně spuštěno nebo
> přečteno v kódu. Historická tvrzení z ostatních dokumentů jsou označena
> jako historická.
>
> Související: `RBOARD_PRODUCTION_READINESS.md`, `RBOARD_VAPI_INTEGRATION_READINESS.md`,
> `RBOARD_TEST_RESULTS.md`, `RBOARD_OPERATIONAL_RUNBOOK.md`.

## 1. Zdroj a verze

| Položka | Hodnota |
| --- | --- |
| Kanonický klon na tomto serveru | `/home/rflowadmin/projects/rBoard` |
| Remote `origin` | `git@github-rflow-write:mates732/rBoard.git` (veřejný repozitář) |
| HEAD vzdáleně i lokálně | `21ae316dcafdfad5e6797700f1dc95abeee24cbc` („docs: skutečná adresa repozitáře v návodu na nasazení“) — ověřeno `git ls-remote` |
| Historie | 3 commity: `0e78223` Initial commit, `6771aaf` kompletní aplikace, `21ae316` docs |
| Lokální pracovní strom | 8 souborů upraveno v této relaci (opravy lint/testů, viz `RBOARD_TEST_RESULTS.md`), **necommitnuto** |
| Runtime | Bun 1.4.5 (viz `devEngines` v `package.json`), Express 5, React 19, pg, Vite+ (`vp`) |

## 2. Nasazení na tomto serveru: ŽÁDNÉ

Ověřeno 14. 12. 2026 příkazy `docker ps -a`, `ss -ltnp`, hledáním kopií
projektu a systemd unitů:

- Žádný rBoard kontejner neběží (v Dockeru zůstaly jen ukončené rFlow kontejnery).
- Žádný port 80/443/3000/3001/5432/5433/6379 neposlouchá (kromě Tailscale 443 pro jiné služby).
- Žádná jiná kopie rBoardu mimo `projects/rBoard` neexistuje (`/opt` obsahuje jen `containerd` a zbytky `rflow`).
- Žádná systemd jednotka rBoard (`rboard-*`) není nainstalovaná.
- V repozitáři není `.env` (jen `.env.example` s názvy klíčů).

**Závěr:** rBoard je na tomto serveru pouze zdrojový klon. Není nasazený,
nemá doménu, DNS ani veřejnou HTTPS adresu. Historické poznámky v `AGENTS.md`
o ověřeném nasazení (11. 12. 2026, Docker stack, nativní produkční cluster na
portu 5444 v `/home/ubuntu/.cache/rboard-prod-pg`) pocházejí z jiného
pracovního prostředí (uživatel `ubuntu`) a na tomto serveru nejsou
reprodukovatelné — nelze z nich tvrdit, že někde běží aktuální instance.

## 3. Lokální prostředí vytvořené pro ověření

Tato relace postavila čistě lokální vývojové prostředí (produkce nedotčena):

- Bun 1.4.5 nainstalován uživatelsky (`~/.npm-global`), závislosti přes `bun install --frozen-lockfile` (194 balíčků).
- PostgreSQL 18.7 uživatelsky rozbalený z deb balíčků do `~/.local/pg18`
  (hostitel PostgreSQL nemá a `sudo` vyžaduje heslo). Skripty repozitáře
  respektují `PGBIN`, `LD_LIBRARY_PATH` byl nutný kvůli `liburing`/`libpq`.
  **Produkce pinuje PostgreSQL 15** (`postgres:15-alpine` v `docker-compose.yml`);
  zdejší běhy tedy ověřují kód na PG 18, ne přesně produkční verzi.
- Cluster v `~/.cache/rboard-pg`, socket `/tmp/rboard-pg`, port 5433
  (výchozí konvence repozitáře: `scripts/db.sh`).
- Databáze `rboard` (dev) i `rboard_test`: aplikováno všech 30 migrací,
  poslední `030_client_delete_grant` (ověřeno dotazem do `schema_migrations`).
- Demo seed do dev databáze: 6 klientů, 7 uživatelů, 11 asistentů (vše `data_origin='mock'`).
- API smoke server na portu 3100 byl po ověření zastaven.

## 4. Stav modulů (kód + testy + smoke, 14. 12. 2026)

| Modul | Stav | Důkaz v této relaci |
| --- | --- | --- |
| Administrace (klienti, asistenti, sazby, audit, feature toggles) | Hotovo | kód `server/routes/admin.ts`; smoke: admin login + přehled 200 |
| Klientský portál (16 stránek, read-only rozpočet/sazby) | Hotovo | smoke: login, přehled, rozpočet 200; testy `portal-security`, `portal-pages` |
| Activity Center (hovory + SMS + WhatsApp + outbound v jednom pohledu) | Hotovo | smoke: vlastní detail 200, cizí ID 404, funkce off 403 |
| Feature registry (enabled/configured/operational + `adapter_ready`, `simulation_only`) | Hotovo | `server/features.ts`; testy `feature-registry` |
| Rozpočty a post-budget (celé haléře, pozastavení přes outbox do Vapi) | Hotovo | testy `budget`, `money`, `pricing`; smoke rozpočtových endpointů |
| Fakturace | **Částečně** | model + přehled + označení zaplacení ano; měsíční generování je stub (`billing.generate_monthly` jen loguje) |
| Vapi ingestion webhooků | Hotovo v kódu, **nikdy neověřeno živým provozem** | testy `vapi-ingestion` (26), ručně podepsané vzorky; smoke: bez konfigurace 503 |
| Vapi pozastavení/obnovení asistenta | Hotovo v kódu, **nikdy neověřeno živým provozem** | `server/vapi.ts`, `server/assistant-sync.ts`; testy `vapi-sync`, `vapi-transport` |
| SMS | **Jen simulace** | `adapter_ready=false`; produkční odeslání vrací 503; smoke simulace 201 `simulated:true` |
| WhatsApp | **Jen simulace** | totéž; smoke gating 403/200 podle funkce |
| Odchozí hovory | **Jen simulace** | vlastní tabulka, žádný provider call; smoke simulace 201 `simulated:true, queued` |
| Automatizace (5 workflow A–E) | **Jen simulace** | `simulation_only`; engine + registry v kódu, testy zelené |
| Rezervace a CRM handoff (interní) | Hotovo v simulaci | tabulky/služby/API/UI existují, žádný externí kalendář/CRM |
| E-mailové notifikace | **Chybí** | worker `notifications.email` jen loguje |
| Redis | Připraveno, nevyužito | běží v compose, kód ho nečte (fronta je v PostgreSQL) |

Živý adaptér má podle aktuálního kódu pouze Vapi (`LIVE_ADAPTERS` v
`server/features.ts` obsahuje `internal`, `automation`, `vapi`). SMS,
WhatsApp a odchozí hovory se proto v produkci nikdy nehlásí jako
`operational` — ani s produkčním řádkem služby. Simulace je v API vždy
označena (`simulated: true`) a v produkčním prostředí se nezapne.

## 5. Datový model a migrace

- 30 migrací v `db/migrations/001_initial.sql` … `030_client_delete_grant.sql`,
  aplikovaných transakčně s advisory lockem (`server/migrate.ts`, lock 918273645).
- Tři role: `rboard_master` (superuser jen pro init), `rboard_auth` (vlastník
  schématu pro migrace), `rboard_app` (RLS pro aplikaci). Role/hesla vytváří
  `db/init/01-app-role.sh`; migrace je měnit nesmí (`AGENTS.md`).
- Pohledy musejí mít `security_invoker = true` (lekce z auditního nálezu, migrace 017).
- Peníze v celých haléřích (`server/money.ts`), half-up shodné s `numeric(12,2)`.

## 6. Konfigurace (pouze názvy klíčů, hodnoty nejsou součástí zprávy)

Kanonický seznam je `.env.example`. Pro provoz jsou povinné zejména:
`POSTGRES_MASTER_PASSWORD`, `RBOARD_DB_PASSWORD`, `RBOARD_DB_APP_PASSWORD`,
`REDIS_PASSWORD`, administrace přes `RBOARD_ADMIN_EMAIL`/`RBOARD_ADMIN_PASSWORD`
(bootstrap odmítá demo hesla a hesla kratší než 12 znaků — viz `AGENTS.md`),
a pro Vapi `VAPI_API_KEY` + právě jedno z `VAPI_WEBHOOK_SECRET` /
`VAPI_WEBHOOK_TOKEN`. Podrobnosti v `RBOARD_VAPI_INTEGRATION_READINESS.md`.

## 7. Známá omezení souhrnně

1. Žádné nasazení na tomto serveru; veřejná adresa/HTTPS neexistuje.
2. Vapi nebylo nikdy ověřené živým hovorem ani živým webhookem (jen testy a ruční vzorky).
3. SMS, WhatsApp, odchozí hovory a automatizace jsou jen simulace — bez živého adaptéru.
4. Měsíční faktury se negenerují (stub), e-mailové notifikace nefungují.
5. Demo přihlašovací údaje jsou natvrdo v `server/seed.ts` a v přihlašovacím
   formuláři (`src/pages/Login.tsx`) — jde o demo-only údaje mimo produkci;
   seznam demo účtů vrací API jen mimo produkci a `RBOARD_SEED_DEMO` se
   v produkci ignoruje. Přesto je nutné demo seed v produkci nikdy nepouštět.
6. Testy v této relaci běžely na PostgreSQL 18 (lokálně), produkce pinuje 15.
