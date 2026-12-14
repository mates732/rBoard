# rBoard – výsledky testů a ověření (14. 12. 2026)

> Vše níže proběhlo v této relaci na tomto serveru proti čerstvému klonu
> `21ae316` (+ opravy popsané v oddílu 4). Žádný test neběžel proti
> produkčním datům: testovací databáze `rboard_test` je izolovaná a
> přepisuje se při každém běhu (`scripts/test-db.sh`).

## 1. Prostředí

| Položka | Hodnota |
| --- | --- |
| Hostitel | Dell server, Ubuntu 26.04, uživatel `rflowadmin` (bez sudo bez hesla) |
| Bun | 1.4.5, instalace uživatelská (`~/.npm-global`), `bun install --frozen-lockfile` — 194 balíčků |
| PostgreSQL | 18.7, uživatelsky rozbalené deb balíčky v `~/.local/pg18` (`PGBIN` + `LD_LIBRARY_PATH`); cluster `~/.cache/rboard-pg`, socket `/tmp/rboard-pg:5433` |
| Rozdíl vůči produkci | Produkce pinuje `postgres:15-alpine`. Běhy na PG 18 ověřují kód, ne přesně produkční verzi DB — před nasazením přeběhnout na PG 15 |
| Node | 22.22.1 (jen pro instalaci Bun; aplikace běží na Bun) |

## 2. Výsledky příkazů

| Příkaz | Výsledek |
| --- | --- |
| `bun run typecheck` (`tsc -b`) | **PASS** (exit 0, bez výpisů) |
| `tsc --noEmit -p tsconfig.test.json` (`bun run test:types`) | **PASS** (exit 0) |
| `bun run lint` (`vp lint`, type-aware) | původně **FAIL** (102 chyb v testech + 1 react-hooks); po opravách **exit 0** (zbývají jen warnings, viz níže) |
| `bun run test` | **427 pass / 0 fail**, 1736 assertions, 28 souborů testů, ~71 s. Běh před opravami i po nich; JUnit report se po opravě skriptu zapisuje do `test-results/junit.xml` (dříve ENOENT na čerstvém klonu) |
| `bun run build` (`tsc -b && vp build`) | **PASS**; jediné varování: hlavní JS chunk > 500 kB (gzip ~150 kB) |
| Migrace na čerstvé DB | **30/30** aplikováno (max `030_client_delete_grant`) v `rboard` i `rboard_test` |
| Záloha → obnova (drill) | **PASS**: `scripts/backup.sh` vytvořil custom dump 428 kB + SHA256 a ověřil `pg_restore --list`; obnova do scratch DB: 6 klientů, 4001 hovorů, 30 migrací; `has_table_privilege('rboard_app','clients','SELECT') = true` (granty zachovány) |
| `git ls-remote origin HEAD` | `21ae316…` — shoda s lokálním HEAD |

### Lint po opravách – zbývající warnings (neblokující, exit 0)

182 warnings, převážně:

- 121× `typescript(no-base-to-string)` — volání `String(row.…)` nad řádky z pg,
  kde typ sloupce je `unknown`; u textových sloupců jde vesměs o falešné pozitivum,
  přesto stojí za průběžný úklid typováním řádků.
- 17× `react(set-state-in-effect)`, 3× `react(purity)` — vzory v UI, k posouzení při refaktoru.
- 13× `typescript(no-floating-promises)` — **přednostně projít**: nečekané sliby mohou skrývat neobsloužené chyby.
- 10× `no-redundant-type-constituents`, 3× `await-thenable`, 3× `no-unused-vars`, 4× `only-export-components`.

### Pokrytí testovací sadou (28 souborů, 427 testů)

Klíčové oblasti a odpovídající soubory v `tests/`:

- Rozpočet a ceny: `budget.test.ts` (post-budget OFF/ON, duplicitní a souběžné události, měsíční období, nastavení), `money.test.ts` (celé haléře, half-up), `pricing.test.ts`, `period.test.ts`.
- Vapi: `vapi-ingestion.test.ts` (26 testů: obě autentizační režimy, replay okno, idempotence, neznámý asistent, přepis/nahrávka scrubování), `vapi-sync.test.ts` (outbox), `vapi-transport.test.ts` (HTTP stub: PATCH/GET ověření, 500, hang/timeout).
- Izolace a bezpečnost portálu: `db-isolation.test.ts` (RLS přímo jako `rboard_app`, vč. pohledu `security_invoker`), `portal-security.test.ts`, `portal-pages.test.ts`, `portal-settings.test.ts`, `http.test.ts` (vyčerpaný rozpočet → 402, duplicita → 200), `origin-guard.test.ts`, `http-errors.test.ts`.
- Kanály v simulaci: `sms.test.ts`, `whatsapp.test.ts`, `outbound-calls.test.ts` — včetně kontraktu, že simulace nevytváří `usage_events` a v produkci se nespustí.
- Automatizace a plánování: `automations.test.ts`, `automation-engine.test.ts`, `automation-workflows-b-e.test.ts`, `scheduling.test.ts` (souběh na slot, přesun, optimistické zamykání).
- Provoz: `ops.test.ts` (migrace idempotentní, transakční BEGIN/ROLLBACK, advisory lock), `reliability.test.ts` (retry úlohy, `not_configured` bez klíče), `clients.test.ts` (vč. smazání klienta bez historie — migrace 030), `assistants.test.ts`, `feature-registry.test.ts`, `activity-center.test.ts`, `portal-copy.test.ts`.

## 3. Živý smoke test API (lokální dev DB, demo seed)

Server: `bun run server/index.ts`, port 3100, demo data (6 klientů/7 uživatelů/
11 asistentů), `RBOARD_WORKER_ENABLED=false`, bez Vapi klíče. Po ověření zastaven.

| Kontrola | Výsledek |
| --- | --- |
| `GET /healthz` | 200 `{status:"ok", database:"up", queue:{pending:0,state:"idle"}, version:"local-smoke"}` |
| Admin přihlášení + `GET /api/admin/overview` | 200 / 200 (KPI vč. marže jen pro admina) |
| Klient přihlášení + `GET /api/portal/overview`, `/api/portal/budget` | 200; rozpočet bez nákupních cen/marže (jen prodejní sazby) |
| Activity: vlastní seznam/detail | 200 |
| Activity: cizí hovor jiného klienta | **404** („Záznam nebyl nalezen.") |
| Activity: klient bez zapnuté funkce | **403** `feature_disabled` (ne prázdný seznam) |
| WhatsApp: klient bez funkce / s funkcí | 403 `feature_disabled` / 200 |
| Klient → admin endpoint; nepřihlášený; špatné heslo | 403 / 401 / 401 |
| `POST /api/webhooks/vapi` bez konfigurace | **503** „Webhook není nakonfigurovaný." (fail-closed) |
| SMS odeslání (demo klient, dev) | 201, `simulated:true`, stav řízen simulátorem; opakování se stejným `Idempotency-Key` vrací tentýž záznam |
| Odchozí hovor (demo klient, dev) | 201, `simulated:true`, stav `queued` — **žádné reálné volání** |
| Nahrávka: mock hovor bez `recording_ref` | 404 (proxy nepustí neexistující nahrávku) |

Pozn.: Nesprávný vstup (špatný tvar telefonního čísla) vrací 400 s českou
chybovou hláškou; pole API jsou `to`/`body` (SMS) a `recipientPhone`
(odchozí hovory).

## 4. Opravy provedené v této relaci (lokální, necommitnuté)

8 souborů, +48/−12 řádků. Každá oprava byla ověřena opakovaným během
(427/427 testů, lint exit 0, oba typechecky, build):

1. **`package.json`** — skript `test` před JUnit reporterem vytváří adresář:
   `mkdir -p test-results && …`. Bez toho `bun run test` na čerstvém klonu
   končil hláškou `JUnitReportFailed: ENOENT` (testy přitom prošly).
2. **`tests/bun-test.d.ts`** — minimální deklarace `bun:test` doplněna o
   matchery, které testy používají (`not`, `rejects`, `resolves`,
   `toBeTruthy/Falsy`, `toHaveProperty`, `toBeLessThan(OrEqual)`,
   `toMatchObject`, `toThrow`, `toHaveBeenCalled(Times)`), export `spyOn` a
   globální `Bun` (`spawnSync`/`file`/`serve` v rozsahu užívaném testy).
   Příčina 102 lint chyb: deklarace matchery neměla; `tsc -p` přitom procházel.
3. **`tests/feature-registry.test.ts`** — lokální typ `Feature` doplněn o
   `adapter_ready: boolean` (odpovídá `FeatureState` v `server/features.ts`).
4. **`tests/portal-pages.test.ts`** — typ voleb lokálního `makeClient`
   doplněn o `calls?: number` (helper v `tests/helpers.ts` volání podporuje).
5. **`tests/reliability.test.ts`, `tests/vapi-sync.test.ts`** — volání
   `syncAssistant(assistantId!)` (ID je v testech nastaveno v setupu; proměnná
   je typovaná `string | null`).
6. **`src/pages/Login.tsx`** — přejmenování `useAccount` → `fillAccount`.
   Funkce není React hook (plní formulář), název ale způsoboval chybu
   `react-hooks/rules-of-hooks` v lintu. Chování beze změny.
7. **`docs/INTEGRATIONS.md`** — opravena výchozí hodnota `VAPI_TIMEOUT_MS`
   (dokument uváděl 15 000 ms; kód `server/vapi.ts` má 8 000 ms).

## 5. Co nebylo testováno

- Živé Vapi (hovor, webhook, pauza, nahrávka) — chybí credentials i autorizace.
- Přesná produkční verze PostgreSQL 15 (zde PG 18) a Docker stack na tomto hostiteli (historicky validován 11. 12. 2026 jinde).
- Prohlížečové QA (existují historické skripty `artifacts/qa/`; v této relaci neběžely).
- Zátěžové chování, výkon pod souběžnými webhooly, chování při výpadku DB během ingestion (částečně kryje `reliability.test.ts`).
- Obnova ze zálohy na cílovém serveru (lokálně ověřena mechanika, viz oddíl 2).
