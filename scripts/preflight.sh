#!/usr/bin/env bash
# ============================================================================
# rBoard – preflight před nasazením na produkční server
#
# Spusťte na cílovém serveru v adresáři projektu, PŘED prvním startem:
#   ./scripts/preflight.sh
#
# Skript nic nemění. Jen čte a vypisuje PASS / WARN / FAIL.
# Návratový kód: 0 = bez blokátorů, 1 = alespoň jeden FAIL.
#
# Výstup se ukládá do artifacts/deploy/preflight-<čas>.txt (pro report).
# ============================================================================
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
PROJECT_DIR="$(pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="$PROJECT_DIR/artifacts/deploy"
mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/preflight-$STAMP.txt"

FAILS=0
WARNS=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() { WARNS=$((WARNS + 1)); printf 'WARN  %s\n' "$*"; }
fail() { FAILS=$((FAILS + 1)); printf 'FAIL  %s\n' "$*"; }
info() { printf '      %s\n' "$*"; }
head2() { printf '\n-- %s\n' "$*"; }

# Veškerý výstup jde i do souboru.
exec > >(tee "$OUT") 2>&1

echo "rBoard preflight – $(date -u '+%Y-%m-%d %H:%M UTC')"
echo "adresář: $PROJECT_DIR"

# --- načtení .env bez spouštění kódu ---------------------------------------
ENV_FILE="$PROJECT_DIR/.env"
get_env() { # get_env KEY
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed 's/^"//; s/"$//'
}

# ===========================================================================
head2 "1. Systém"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  info "OS: ${PRETTY_NAME:-neznámý} ($(uname -m))"
else
  warn "nelze přečíst /etc/os-release"
fi
KERNEL="$(uname -r)"
info "kernel: $KERNEL"

MEM_MB="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
if [ "$MEM_MB" -ge 1800 ]; then
  pass "paměť: ${MEM_MB} MB"
else
  warn "paměť: ${MEM_MB} MB – pro PostgreSQL + API + worker doporučujeme 2 GB+"
fi

FREE_GB="$(df -Pk "$PROJECT_DIR" | awk 'NR==2 {printf "%d", $4/1024/1024}')"
if [ "$FREE_GB" -ge 10 ]; then
  pass "volné místo v $PROJECT_DIR: ${FREE_GB} GB"
elif [ "$FREE_GB" -ge 4 ]; then
  warn "volné místo: ${FREE_GB} GB – zálohy a logy mohou místo rychle spotřebovat"
else
  fail "volné místo: ${FREE_GB} GB – málo pro image, DB a zálohy"
fi

if command -v timedatectl >/dev/null 2>&1; then
  if timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes; then
    pass "čas je synchronizovaný (NTP)"
  else
    warn "čas není synchronizovaný – podpisy webhooků mají toleranci 5 min"
  fi
fi

# ===========================================================================
head2 "2. Docker"
if ! command -v docker >/dev/null 2>&1; then
  fail "docker není nainstalovaný (apt install docker.io docker-compose-plugin)"
else
  if docker info >/dev/null 2>&1; then
    pass "docker daemon běží: $(docker version --format '{{.Server.Version}}' 2>/dev/null)"
  else
    fail "docker daemon neběží nebo nemáte právo k socketu (sudo usermod -aG docker \$USER)"
  fi
  if docker compose version >/dev/null 2>&1; then
    pass "docker compose v2: $(docker compose version --short 2>/dev/null)"
  else
    fail "chybí docker compose v2 – v1 neumí 'name:' ani profily. Nainstalujte docker-compose-plugin"
  fi
fi

for cmd in curl openssl sha256sum; do
  command -v "$cmd" >/dev/null 2>&1 || warn "chybí utilita '$cmd' (používá ji preflight i smoke test)"
done

# ===========================================================================
head2 "3. Projekt a existující data"
if [ -f "$PROJECT_DIR/docker-compose.yml" ]; then
  pass "docker-compose.yml nalezen"
else
  fail "v $PROJECT_DIR není docker-compose.yml – jste ve správném adresáři?"
fi

if [ -f "$ENV_FILE" ]; then
  pass ".env existuje"
  MODE="$(stat -c '%a' "$ENV_FILE")"
  if [ "$MODE" = "600" ] || [ "$MODE" = "400" ]; then
    pass ".env má práva $MODE"
  else
    fail ".env má práva $MODE – nastavte 'chmod 600 .env' (obsahuje hesla)"
  fi
else
  fail ".env chybí – zkopírujte .env.example a doplňte hodnoty"
fi

# Existující instalace: nikdy nepřepisovat bez vědomí operátora.
RUNNING="$(docker compose ps -q 2>/dev/null | wc -l | tr -d ' ')"
if [ "${RUNNING:-0}" -gt 0 ]; then
  warn "detekováno $RUNNING běžících kontejnerů projektu – jde o aktualizaci, ne první nasazení"
  info "deploy.sh v takovém případě nejdřív udělá zálohu"
fi
VOLUMES="$(docker volume ls -q --filter name=rboard_ 2>/dev/null | wc -l | tr -d ' ')"
if [ "${VOLUMES:-0}" -gt 0 ]; then
  info "existující volumes: $VOLUMES (data zůstanou zachována)"
fi

if [ -d "$PROJECT_DIR/backups" ]; then
  if [ -w "$PROJECT_DIR/backups" ]; then
    pass "adresář backups je zapisovatelný"
  else
    fail "adresář backups není zapisovatelný"
  fi
  DB_FS="$(df -Pk "$PROJECT_DIR/backups" | awk 'NR==2 {print $1}')"
  ROOT_FS="$(df -Pk / | awk 'NR==2 {print $1}')"
  if [ "$DB_FS" = "$ROOT_FS" ]; then
    warn "zálohy leží na stejném filesystému jako aplikace – kopírujte je mimo server"
  fi
else
  warn "adresář backups chybí (vytvoří ho první záloha)"
fi

# ===========================================================================
head2 "4. Konfigurace (.env)"
if [ -f "$ENV_FILE" ]; then
  require_env() { # require_env KEY [minlen]
    local key="$1" min="${2:-1}" value
    value="$(get_env "$key")"
    if [ -z "$value" ]; then
      fail "$key není nastavený"
    elif printf '%s' "$value" | grep -qi 'zmente-me\|change-me\|example\|TODO'; then
      fail "$key obsahuje zástupnou hodnotu"
    elif [ "${#value}" -lt "$min" ]; then
      fail "$key je kratší než $min znaků"
    else
      pass "$key je nastavený (${#value} znaků)"
    fi
  }

  require_env POSTGRES_MASTER_PASSWORD 24
  require_env RBOARD_DB_PASSWORD 24
  require_env RBOARD_DB_APP_PASSWORD 24
  require_env REDIS_PASSWORD 16
  require_env RBOARD_ADMIN_EMAIL 5

  # Tři databázová hesla musí být různá.
  P1="$(get_env POSTGRES_MASTER_PASSWORD)"; P2="$(get_env RBOARD_DB_PASSWORD)"; P3="$(get_env RBOARD_DB_APP_PASSWORD)"
  if [ -n "$P1" ] && [ "$P1" = "$P2" ]; then fail "master a auth heslo jsou stejné"; fi
  if [ -n "$P2" ] && [ "$P2" = "$P3" ]; then fail "auth a app heslo jsou stejné"; fi

  [ "$(get_env NODE_ENV)" = "production" ] && pass "NODE_ENV=production" || fail "NODE_ENV musí být production"
  [ "$(get_env RBOARD_SEED_DEMO)" = "false" ] && pass "RBOARD_SEED_DEMO=false" || fail "RBOARD_SEED_DEMO musí být false"
  [ "$(get_env RBOARD_COOKIE_SECURE)" = "true" ] && pass "RBOARD_COOKIE_SECURE=true" || fail "RBOARD_COOKIE_SECURE musí být true"

  DOMAIN="$(get_env RBOARD_DOMAIN)"
  PUBLIC_URL="$(get_env RBOARD_PUBLIC_URL)"
  if [ -z "$DOMAIN" ] || [ "$DOMAIN" = "localhost" ]; then
    fail "RBOARD_DOMAIN není veřejná doména (je '${DOMAIN:-prázdné}') – Let's Encrypt certifikát nevznikne"
  else
    pass "RBOARD_DOMAIN=$DOMAIN"
  fi
  if [ "$PUBLIC_URL" = "https://$DOMAIN" ]; then
    pass "RBOARD_PUBLIC_URL odpovídá doméně"
  else
    fail "RBOARD_PUBLIC_URL ('$PUBLIC_URL') musí být https://$DOMAIN – jinak cookie a origin guard nesedí"
  fi

  if [ -n "$(get_env VAPI_WEBHOOK_SECRET)" ] || [ -n "$(get_env VAPI_WEBHOOK_TOKEN)" ]; then
    pass "Vapi webhook je zabezpečený (HMAC nebo token)"
  else
    warn "VAPI_WEBHOOK_SECRET i VAPI_WEBHOOK_TOKEN jsou prázdné – webhook vrátí 503"
  fi

  if [ -n "$(get_env RBOARD_ACME_EMAIL)" ]; then
    info "RBOARD_ACME_EMAIL je nastavený; aktuální Caddyfile ho nepoužívá – certifikát vznikne i bez něj, nedorazí ale upozornění na expiraci"
  else
    info "RBOARD_ACME_EMAIL není nastavený (certifikát to neblokuje)"
  fi
fi

# ===========================================================================
head2 "5. Porty"
port_owner() { # port_owner 80
  if command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$1" 2>/dev/null | head -1
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltnp 2>/dev/null | awk -v p=":$1" '$4 ~ p {print; exit}'
  fi
}
PROXY_RUNNING=0
docker compose ps --status running 2>/dev/null | grep -q 'proxy' && PROXY_RUNNING=1
for port in 80 443; do
  OWNER="$(port_owner "$port")"
  if [ -z "$OWNER" ]; then
    pass "port $port je volný"
  elif [ "$PROXY_RUNNING" = "1" ] && printf '%s' "$OWNER" | grep -q 'docker-proxy\|caddy'; then
    pass "port $port drží náš proxy kontejner"
  else
    fail "port $port je obsazený jinou službou: $OWNER"
  fi
done

# ===========================================================================
head2 "6. DNS a veřejná adresa"
if [ -n "${DOMAIN:-}" ] && [ "$DOMAIN" != "localhost" ]; then
  RESOLVED="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')"
  if [ -n "$RESOLVED" ]; then
    pass "$DOMAIN → $RESOLVED"
  else
    fail "$DOMAIN se nerozlišuje na IPv4 – nastavte A záznam"
  fi
  PUBLIC_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
  if [ -n "$PUBLIC_IP" ]; then
    info "veřejná IP tohoto serveru: $PUBLIC_IP"
    if [ -n "$RESOLVED" ] && ! printf '%s' "$RESOLVED" | grep -qw "$PUBLIC_IP"; then
      fail "DNS nemíří na tento server – certifikát se nevydá"
    fi
  else
    warn "nepodařilo se zjistit veřejnou IP (bez internetu?)"
  fi
else
  warn "kontrola DNS přeskočena – není veřejná doména"
fi

# ===========================================================================
head2 "7. Firewall"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
  info "ufw je aktivní"
  for port in 80 443 22; do
    if ufw status 2>/dev/null | grep -qE "^$port(/tcp)?[[:space:]]+ALLOW"; then
      pass "ufw povoluje $port"
    else
      warn "ufw nepovoluje $port"
    fi
  done
  if ufw status 2>/dev/null | grep -qE '^5432|^6379'; then
    fail "ufw povoluje databázi nebo Redis zvenčí"
  else
    pass "ufw nepovoluje 5432/6379"
  fi
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  info "firewalld je aktivní: $(firewall-cmd --list-ports 2>/dev/null)"
else
  warn "nenašel jsem aktivní ufw ani firewalld – ověřte firewall ručně (nft/iptables/cloud SG)"
fi

# ===========================================================================
echo
echo "======================================================================"
if [ "$FAILS" -gt 0 ]; then
  echo "VÝSLEDEK: $FAILS blokátorů, $WARNS varování – nasazení NEspouštět."
  echo "Report: $OUT"
  exit 1
fi
echo "VÝSLEDEK: 0 blokátorů, $WARNS varování – připraveno k nasazení."
echo "Report: $OUT"
