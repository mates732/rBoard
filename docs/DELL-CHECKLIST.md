# Checklist prvního nasazení na Dell server

Postupujte popořadě. Každý krok má očekávaný výsledek – pokud nesedí, zastavte
se a vyřešte ho dřív, než půjdete dál. **Nic z produkčních údajů nepatří do
chatu, e-mailu ani do Gitu.**

Časy jsou orientační pro čistý server.

---

## Fáze A – server (jednorázově, ~15 min)

### A1. Přístup a základ systému

```bash
ssh root@IP_SERVERU
apt update && apt upgrade -y
timedatectl set-timezone Europe/Prague
adduser deploy && usermod -aG sudo deploy
# zkopírujte svůj veřejný klíč:
rsync --archive --chown=deploy:deploy ~/.ssh/authorized_keys deploy@IP_SERVERU:/home/deploy/.ssh/
```

**Očekávaný výsledek:** `ssh deploy@IP_SERVERU` funguje bez hesla.

### A2. Zákaz přihlášení rootem a heslem

```bash
sudo sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart ssh
```

**Očekávaný výsledek:** nové SSH spojení jde jen klíčem; `ssh root@…` je odmítnut.
Nezavírejte současnou session, dokud si nové spojení neověříte.

### A3. Firewall

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose
```

**Očekávaný výsledek:** ve výpisu jen 22, 80, 443. Porty 5432 a 6379 nikde.

### A4. Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker deploy
# odhlaste se a znovu přihlaste
docker --version && docker compose version
```

**Očekávaný výsledek:** Docker Engine 24+ a Compose v2 (`v2.x`).

### A5. DNS

```bash
dig +short board.vasedomena.cz
```

**Očekávaný výsledek:** vrací veřejnou IP serveru. Pokud ne, počkejte na
propagaci (TTL) – bez toho Let's Encrypt certifikát nevystaví.

---

## Fáze B – projekt a konfigurace (~10 min)

### B1. Kód na server

```bash
sudo mkdir -p /opt/rboard && sudo chown deploy:deploy /opt/rboard
git clone <URL_REPOZITARE> /opt/rboard
cd /opt/rboard
```

**Očekávaný výsledek:** v `/opt/rboard` jsou `Dockerfile`, `docker-compose.yml`,
`db/`, `server/`, `scripts/`, `deploy/`.

### B2. Tajemství

```bash
cp .env.example .env
chmod 600 .env

echo "master: $(openssl rand -base64 32)"
echo "auth:   $(openssl rand -base64 32)"
echo "app:    $(openssl rand -base64 32)"
echo "redis:  $(openssl rand -base64 32)"
echo "admin:  $(openssl rand -base64 24)"
```

Hodnoty vložte do `.env`. **Poznamenejte si heslo administrátora** do správce
hessel – v `.env` ho po prvním startu smažete.

**Očekávaný výsledek:** `.env` má všechna tři databázová hesla **různá**, admin
heslo má 12+ znaků a není `Admin123!` ani nic začínajícího `zmente-me`.

### B3. Kontrola konfigurace

```bash
docker compose config -q && echo "compose OK"
docker compose --profile ops config --services
```

**Očekávaný výsledek:** `compose OK`, seznam obsahuje
`api backup db proxy redis worker`.

### B4. Zkontrolujte, že se necommitne `.env`

```bash
git status --short
git check-ignore -v .env
```

**Očekávaný výsledek:** `.env` se ve `git status` neobjeví (je v `.gitignore`).

---

## Fáze C – první start (~5 min)

### C1. Build

```bash
cd /opt/rboard
docker compose build 2>&1 | tail -20
```

**Očekávaný výsledek:** build doběhne bez chyby, poslední řádek typu
`naming to docker.io/library/rboard:latest`. **Toto je krok, který v našem
prostředí nešel spustit** – pokud selže, je to první místo k opravě.

### C2. Start stacku

```bash
docker compose up -d
sleep 20
docker compose ps
```

**Očekávaný výsledek:** `db`, `redis`, `api`, `proxy` ve stavu `running`
(a `healthy` u těch, které mají healthcheck), `worker` `running`.
Žádná služba ve stavu `restarting`.

### C3. Logy prvního startu

```bash
docker compose logs api | grep -E "start|bootstrap|naslouchá"
```

**Očekávaný výsledek:**
```
[start] databáze dostupná
[start] aplikuji databázové migrace
• aplikováno migrací: 5
[bootstrap] vytvořen administrátorský účet …@…
[bootstrap] po prvním přihlášení odstraňte RBOARD_ADMIN_PASSWORD z .env
… "msg":"rBoard API naslouchá"
```

Žádné heslo se v logu nesmí objevit.

### C4. Healthcheck

```bash
curl -fsS https://board.vasedomena.cz/healthz
curl -fsS https://board.vasedomena.cz/readyz
```

**Očekávaný výsledek:**
```json
{"status":"ok","database":"up","latencyMs":…,"version":"…"}
{"status":"ready"}
```

### C5. HTTPS certifikát

```bash
curl -sI https://board.vasedomena.cz | grep -iE "strict-transport|x-frame|content-security"
echo | openssl s_client -connect board.vasedomena.cz:443 -servername board.vasedomena.cz 2>/dev/null | openssl x509 -noout -issuer -dates
```

**Očekávaný výsledek:** issuer je Let's Encrypt, `notAfter` v budoucnosti,
v hlavičkách je HSTS, `X-Frame-Options: DENY` a CSP.

---

## Fáze D – funkční ověření v prohlížeči (~10 min)

### D1. Přihlášení administrátora

Otevřete `https://board.vasedomena.cz`, přihlaste se e-mailem a heslem z `.env`.

**Očekávaný výsledek:** dashboard se načte, v levém menu jsou Klienti, Asistenti,
Spotřeba, Fakturace, Upozornění, Audit. Na přihlašovací stránce **není** sekce
„Demo účty“ a formulář **není** předvyplněný.

### D2. Ověření, že demo nejde použít

```bash
curl -s https://board.vasedomena.cz/api/demo-accounts
```

**Očekávaný výsledek:** `{"accounts":[]}`

### D3. Vytvoření klienta

V UI → Klienti → „Nový klient“, vyplňte testovací firmu s vlastním e-mailem
a heslem (12+ znaků). Uložte.

**Očekávaný výsledek:** klient se objeví v seznamu bez značky „demo“.
Přihlášení jeho e-mailem a heslem funguje a vidí **jen svá** data.

### D4. Izolace tenantů

Přihlaste se jako testovací klient a zkuste v prohlížeči otevřít
`https://board.vasedomena.cz/admin/klienti`.

**Očekávaný výsledek:** přesměrování na klientský portál, žádná administrace.

### D5. Kontrola, že DB není zvenčí dostupná

```bash
# z jiného stroje, ne ze serveru:
nc -zv board.vasedomena.cz 5432     # musí selhat
nc -zv board.vasedomena.cz 6379     # musí selhat
```

**Očekávaný výsledek:** „Connection refused“ nebo timeout u obou.

---

## Fáze E – zálohy a restart (~15 min)

### E1. Záloha

```bash
cd /opt/rboard
docker compose run --rm backup
ls -lh backups/
```

**Očekávaný výsledek:** soubor `rboard-YYYYMMDDTHHMMSSZ.dump` + `.sha256`,
velikost v řádu stovek kB.

### E2. Test obnovy na izolované databázi (NIKDY na produkci)

```bash
DUMP=$(ls -t backups/*.dump | head -1)
docker compose exec -T db psql -U rboard_master -d postgres \
  -c "CREATE DATABASE rboard_restore_test OWNER rboard_auth"
docker compose run --rm --entrypoint bash \
  -e PGDATABASE=rboard_restore_test -e FORCE=true \
  backup /scripts/restore.sh "/backups/$(basename "$DUMP")"

# porovnání počtů
docker compose exec -T db psql -U rboard_auth -d rboard \
  -c "SELECT count(*) AS klienti_produkce FROM clients"
docker compose exec -T db psql -U rboard_auth -d rboard_restore_test \
  -c "SELECT count(*) AS klienti_obnova FROM clients"

# aplikace musí mít po obnově přístup
docker compose exec -T db psql -U rboard_app -d rboard_restore_test \
  -c "BEGIN; SELECT set_config('app.is_admin','true',true); SELECT count(*) FROM clients; COMMIT;"

# úklid
docker compose exec -T db psql -U rboard_master -d postgres \
  -c "DROP DATABASE rboard_restore_test"
```

**Očekávaný výsledek:** počty sedí, dotaz pod `rboard_app` vrátí číslo (ne
„permission denied“), testovací DB je smazaná.

### E3. Restart celého serveru

```bash
sudo reboot
# počkejte ~60 s, pak:
cd /opt/rboard && docker compose ps
curl -fsS https://board.vasedomena.cz/healthz
```

**Očekávaný výsledek:** všechny služby naskočily samy, healthz OK, přihlášení
administrátora i klienta funguje, data jsou stejná jako před restartem.

### E4. Trvalost volumes

```bash
docker volume ls | grep rboard
docker volume inspect rboard_db-data --format '{{.Mountpoint}}'
```

**Očekávaný výsledek:** existují `rboard_db-data`, `rboard_redis-data`,
`rboard_caddy-data`, `rboard_caddy-config`.

### E5. Zálohy mimo server

```bash
# z jiného stroje nebo na NAS:
rsync -av deploy@IP_SERVERU:/opt/rboard/backups/ /mnt/nas/rboard-backups/
```

**Očekávaný výsledek:** soubory jsou na druhém místě. Bez toho záloha
nechrání před výpadkem disku.

---

## Fáze F – úklid po nasazení

### F1. Odstranění bootstrap hesla

```bash
cd /opt/rboard
sed -i '/^RBOARD_ADMIN_PASSWORD=/d' .env
docker compose up -d --no-deps api
curl -fsS https://board.vasedomena.cz/healthz
```

**Očekávaný výsledek:** API běží dál, admin se znovu nevytváří (už existuje),
přihlášení funguje.

### F2. Automatické zálohy

```bash
sudo cp deploy/rboard-backup.service deploy/rboard-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rboard-backup.timer
systemctl list-timers rboard-backup.timer
```

**Očekávaný výsledek:** timer je aktivní, příští spuštění je zítra 02:30.

### F3. Zápis poznámek

Do provozní dokumentace si poznamenejte: IP serveru, doménu, kde jsou zálohy,
kdo má přístup a kdy proběhla poslední ověřená obnova.

---

## Rychlý souhrn příkazů (Fáze B–C)

```bash
# na serveru po SSH
sudo mkdir -p /opt/rboard && sudo chown "$USER":"$USER" /opt/rboard
git clone <URL_REPOZITARE> /opt/rboard
cd /opt/rboard
cp .env.example .env && chmod 600 .env
# … doplňte .env (doména, e-mail, tři DB hesla, admin heslo) …
docker compose config -q
docker compose build
docker compose up -d
docker compose ps
curl -fsS "https://$(grep '^RBOARD_DOMAIN=' .env | cut -d= -f2)/healthz"
```

## Co dělat, když něco nesedí

| Krok | Příznak | První kontrola |
| --- | --- | --- |
| C1 build | chyba při `bun install` nebo `vp build` | `docker compose build api 2>&1 \| tail -40` |
| C2 start | služba `restarting` | `docker compose logs <služba>` |
| C4 healthz | 502 | `docker compose logs api` – běží API? |
| C5 certifikát | timeout ACME | DNS A záznam, port 80/443, `docker compose logs proxy` |
| D1 login | „Server narazil na chybu“ | `docker compose logs api` – nejčastěji práva DB po obnově |
| E2 obnova | permission denied | obnova musí běžet jako `rboard_auth`, viz sekce 5 v DEPLOYMENT.md |
