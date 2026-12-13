#!/usr/bin/env bash
# ============================================================================
# Inicializace rolí při prvním startu PostgreSQL kontejneru.
# Běží jako superuser (POSTGRES_USER) jen jednou, dokud je datový adresář prázdný.
#
# DŮLEŽITÉ – model rolí:
#   POSTGRES_USER (rboard_master) = superuser, používá se POUZE tady při init.
#   rboard_auth = vlastník schématu, NENÍ superuser (jinak by obcházel RLS).
#   rboard_app  = aplikační role s vynuceným RLS.
#
# Kdyby rboard_auth byl superuser (což dělá výchozí POSTGRES_USER), tenant
# izolace by na úrovni databáze neplatila. Proto je oddělený master účet.
# ============================================================================
set -euo pipefail

AUTH_PASSWORD="${RBOARD_DB_PASSWORD:?RBOARD_DB_PASSWORD musí být nastavené}"
APP_PASSWORD="${RBOARD_DB_APP_PASSWORD:?RBOARD_DB_APP_PASSWORD musí být nastavené}"

# Jednoduché uvozování apostrofů pro ALTER ROLE … PASSWORD.
sq() { printf "%s" "$1" | sed "s/'/''/g"; }

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rboard_auth') THEN
    CREATE ROLE rboard_auth LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rboard_app') THEN
    CREATE ROLE rboard_app LOGIN;
  END IF;
END \$\$;

-- Vlastník schématu: práva na vytváření objektů, ale žádný superuser.
ALTER ROLE rboard_auth PASSWORD '$(sq "$AUTH_PASSWORD")' NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER ROLE rboard_app  PASSWORD '$(sq "$APP_PASSWORD")'  NOSUPERUSER NOCREATEDB NOCREATEROLE;

GRANT CONNECT ON DATABASE "$POSTGRES_DB" TO rboard_auth, rboard_app;
GRANT CREATE, USAGE ON SCHEMA public TO rboard_auth;

-- pgcrypto (gen_random_uuid) smí instalovat jen superuser. Migrace 001 ho
-- volá s IF NOT EXISTS, takže ho tu předvytvoříme a migrace jen projde.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
SQL

echo "✓ role rboard_auth (vlastník schématu) a rboard_app (RLS) připraveny"
