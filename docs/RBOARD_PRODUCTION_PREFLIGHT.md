# RBoard – produkční preflight: cenový engine + komerční vynucování + fáze 2

Stav k 2026-12-14. Tento balíček připravuje nasazení větve
`feature/commercial-production-readiness` na Dell. **Bez samostatné
autorizace se nic z níže uvedeného na produkci neprovádí.**
Současný stav produkce (ověřeno read-only 2026-12-14):

- migrace aplikována po **030** (`schema_migrations`),
- tabulky 031–034 v produkční DB **neexistují**, `usage_events` nemá
  sloupce `tariff_id`/`agreement_id`/`pricing_snapshot`/
  `provider_cost_czk` – aplikační cesta migrací 031→034 je čistá,
  žádné konflikty,
- 1 klient (syntetický testovací), 1 asistent – produkční data
  zákazníků nejsou dotčena,
- topologie: Vercel → Tailscale Funnel `:10000` → Dell Caddy
  (`127.0.0.1:8081`) → kontejnery `db/redis/api/worker/proxy`;
  funnel `:443` na jinou službu se **nemění**.

## 1. Požadovaný commit a migrace

- Kód: větev `feature/commercial-production-readiness`
  (ověřit `git rev-parse HEAD` proti zprávě o předání;
  základ `beeaf62` z fáze 1).
- Migrace v pořadí: `031_pricing_engine.sql` →
  `032_commercial_enforcement.sql` → `033_adjustment_refund_kind.sql`
  → `034_recurring_billing_hybrid.sql`. Všechny aditivní (nové
  tabulky/sloupce/indexy, rozšíření CHECK a jeden
  `jsonb` sloupec s DEFAULT). PostgreSQL 15 kompatibilní
  (ověřeno na izolovaném PG 15.18).
- Žádný `.env` klíč není povinný nový. Volitelné:
  `RBOARD_PAYMENT_GATEWAY` (výchozí `none` – bez platební brány),
  `VAPI_PUBLIC_API_KEY` (jen pokud je u Vapi zapnuté
  `controlAuthenticationEnabled` pro live call control).
  Stávající `VAPI_API_KEY`/`VAPI_WEBHOOK_SECRET` beze změny.
  **Nenamesat Tailscale Funnel, DNS ani firewall.**

## 2. Záloha DB před migracemi (povinná)

Z Dell hosta, z adresáře projektu:

```bash
mkdir -p backups
docker compose exec -T db pg_dump -U rboard_auth -d rboard -Fc \
  > backups/rboard-pre031-$(date -u +%Y%m%dT%H%M%SZ).dump
sha256sum backups/rboard-pre031-*.dump | tee -a backups/checksums.txt
stat -c '%s %n' backups/rboard-pre031-*.dump   # nenulová velikost
docker compose exec -T db pg_restore --list < backups/rboard-pre031-*.dump | head
```

Pozor (z `AGENTS.md`): **nepoužívat `--no-privileges`** – zahodí
granty `rboard_app`. Obnova běží jako `rboard_auth`, po obnově
`scripts/post-restore.sql` jako pojistka.

## 3. Preflight kontrola (jen čte)

```bash
./scripts/commercial-preflight.sh          # commit + soubory migrací
./scripts/commercial-preflight.sh --db     # + SELECT verze/tabulek v produkci
# volitelně ověřit expected stav po migraci:
./scripts/commercial-preflight.sh --db --require 034
```

Skript jen čte (`SELECT version FROM schema_migrations`,
`information_schema`). Nikdy nemigruje ani nezapisuje.

## 4. Migrace

Po záloze a s autorizací, v maintenance okně:

```bash
docker compose exec -T api bun run server/migrate.ts
# očekávání: aplikováno 031, 032, 033, 034 (každá v transakci,
# advisory lock v migrate.ts; opakovaný běh je no-op)
```

Ověření po migraci (read-only):

```sql
SELECT version FROM schema_migrations ORDER BY version;      -- 031..034 přítomny
SELECT count(*) FROM clients;                                -- beze změny počtu
SELECT credit_balance_czk FROM clients;                      -- zůstatky beze změny
SELECT tablename FROM pg_tables WHERE schemaname='public'
  AND tablename IN ('cost_components','financial_ledger',
                    'billing_subscriptions','subscription_charges');
-- RLS například: als app roli smí klient číst jen vlastní ledger
-- (ověřeno testy; produkčně jen SELECT přes aplikaci).
```

## 5. Nasazení aplikace

```bash
git pull # větev dle zprávy o předání
docker compose build api worker
docker compose up -d --force-recreate api worker
curl -fsS http://127.0.0.1:8081/healthz
curl -fsS http://127.0.0.1:8081/readyz
docker compose logs --tail=100 api worker   # bez chyb migrací/billingu
```

Ostatní služby (`db`, `redis`, `proxy`, Funnel) se **nemění**.
Worker po nasazení začne drenovat `billing.generate_monthly`
a periodicky spouštět scheduler – bez založených plánů je to
prázdný dotaz.

## 6. Finanční smoke testy (jen syntetický test klient)

Na produkci vždy jen přes účty, které k tomu slouží (TEST CLIENT),
nikdy na reálném zákazníkovi:

1. Přihlásit se jako admin → stránka Cenový engine →
   Produkční připravenost (readiness karta) ukazuje 031/032/034
   připravené, platební brána `none`, Vapi nakonfigurované dle env.
2. Webhook smoke: podepsaný end-of-call-report pro testovacího
   asistenta → 200 `processed`, vznik usage řádku (legacy bez dohody).
3. Komerční smoke: založit testovací tarif+dohodu, dobít kredit
   idempotentním klíčem (opakování = `duplicate:true`, zůstatek beze
   změny), hovor → ledger obsahuje `credit_addition` +
   `credit_deduction`/`overage_charge`, zůstatek sedí.
4. Billing smoke: plán na testovací dohodě → „Zaúčtovat nyní“ →
   právě jeden charge; opakování běhu scheduleru žádné další.
5. Pre-call smoke (jen je-li číslo přepnuté na dynamické přiřazení
   a Server URL dle postupu v `RBOARD_COMMERCIAL_ENFORCEMENT.md`).

## 7. Rollback a obnova – poctivé hranice

- **Kód fáze 2 → kód fáze 1 (`beeaf62`)**: bezpečné. Nové tabulky a
  sloupec `hybrid_assistant_caps` starší kód ignoruje; ledger
  záznamy zůstávají. Stačí redeploy předchozího image.
- **Kód 031+ (fáze 1) → kód před 031**: **není bezpečný rollback**
  jen přes kód. `usage_events.tariff_id` apod. by chyběly
  v očekávaném schématu starého kódu je nevadí, ale zpětný návrat
  produkčních dat do stavu před 031 vyžaduje buď forward-fix, nebo
  obnovu z zálohy z kroku 2 (se ztrátou dat zapsaných po migracích
  – proto záloha a okno). **Neslibovat down-migrace** – neexistují.
- Oprava vadné migrace = nová aditivní migrace (035+), nikdy úprava
  aplikované 031–034.
- `financial_ledger` se nikdy needituje ani nemaže; korekce = nový
  řádek (`correction`/`waiver`).

## 8. Známá omezení po nasazení

- Pre-call autorizace funguje jen pro **příchozí hovory
  s dynamickým přiřazením asistenta** (Server URL + číslo bez
  pevného `assistantId`). Odchozí hovory přes API a čísla s pevným
  asistentem jdou dál post-call cestou.
- Ukončení běžícího hovoru je admin akce (endpoint + UI akce),
  ne automatický mid-call cut-off; automatický monitoring
  jednotlivých hovorů není nasazen.
- Bez platební brány jsou subscription charge `due` (předepsané),
  ne `paid`. Prepaid inkaso z kreditu je jediný automatický kanál.
- Scheduler běží ve workeru (1× za minutu drain). Při zastaveném
  workeru se období doúčtují catch-up během při dalším běhu –
  idempotence na období to drží bez dublování.
