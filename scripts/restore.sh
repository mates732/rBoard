#!/usr/bin/env bash
# ============================================================================
# rBoard – obnova databáze ze zálohy
#
# Použití:
#   ./scripts/restore.sh /backups/rboard-20260101T023000Z.dump
#
# Skript je záměrně interaktivní: obnova přepíše databázi, proto vyžaduje
# potvrzení, pokud není nastaveno FORCE=true (pro automatizované prostředí).
# ============================================================================
set -euo pipefail

FILE="${1:-}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Použití: $0 /cesta/k/zaloze.dump" >&2
  exit 1
fi

: "${PGDATABASE:=rboard}"
: "${PGUSER:=rboard_auth}"
: "${PGHOST:=db}"
# Musí to být vlastník schématu, jinak by obnovené tabulky patřily špatné roli
# a po restartu by aplikace neměla přístup. Superuser to není záměrně.
if [ "$PGUSER" = "postgres" ] || [ "$PGUSER" = "${POSTGRES_MASTER_USER:-rboard_master}" ]; then
  echo "✗ Obnovu spouštějte jako $PGUSER=rboard_auth, ne jako superuser." >&2
  echo "  Superuser by převzal vlastnictví tabulek a rozbil přístup aplikace." >&2
  exit 1
fi

# Ověření kontrolního součtu, pokud existuje.
if [ -f "$FILE.sha256" ]; then
  echo "• ověřuji kontrolní součet"
  (cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256")
fi

echo "• ověřuji čitelnost archivu"
pg_restore --list "$FILE" > /dev/null

if [ "${FORCE:-false}" != "true" ]; then
  echo
  echo "POZOR: obnova přepíše všechna data v databázi '$PGDATABASE' na '$PGHOST'."
  read -r -p "Napište 'obnovit' pro pokračování: " answer
  if [ "$answer" != "obnovit" ]; then
    echo "Zrušeno."
    exit 1
  fi
fi

echo "• zastavuji zápisy (API i worker by měly být zastavené)"
echo "• obnovuji $FILE"

# --clean zahodí existující objekty, --if-exists potlačí chyby při prvním běhu.
# NEpoužíváme --no-privileges: záloha nese GRANTy pro rboard_app a bez nich by
# aplikace po obnově neměla přístup k datům. --no-owner jen sjednotí vlastníka.
pg_restore \
  --clean --if-exists \
  --no-owner \
  --single-transaction \
  --exit-on-error \
  --dbname="$PGDATABASE" \
  "$FILE"

echo "• obnova dokončena, obnovuji oprávnění aplikační role"
# Pojistka i pro starší zálohy vytvořené s --no-privileges.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/post-restore.sql" ]; then
  psql --dbname="$PGDATABASE" -v ON_ERROR_STOP=1 -q -f "$SCRIPT_DIR/post-restore.sql" || {
    echo "✗ nepodařilo se obnovit oprávnění – zkontrolujte, že obnova běží jako $PGUSER" >&2
    exit 1
  }
fi

echo "• spouštím ANALYZE"
# Jen tabulky ve schématu public. Holé ANALYZE by se pokoušelo i o systémové
# katalogy, což pod rboard_auth (ne superuser) skončí varováním "only superuser".
psql --dbname="$PGDATABASE" -qAt -c \
  "SELECT 'ANALYZE ' || quote_ident(tablename) || ';' FROM pg_tables WHERE schemaname = 'public'" \
  | psql --dbname="$PGDATABASE" -q -v ON_ERROR_STOP=1 > /dev/null

echo "✓ databáze '$PGDATABASE' obnovena ze zálohy $FILE"
echo "  Po obnově ověřte přihlášení a spusťte healthcheck: curl -f https://vaše-doména/healthz"
