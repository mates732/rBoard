#!/usr/bin/env bash
# Lokální vývojová PostgreSQL instance pro rBoard.
# Data leží mimo projekt (~/.local/share/rboard-pg), takže se neukládají do zdrojů.
set -euo pipefail

PGBIN="${PGBIN:-/usr/lib/postgresql/15/bin}"
PGDATA="${RBOARD_PGDATA:-$HOME/.cache/rboard-pg}"
PGPORT_LOCAL="${RBOARD_PGPORT:-5433}"
PGSOCK="${RBOARD_PGSOCK:-/tmp/rboard-pg}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

mkdir -p "$PGSOCK"
chmod 700 "$PGSOCK"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "• inicializuji PostgreSQL cluster v $PGDATA"
  mkdir -p "$PGDATA"
  "$PGBIN/initdb" -D "$PGDATA" -A trust -U postgres --encoding=UTF8 --locale=C >/dev/null
  {
    echo "port = $PGPORT_LOCAL"
    echo "unix_socket_directories = '$PGSOCK'"
    echo "listen_addresses = ''"
    echo "fsync = off"
    echo "synchronous_commit = off"
    echo "full_page_writes = off"
  } >> "$PGDATA/postgresql.conf"
fi

if ! "$PGBIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
  echo "• startuji PostgreSQL na portu $PGPORT_LOCAL"
  "$PGBIN/pg_ctl" -D "$PGDATA" -l "$PGDATA/server.log" start >/dev/null
  for _ in $(seq 1 30); do
    "$PGBIN/pg_isready" -h "$PGSOCK" -p "$PGPORT_LOCAL" -q && break
    sleep 0.2
  done
fi

PSQL=("$PGBIN/psql" -h "$PGSOCK" -p "$PGPORT_LOCAL" -U postgres -v ON_ERROR_STOP=1 -q)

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

if ! "${PSQL[@]}" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='rboard'" | grep -q 1; then
  echo "• vytvářím databázi rboard"
  "${PSQL[@]}" -d postgres -c "CREATE DATABASE rboard OWNER rboard_auth"
fi

# Schéma se aplikuje přes migrační runner (idempotentní).
RBOARD_DB_HOST="$PGSOCK" RBOARD_DB_PORT="$PGPORT_LOCAL" RBOARD_DB=rboard \
  RBOARD_DB_AUTH_USER=rboard_auth bash "$ROOT/scripts/migrate.sh"

echo "• databáze připravena: $PGSOCK:$PGPORT_LOCAL/rboard"
