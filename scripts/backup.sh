#!/usr/bin/env bash
# ============================================================================
# rBoard – záloha databáze
# Vytvoří komprimovaný pg_dump (custom formát), ověří ho a uklidí staré zálohy.
#
# Použití na hostiteli:
#   docker compose run --rm backup
# nebo přímo (deb balíček postgresql-client):
#   PGHOST=... PGUSER=... ./scripts/backup.sh
#
# Doporučené naplánování: cron 02:30 každý den (viz deploy/crontab.example).
# ============================================================================
set -euo pipefail

: "${BACKUP_DIR:=/backups}"
: "${BACKUP_RETENTION_DAYS:=14}"
: "${PGDATABASE:=rboard}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$BACKUP_DIR/rboard-$STAMP.dump"
TMP="$BACKUP_DIR/.rboard-$STAMP.partial"

mkdir -p "$BACKUP_DIR"

echo "• zálohuji databázi $PGDATABASE → $FILE"
# -Fc = custom formát (komprese, selektivní obnova, pg_restore)
# Pozor: NEpoužíváme --no-privileges. Zahodilo by GRANTy pro rboard_app a po
# obnově by aplikace neměla přístup k tabulkám. --no-owner jen sjednotí vlastníka.
pg_dump --format=custom --no-owner --compress=6 --file="$TMP" "$PGDATABASE"

# Ověření, že archiv je čitelný – neplatná záloha se nesmí počítat jako úspěch.
if ! pg_restore --list "$TMP" > /dev/null 2>&1; then
  echo "✗ záloha je poškozená, odstraňuji $TMP" >&2
  rm -f "$TMP"
  exit 1
fi

mv "$TMP" "$FILE"
# Relativní název v .sha256 – jinak ověření selže, když se záloha přenese
# jinam (hostitel, archiv). Uvnitř BACKUP_DIR i po kopii tedy projde.
( cd "$BACKUP_DIR" && sha256sum "$(basename "$FILE")" > "$(basename "$FILE").sha256" )

SIZE="$(du -h "$FILE" | cut -f1)"
echo "✓ záloha hotova: $FILE ($SIZE)"

# Úklid starých záloh
find "$BACKUP_DIR" -maxdepth 1 -name 'rboard-*.dump' -type f -mtime "+$BACKUP_RETENTION_DAYS" -print -delete | while read -r old; do
  echo "• smazána stará záloha $old"
done
find "$BACKUP_DIR" -maxdepth 1 -name 'rboard-*.dump.sha256' -type f -mtime "+$BACKUP_RETENTION_DAYS" -delete

echo "• zálohy v $BACKUP_DIR:"
ls -1t "$BACKUP_DIR"/rboard-*.dump 2>/dev/null | head -5 || true
