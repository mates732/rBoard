#!/usr/bin/env bash
# Izolovaná testovací databáze.
#
# Testy nikdy nesmí běžet proti vývojovým nebo produkčním datům: tento skript
# vytvoří (nebo znovu vytvoří) samostatnou databázi `rboard_test` ve vývojovém
# clusteru a aplikuje na ni všechny migrace. Testy si v ní pak zakládají vlastní
# klienty a na konci je uklidí.
#
# Používá se z tests/setup.ts, ale lze ho spustit i ručně:
#   bash scripts/test-db.sh
set -euo pipefail

PGBIN="${PGBIN:-/usr/lib/postgresql/15/bin}"
PGSOCK="${RBOARD_PGSOCK:-/tmp/rboard-pg}"
PGPORT_LOCAL="${RBOARD_PGPORT:-5433}"
TEST_DB="${RBOARD_TEST_DB:-rboard_test}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! "$PGBIN/pg_isready" -h "$PGSOCK" -p "$PGPORT_LOCAL" -q; then
  echo "• testovací PostgreSQL neběží, startuji přes scripts/db.sh"
  bash "$ROOT/scripts/db.sh" >/dev/null
fi

PSQL=("$PGBIN/psql" -h "$PGSOCK" -p "$PGPORT_LOCAL" -U postgres -v ON_ERROR_STOP=1 -q)

# Role musí existovat dřív než databáze (owner).
"${PSQL[@]}" -d postgres <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rboard_auth') THEN
    CREATE ROLE rboard_auth LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rboard_app') THEN
    CREATE ROLE rboard_app LOGIN;
  END IF;
END $$;
SQL

# Čistý start: testovací databázi zahodíme a vytvoříme znovu.
"${PSQL[@]}" -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$TEST_DB' AND pid <> pg_backend_pid()" >/dev/null
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS $TEST_DB" >/dev/null
"${PSQL[@]}" -d postgres -c "CREATE DATABASE $TEST_DB OWNER rboard_auth" >/dev/null

# Migrace běží jako vlastník schématu – stejně jako v produkci.
RBOARD_DB_HOST="$PGSOCK" \
RBOARD_DB_PORT="$PGPORT_LOCAL" \
RBOARD_DB="$TEST_DB" \
RBOARD_DB_AUTH_USER=rboard_auth \
RBOARD_DB_APP_USER=rboard_app \
RBOARD_DB_PASSWORD="${RBOARD_DB_PASSWORD:-}" \
RBOARD_DB_APP_PASSWORD="${RBOARD_DB_APP_PASSWORD:-}" \
  bash "$ROOT/scripts/migrate.sh" >/dev/null

echo "• testovací databáze připravena: $PGSOCK:$PGPORT_LOCAL/$TEST_DB"
