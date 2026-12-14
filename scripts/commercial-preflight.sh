#!/usr/bin/env bash
# Read-only preflight pro nasazení cenového enginu + komerčního vynucování
# (migrace 031-034) na Dell. Skript NIKDY nemigruje ani nezapisuje –
# jen čte git stav, soubory migrací a (volitelně) produkční schéma
# přes docker compose exec psql (SELECT dotazy).
#
# Použití:
#   ./scripts/commercial-preflight.sh                 # commit + soubory
#   ./scripts/commercial-preflight.sh --db            # + stav produkční DB
#   ./scripts/commercial-preflight.sh --db --require 034
#                                                     # vyžaduj migraci >= 034
set -euo pipefail

cd "$(dirname "$0")/.."

fail=0
need_db=0
require_prefix=""

while [ $# -gt 0 ]; do
  case "$1" in
    --db) need_db=1 ;;
    --require) require_prefix="${2:?--require chce prefix verze, např. 034}"; shift ;;
    *) echo "Neznámý parametr: $1" >&2; exit 2 ;;
  esac
  shift
done

echo "== Git =="
git rev-parse --abbrev-ref HEAD 2>/dev/null || true
git rev-parse HEAD 2>/dev/null || true
git status --porcelain=v1 2>/dev/null | head -n 20 || true

echo
echo "== Migrace 031-034 (soubory) =="
for f in \
  db/migrations/031_pricing_engine.sql \
  db/migrations/032_commercial_enforcement.sql \
  db/migrations/033_adjustment_refund_kind.sql \
  db/migrations/034_recurring_billing_hybrid.sql; do
  if [ -f "$f" ]; then
    echo "OK   $f"
  else
    echo "CHYBÍ $f"
    fail=1
  fi
done

if [ "$need_db" = "1" ]; then
  DB_NAME="${RBOARD_DB_NAME:-rboard}"
  echo
  echo "== Produkční DB (read-only přes docker compose, db=$DB_NAME) =="
  versions="$(docker compose exec -T db psql -U rboard_auth -d "$DB_NAME" -Atc \
    "SELECT version FROM schema_migrations ORDER BY version")"
  echo "Aplikované migrace:"
  echo "$versions" | sed 's/^/  /'
  echo "Klíčové tabulky:"
  docker compose exec -T db psql -U rboard_auth -d "$DB_NAME" -Atc \
    "SELECT tablename FROM pg_tables WHERE schemaname='public'
       AND tablename IN ('cost_components','tariffs','customer_agreements',
                         'financial_ledger','usage_limit_states',
                         'billing_subscriptions','subscription_charges')
     ORDER BY tablename" | sed 's/^/  /'
  if [ -n "$require_prefix" ]; then
    if printf '%s\n' "$versions" | grep -q "^${require_prefix}"; then
      echo "OK   migrace ${require_prefix} je aplikována"
    else
      echo "CHYBÍ migrace s prefixem ${require_prefix}"
      fail=1
    fi
  fi
fi

echo
if [ "$fail" = "1" ]; then
  echo "PREFLIGHT: NENÍ PŘIPRAVEN (viz výše)"
  exit 1
fi
echo "PREFLIGHT: OK (read-only kontroly prošly)"
