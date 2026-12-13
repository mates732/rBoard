# rBoard – nasazení na vlastní Linux server (Dell)

rBoard je navržený pro provoz na vlastním serveru s Dockerem. Základní chod
nevyžaduje Vercel, Supabase, Firebase ani jiný cloud. Externí jsou jen produktové
integrace (Vapi, SMS, WhatsApp), které jsou nahraditelné.

> **Stav ověření (11. 12. 2026):** produkční image i celý Compose stack byly
> postavené a spuštěné v izolovaném Linux prostředí (Docker 20.10, Compose
> 2.29.7, PostgreSQL 15 Alpine). Ověřeno: build image, start všech služeb,
> healthchecky, 30 migrací, admin i klientský login přes Caddy HTTPS,
> záloha a obnova do nové databáze. Detaily v `docs/AUDIT-REPORT.md`, sekce I.
> Co zůstává neověřené: Let's Encrypt certifikát (potřebuje veřejnou doménu)
> a živé integrace bez reálných credentials.

## Architektura

| Služba | Image | Veřejně | Účel |
| --- | --- | --- | --- |
| `proxy` | `caddy:2-alpine` | ano (80, 443) | HTTPS, reverse proxy, hlavičky |
| `api` | `rboard:latest` | jen přes proxy | UI + REST API |
| `worker` | `rboard:latest` | ne | background joby |
| `db` | `postgres:15-alpine` | **ne** | data, RLS |
| `redis` | `redis:7-alpine` | **ne** | cache, budoucí fronty |
| `backup` | `postgres:15-alpine` | ne (profil `ops`) | pg_dump zálohy |

`db`, `redis`, `api` a `worker` jsou v interní síti bez publikovaných portů.
Z internetu je dostupná pouze Caddy.

### Databázové role (důležité)

| Role | Kdo to je | Práva |
| --- | --- | --- |
| `rboard_master` | `POSTGRES_MASTER_USER`, jen inicializace | superuser, aplikace ho nepoužívá |
| `rboard_auth` | vlastník schématu, migrace + auth | **bez** superuseru |
| `rboard_app` | běžné dotazy | vynucené RLS |

Kdyby aplikace běžela pod superuserem, RLS by se neprosadila a tenant izolace
by neplatila. Proto jsou role tři a master účet se používá jen při prvním startu.

## Požadavky

- Linux (Debian/Ubuntu Server 22.04+, RHEL 9+), 64bit
- Docker Engine 24+ a Docker Compose v2 (`docker compose version`)
- 2 vCPU / 4 GB RAM / 30 GB disku (roste s objemem hovorů)
- Veřejná IP, doména s A záznamem na server
- Otevřené porty 80 a 443

## 1. Příprava serveru

```bash
# Docker
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"    # poté se odhlaste a přihlaste

# Firewall – jen SSH, HTTP, HTTPS
sudo ufw default deny incoming
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable

# Časová zóna a automatické aktualizace (doporučeno)
sudo timedatectl set-timezone Europe/Prague
```

## 2. Nasazení

Doporučená cesta jsou tři skripty, které dělají přesně to, co je níže ručně.
Každý krok se dá spustit i ručně – skripty nic nečiní nedostupným.

```bash
# Veřejné repo – klonování i aktualizace fungují bez klíče.
# Tajemství (`.env`) v repu nejsou, doplní se až na serveru.
git clone https://github.com/mates732/rBoard.git /opt/rboard
cd /opt/rboard
mkdir -p backups

# 1) Vygeneruje .env s náhodnými hesly (práva 600, existující .env nepřepíše)
./scripts/gen-env.sh board.vasedomena.cz majitel@vasedomena.cz

# 2) Zkontroluje server, DNS, porty, firewall a konfiguraci. Nic nemění.
./scripts/preflight.sh

# 3) Postaví image, spustí stack, počká na healthchecky a ověří /healthz.
#    Při aktualizaci nejdřív udělá zálohu a při selhání vrátí předchozí image.
./scripts/deploy.sh

# 4) Ověří produkci proti veřejné doméně a zapíše report do artifacts/deploy/
./scripts/prod-smoke.py https://board.vasedomena.cz
```

`preflight.sh` skončí nenulovým kódem, dokud hlásí blokátor (např. doména
`localhost`, DNS nemíří na server, `.env` má práva 644). `deploy.sh` bez
ověřené zálohy nepokračuje, pokud už databáze obsahuje data.

### Ruční cesta

```bash
cp .env.example .env
chmod 600 .env

# Vygenerujte tři NEZÁVISLÁ hesla – každé jiné:
openssl rand -base64 32   # POSTGRES_MASTER_PASSWORD
openssl rand -base64 32   # RBOARD_DB_PASSWORD
openssl rand -base64 32   # RBOARD_DB_APP_PASSWORD
openssl rand -base64 32   # REDIS_PASSWORD

# Heslo prvního administrátora – alespoň 12 znaků, nesmí být demo hodnota:
openssl rand -base64 24

nano .env                 # doplňte doménu, e-mail a hesla
mkdir -p backups
```

V `.env` nastavte minimálně:

| Proměnná | Příklad | Poznámka |
| --- | --- | --- |
| `RBOARD_DOMAIN` | `board.vasedomena.cz` | A záznam musí mířit na server |
| `RBOARD_PUBLIC_URL` | `https://board.vasedomena.cz` | bez koncového lomítka |
| `RBOARD_ADMIN_EMAIL` | `majitel@vasedomena.cz` | přihlašovací e-mail |
| `RBOARD_ADMIN_PASSWORD` | vygenerované | po prvním startu smazat |
| `NODE_ENV` | `production` | neměnit |
| `RBOARD_COOKIE_SECURE` | `true` | v produkci vždy |
| `RBOARD_SEED_DEMO` | `false` | v produkci se ignoruje tak jako tak |

Spuštění:

```bash
docker compose up -d --build
docker compose ps
```

První start automaticky:

1. inicializuje PostgreSQL a vytvoří role (`db/init/01-app-role.sh`) včetně `pgcrypto`,
2. počká na databázi a Redis,
3. aplikuje migrace z `db/migrations`,
4. založí administrátora z env (odmítne demo a krátká hesla),
5. spustí API a worker.

Ověření:

```bash
curl -fsS https://board.vasedomena.cz/healthz
# {"status":"ok","database":"up","latencyMs":…,"version":"…"}
docker compose logs api | grep bootstrap
```

Přihlaste se účtem z `.env`. Poté **změňte heslo** a odstraňte
`RBOARD_ADMIN_PASSWORD` z `.env` (`docker compose up -d` znovu načte prostředí).

## 3. Aktualizace

```bash
cd /opt/rboard
git pull
docker compose build api worker
docker compose up -d --no-deps api worker
docker compose ps
curl -fsS https://board.vasedomena.cz/healthz   # zkontrolujte version
```

Migrace aplikuje API při startu. Worker se restartuje zvlášť, aby neběžel se
starým kódem. Krátký výpadek API řeší restart policy a healthcheck.

## 4. Zálohy

Záloha se ověří hned po vytvoření (`pg_restore --list`) a ukládá se i kontrolní
součet SHA-256. Zálohuje se pod rolí `rboard_auth`, aby obnova zachovala
vlastníka tabulek.

Ručně:

```bash
docker compose run --rm backup
ls -lh backups/
```

Automaticky – systemd timer (02:30 denně). Unit soubory předpokládají
`/opt/rboard`, jinak upravte `WorkingDirectory`:

```bash
sudo cp deploy/rboard-backup.service deploy/rboard-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rboard-backup.timer
systemctl list-timers rboard-backup.timer
```

Nebo cron:

```cron
30 2 * * * cd /opt/rboard && docker compose run --rm backup >> /var/log/rboard-backup.log 2>&1
```

**Kopírujte zálohy mimo server** (NAS, jiný stroj). Záloha na stejném disku
nechrání před výpadkem disku.

## 5. Obnova

Obnova přepíše databázi. Vždy nejdřív ověřte, že máte aktuální zálohu.

```bash
cd /opt/rboard
docker compose stop api worker

# Interaktivní potvrzení; pro skripty FORCE=true
docker compose run --rm --entrypoint bash \
  -e FORCE=true \
  backup /scripts/restore.sh /backups/rboard-XXXX.dump

docker compose up -d api worker
curl -fsS https://board.vasedomena.cz/healthz
```

Skript ověří checksum, obnoví data v jedné transakci a poté znovu nastaví
oprávnění aplikační role (`scripts/post-restore.sql`). Bez toho by po obnově
aplikace narazila na „permission denied“.

**Test obnovy dělejte na izolované databázi**, ne na produkci:

```bash
docker compose exec db psql -U rboard_master -d postgres \
  -c "CREATE DATABASE rboard_restore_test OWNER rboard_auth"
docker compose run --rm --entrypoint bash \
  -e PGDATABASE=rboard_restore_test -e FORCE=true \
  backup /scripts/restore.sh /backups/rboard-XXXX.dump
# porovnejte počty, pak testovací DB smažte
```

## 6. Restart serveru

```bash
sudo reboot
# po startu:
cd /opt/rboard && docker compose ps
curl -fsS https://board.vasedomena.cz/healthz
```

Všechny služby mají `restart: unless-stopped` a data jsou v pojmenovaných
volumes (`db-data`, `redis-data`, `caddy-data`, `caddy-config`), takže se po
restartu samy zvednou a data zůstanou.

## 7. Přesun na jiný server

```bash
# starý server
docker compose run --rm backup
rsync -av backups/ novy-server:/opt/rboard/backups/
scp .env novy-server:/opt/rboard/.env      # obsahuje hesla – přenášejte bezpečně

# nový server
cd /opt/rboard && docker compose up -d --build
docker compose stop api worker
docker compose run --rm --entrypoint bash -e FORCE=true \
  backup /scripts/restore.sh /backups/rboard-XXXX.dump
docker compose up -d
```

Poté přepněte DNS A záznam. Caddy si certifikát vystaví sám.

## 8. HTTPS a doména

- Caddy získává certifikát automaticky pro `RBOARD_DOMAIN`.
- Proměnná `RBOARD_ACME_EMAIL` **se už nepoužívá** – prázdná hodnota dřív
  shodila start Caddy. E-mail pro Let's Encrypt není potřeba.
- Pro test bez veřejné domény: `RBOARD_DOMAIN=localhost` (Caddy použije
  lokální certifikát).
- Porty 80 i 443 musí být dostupné z internetu, jinak ACME výzva selže.
- HSTS hlavička se posílá jen s `RBOARD_COOKIE_SECURE=true`.

## 9. Bezpečnostní checklist

- [ ] `.env` má práva `600` a není v Gitu
- [ ] Tři databázová hesla jsou různá a náhodná (32+ znaků)
- [ ] `NODE_ENV=production`, `RBOARD_COOKIE_SECURE=true`
- [ ] `RBOARD_SEED_DEMO=false`
- [ ] `docker compose ps` neukazuje žádné `0.0.0.0:5432` ani `6379`
- [ ] Firewall pustí jen 22/80/443
- [ ] SSH jen klíčem, root login zakázaný
- [ ] Po bootstrapu smazaný `RBOARD_ADMIN_PASSWORD` z `.env`
- [ ] Zálohy se kopírují mimo server a obnova je otestovaná
- [ ] Pravidelné aktualizace: `docker compose pull && docker compose up -d`
- [ ] Integrace: `VAPI_WEBHOOK_SECRET` (nebo `VAPI_WEBHOOK_TOKEN`) je nastavený,
      jinak webhook vrací 503. SMS a WhatsApp zatím živý adaptér nemají –
      jejich klíče nic nezapnou, viz `docs/INTEGRATIONS.md`
- [ ] Kdo má přístup k Docker socketu, vidí env kontejnerů (`docker inspect`).
      Server proto musí mít jen důvěryhodné administrátory

## 10. Logy a monitoring

```bash
docker compose logs -f api       # JSON, jeden řádek na request
docker compose logs -f worker
docker compose logs -f proxy
```

- `/healthz` – API + databáze (používá i Caddy a Docker healthcheck)
- `/readyz` – migrace aplikované
- `/api/admin/system` – verze, migrace, stav fronty (jen admin)

## 11. Řešení potíží

| Příznak | Příčina | Řešení |
| --- | --- | --- |
| `api` restartuje, log „permission denied for table“ | obnova proběhla jako superuser | obnovte jako `rboard_auth`, nebo spusťte `scripts/post-restore.sql` |
| `curl` vrátí 502 | API neběží / není healthy | `docker compose logs api` |
| Caddy nenaběhne hned | čeká na healthy API | normální, `start_period` je 30 s |
| Certifikát se nevystaví | port 80/443 zavřený nebo DNS nemíří na server | zkontrolujte firewall a `dig +short vase.domena` |
| „databáze neobsahuje administrátora“ | prázdné `RBOARD_ADMIN_*` | doplňte do `.env` a restartujte `api` |
| Worker je unhealthy | neběží heartbeat | `docker compose logs worker` |

## 12. Co bylo ověřeno (a co ne)

| Test | Stav | Jak |
| --- | --- | --- |
| `docker-compose.yml` platný | ✅ | `docker compose config` (v2.29.7) |
| Jen proxy publikuje porty | ✅ | `docker compose ps`: 5432/6379 nikde |
| Caddyfile platný (doména i localhost) | ✅ | `caddy validate` (v2.8.4) |
| Migrace 001–030 na čisté DB | ✅ | nativní PostgreSQL 15 i kontejner `db` |
| Opakované migrace | ✅ | druhý běh = „žádné migrace“ |
| Bootstrap admina + odmítnutí demo hesel | ✅ | prázdná DB, čtyři scénáře |
| Přihlášení scram-sha-256 | ✅ | cluster s `password_encryption=scram-sha-256` |
| RLS izolace tenantů | ✅ | dotazy pod `rboard_app` |
| Demo účty v produkci prázdné | ✅ | `/api/demo-accounts` → `{"accounts":[]}` |
| Restart bez ztráty dat | ✅ | stop/start API, data i loginy |
| Záloha + obnova včetně grantů | ✅ | obnova do nové DB v běžícím stacku |
| Produkční build (UI+API 1 proces) | ✅ | `bun run build` + `server/start.ts` |
| **Docker image build** | ✅ | `docker build -t rboard:latest .` (268 MB) |
| **`docker compose up` celého stacku** | ✅ | api/db/redis/worker/proxy healthy |
| **Chod přes skutečný reverse proxy** | ✅ | Caddy HTTPS, 15/15 kontrol (`artifacts/qa/deploy-check.py`) |
| **Záloha a obnova v Dockeru** | ✅ | checksum, 30 migrací, tenant izolace po obnově |
| **Let's Encrypt certifikát** | ❌ | nutná veřejná doména a porty 80/443 |
| **Živé integrace (Vapi hovor, SMS, WhatsApp)** | ❌ | nutné reálné credentials a svolení |
| Vizuální kontrola UI | ⚠️ | HTTP kontrola + prohlížeč, bez posouzení vzhledu |

Zbývající ❌ nejde v izolovaném prostředí ověřit. Postup pro ně:
`docs/INTEGRATIONS.md` (credentials) a sekce 8 (HTTPS) níže.

## 13. Automatizované skripty

| Skript | Kde běží | Co dělá |
| --- | --- | --- |
| `scripts/gen-env.sh <doména> [e-mail]` | server | vytvoří `.env` s náhodnými hesly (600), existující nepřepíše |
| `scripts/preflight.sh` | server, před nasazením | jen čte: OS, paměť, disk, Docker, porty, DNS, firewall, `.env`. Nic nemění |
| `scripts/deploy.sh` | server | záloha → build → start → healthchecky → ověření verze; při chybě rollback |
| `scripts/prod-smoke.py <url>` | server, po nasazení | 41 kontrol proti veřejné doméně, report do `artifacts/deploy/` |

Reporty (`artifacts/deploy/*.md`, `*.json`) neobsahují tajemství a dají se
bezpečně přiložit k auditu.

### Návratový kód a co s ním

- `preflight.sh` → `1`: něco je blokátor. Opravte podle výpisu, pak znovu.
- `deploy.sh` → `1`: nasazení selhalo a byl vrácen předchozí image. Podívejte
  se na `docker compose logs --tail=100 api`; data jsou ze zálohy před změnou.
- `prod-smoke.py` → `1`: některá kontrola selhala. Report pojmenuje kterou.

### Rollback ručně

```bash
docker tag rboard:rollback rboard:latest
docker compose up -d
curl -fsS https://<doména>/healthz
```

`deploy.sh` před každým buildem označí stávající image jako `rboard:rollback`.
