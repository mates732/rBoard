#!/usr/bin/env bash
# ============================================================================
# rBoard – nasazení / aktualizace na serveru
#
#   ./scripts/deploy.sh                 # build + start/aktualizace
#   ./scripts/deploy.sh --no-build      # použít existující image rboard:latest
#   ./scripts/deploy.sh --skip-backup   # jen když víte, proč (první instalace)
#
# Co dělá:
#   1. ověří, že je co nasadit (soubor .env, docker, compose v2),
#   2. pokud už databáze obsahuje data, udělá zálohu – a bez ní nepokračuje,
#   3. postaví image s verzí (datum+čas) a ponechá předchozí pro rollback,
#   4. spustí stack a čeká na healthchecky,
#   5. ověří /healthz přes proxy a že běží právě nová verze,
#   6. při neúspěchu vrátí předchozí image a stack znovu spustí.
#
# Nic nemaže. Existující volumes ani .env se nemění.
# ============================================================================
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
PROJECT_DIR="$(pwd)"
ENV_FILE="$PROJECT_DIR/.env"

BUILD=1
BACKUP=1
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    --skip-backup) BACKUP=0 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Neznámý argument: $arg" >&2; exit 2 ;;
  esac
done

FAILS=0
step() { printf '\n== %s\n' "$*"; }
ok()   { printf 'OK    %s\n' "$*"; }
bad()  { FAILS=$((FAILS + 1)); printf 'CHYBA %s\n' "$*"; }
info() { printf '      %s\n' "$*"; }
die()  { printf '\n✗ %s\n' "$*" >&2; exit 1; }

get_env() { sed -n "s/^$1=//p" "$ENV_FILE" 2>/dev/null | tail -1 | sed 's/^"//; s/"$//'; }

# ===========================================================================
step "Kontrola předpokladů"
[ -f "$ENV_FILE" ] || die ".env chybí. Zkopírujte .env.example a doplňte hodnoty."
[ "$(stat -c '%a' "$ENV_FILE")" = "600" ] || die ".env nemá práva 600 (chmod 600 .env)."
docker info >/dev/null 2>&1 || die "docker daemon není dostupný."
docker compose version >/dev/null 2>&1 || die "chybí docker compose v2."

DOMAIN="$(get_env RBOARD_DOMAIN)"
DB_NAME="$(get_env RBOARD_DB)"; DB_NAME="${DB_NAME:-rboard}"
MASTER_USER="$(get_env POSTGRES_MASTER_USER)"; MASTER_USER="${MASTER_USER:-rboard_master}"
VERSION="${RBOARD_VERSION:-$(date -u +%Y%m%dT%H%M%SZ)}"
ok "verze k nasazení: $VERSION"
info "doména: ${DOMAIN:-<nenastavena>}"

if [ -z "$DOMAIN" ] || [ "$DOMAIN" = "localhost" ]; then
  info "doména je localhost – certifikát bude lokální, ne Let's Encrypt"
fi

# ===========================================================================
step "Záloha před změnou"
DB_UP=0
if docker compose ps --status running --services 2>/dev/null | grep -qx db; then
  if docker compose exec -T db psql -U "$MASTER_USER" -d "$DB_NAME" -tAc \
      "select count(*) from clients" >/tmp/rboard-clients.txt 2>/dev/null; then
    DB_UP=1
    ROWS="$(tr -d '[:space:]' < /tmp/rboard-clients.txt)"
    info "databáze obsahuje $ROWS klientů"
  fi
fi

if [ "$DB_UP" = "1" ] && [ "$BACKUP" = "1" ]; then
  if docker compose run --rm --no-deps backup 2>&1 | tail -4; then
    LATEST="$(ls -1t "$PROJECT_DIR/backups"/rboard-*.dump 2>/dev/null | head -1)"
    [ -n "$LATEST" ] || die "záloha nevznikla – končím, ať neztratíme data."
    ( cd "$PROJECT_DIR/backups" && sha256sum -c "$(basename "$LATEST").sha256" >/dev/null ) \
      || die "checksum zálohy nesedí – končím."
    ok "záloha ověřena: $(basename "$LATEST")"
  else
    die "záloha selhala – končím před jakoukoli změnou."
  fi
elif [ "$DB_UP" = "1" ]; then
  info "záloha přeskočena (--skip-backup)"
else
  info "první instalace nebo DB neběží – záloha není potřeba"
fi

# ===========================================================================
step "Image"
PREVIOUS_ID="$(docker image inspect rboard:latest --format '{{.Id}}' 2>/dev/null || true)"
if [ -n "$PREVIOUS_ID" ]; then
  docker tag rboard:latest rboard:rollback 2>/dev/null || true
  ok "předchozí image uložen jako rboard:rollback"
else
  info "žádný předchozí image – rollback nebude možný"
fi

if [ "$BUILD" = "1" ]; then
  if docker build -t "rboard:$VERSION" -t rboard:latest . ; then
    ok "image postaven: rboard:$VERSION"
  else
    die "build selhal – produkce zůstala nedotčená."
  fi
else
  [ -n "$PREVIOUS_ID" ] || die "--no-build, ale image rboard:latest neexistuje."
  docker tag rboard:latest "rboard:$VERSION"
  ok "používám existující image jako $VERSION"
fi

# ===========================================================================
step "Start stacku"
if ! RBOARD_VERSION="$VERSION" docker compose up -d --remove-orphans; then
  bad "docker compose up selhal"
fi

wait_healthy() { # wait_healthy service timeout_s
  local svc="$1" limit="${2:-180}" waited=0 state
  while [ "$waited" -lt "$limit" ]; do
    state="$(docker inspect "rboard-${svc}-1" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || echo missing)"
    [ "$state" = "healthy" ] && { ok "$svc je healthy (${waited}s)"; return 0; }
    [ "$state" = "exited" ] || [ "$state" = "missing" ] && { bad "$svc je $state"; return 1; }
    sleep 3; waited=$((waited + 3))
  done
  bad "$svc není healthy po ${limit}s (stav: $state)"
  return 1
}

wait_healthy api 180 || FAILS=$((FAILS + 1))
wait_healthy worker 90 || FAILS=$((FAILS + 1))
wait_healthy proxy 90 || FAILS=$((FAILS + 1))

# ===========================================================================
step "Ověření přes proxy"
CURL_OPTS=(-fsS --max-time 15)
if [ "${DOMAIN:-}" = "localhost" ] || [ -z "${DOMAIN:-}" ]; then
  CURL_OPTS+=(-k --resolve "localhost:443:127.0.0.1")
  HEALTH_URL="https://localhost/healthz"
  READY_URL="https://localhost/readyz"
else
  HEALTH_URL="https://$DOMAIN/healthz"
  READY_URL="https://$DOMAIN/readyz"
fi

HEALTH="$(curl "${CURL_OPTS[@]}" "$HEALTH_URL" 2>/dev/null || true)"
if [ -z "$HEALTH" ]; then
  bad "/healthz přes proxy neodpovídá"
else
  ok "/healthz: $HEALTH"
  printf '%s' "$HEALTH" | grep -q "\"version\":\"$VERSION\"" \
    && ok "běží nasazená verze $VERSION" \
    || bad "verze v /healthz nesedí s $VERSION"
  printf '%s' "$HEALTH" | grep -q '"database":"up"' \
    && ok "databáze je up" || bad "databáze není up"
fi

STATUS="$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$READY_URL" 2>/dev/null || echo 000)"
[ "$STATUS" = "200" ] && ok "/readyz 200" || bad "/readyz vrátil $STATUS"

# ===========================================================================
if [ "$FAILS" -gt 0 ]; then
  step "ROLLBACK"
  if [ -n "$PREVIOUS_ID" ]; then
    docker tag rboard:rollback rboard:latest
    PREV_VERSION="$(docker image inspect rboard:rollback --format '{{index .Config.Labels "rboard.version"}}' 2>/dev/null || true)"
    docker compose up -d 2>&1 | tail -3
    sleep 10
    info "vrácen předchozí image ${PREVIOUS_ID:0:12}"
    docker compose ps --format "table {{.Service}}\t{{.Status}}"
  else
    info "nebyl žádný předchozí image – stack zůstává ve stavu po neúspěšném startu"
  fi
  echo
  echo "✗ Nasazení selhalo ($FAILS chyb). Podívejte se na: docker compose logs --tail=100 api"
  exit 1
fi

echo
echo "======================================================================"
echo "✓ Nasazeno: $VERSION"
docker compose ps --format "table {{.Service}}\t{{.Status}}"
echo
echo "Další krok: ./scripts/prod-smoke.py https://${DOMAIN:-localhost}"
