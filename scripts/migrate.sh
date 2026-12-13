#!/usr/bin/env bash
# Aplikuje migrace v db/migrations. Tenký wrapper nad server/migrate.ts,
# který drží advisory lock na jednom spojení a každou migraci spouští v transakci.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
exec bun run server/migrate.ts
