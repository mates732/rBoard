#!/usr/bin/env bash
# ============================================================================
# rBoard – vygenerování produkčního .env s náhodnými hesly
#
#   ./scripts/gen-env.sh board.firma.cz majitel@firma.cz
#
# Vytvoří .env z .env.example, doplní doménu, veřejnou URL a e-mail a nahradí
# všechny zástupné hodnoty kryptograficky náhodnými hesly. Soubor rovnou
# nastaví na práva 600. Existující .env NIKDY nepřepíše.
#
# Hesla se vypíší jen jednou, do souboru – na obrazovku ne.
# ============================================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

DOMAIN="${1:-}"
EMAIL="${2:-}"

if [ -z "$DOMAIN" ]; then
  echo "Použití: $0 <doména> [e-mail pro ACME]" >&2
  echo "Příklad: $0 board.firma.cz majitel@firma.cz" >&2
  exit 2
fi

if [ -f .env ]; then
  echo "✗ .env už existuje – nic nepřepisuji." >&2
  echo "  Pokud chcete začít znovu, nejdřív ho zazálohujte a odstraňte." >&2
  exit 1
fi

if [ ! -f .env.example ]; then
  echo "✗ .env.example chybí." >&2
  exit 1
fi

gen() { # gen [počet znaků]
  # Bez '=' a uvozovek, aby se hodnota dala bezpečně vložit do .env.
  # `cut` čte celý proud, takže nevzniká SIGPIPE (ten by se set -o pipefail
  # shodil celý skript).
  openssl rand -base64 60 | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-"${1:-32}"
}

MASTER_PW="$(gen 40)"
AUTH_PW="$(gen 40)"
APP_PW="$(gen 40)"
REDIS_PW="$(gen 40)"
ADMIN_PW="$(gen 24)"
WEBHOOK_PW="$(gen 48)"

# Hodnoty vkládáme jako literály; sed se speciálními znaky by mohl selhat,
# proto nahrazujeme přes Python (je na každém Debianu) nebo awk.
python3 - "$DOMAIN" "$EMAIL" "$MASTER_PW" "$AUTH_PW" "$APP_PW" "$REDIS_PW" "$ADMIN_PW" "$WEBHOOK_PW" <<'PY'
import sys, pathlib

domain, email, master, auth, app, redis, admin, webhook = sys.argv[1:9]
text = pathlib.Path(".env.example").read_text(encoding="utf-8")

replacements = {
    "RBOARD_DOMAIN=board.example.cz": f"RBOARD_DOMAIN={domain}",
    "RBOARD_PUBLIC_URL=https://board.example.cz": f"RBOARD_PUBLIC_URL=https://{domain}",
    "RBOARD_ACME_EMAIL=admin@example.cz": f"RBOARD_ACME_EMAIL={email}",
    "POSTGRES_MASTER_PASSWORD=zmente-me-dlouhe-nahodne-heslo-master": f"POSTGRES_MASTER_PASSWORD={master}",
    "RBOARD_DB_PASSWORD=zmente-me-dlouhe-nahodne-heslo-auth": f"RBOARD_DB_PASSWORD={auth}",
    "RBOARD_DB_APP_PASSWORD=zmente-me-jine-dlouhe-nahodne-heslo-app": f"RBOARD_DB_APP_PASSWORD={app}",
    "REDIS_PASSWORD=zmente-me-dalsi-nahodne-heslo": f"REDIS_PASSWORD={redis}",
    "RBOARD_ADMIN_PASSWORD=zmente-me-alespon-10-znaku": f"RBOARD_ADMIN_PASSWORD={admin}",
    "RBOARD_ADMIN_EMAIL=majitel@example.cz": "RBOARD_ADMIN_EMAIL=" + (email or f"admin@{domain}"),
    "VAPI_WEBHOOK_SECRET=": f"VAPI_WEBHOOK_SECRET={webhook}",
    "RBOARD_VERSION=dev": "RBOARD_VERSION=bootstrap",
}
for needle, value in replacements.items():
    if needle not in text:
        sys.exit(f"✗ v .env.example chybí řádek: {needle}")
    text = text.replace(needle, value, 1)

pathlib.Path(".env").write_text(text, encoding="utf-8")
PY

chmod 600 .env

echo "✓ .env vytvořen pro doménu $DOMAIN (práva 600)."
echo "  Hesla jsou jen v souboru, na obrazovku se nevypisují."
echo
echo "Zkontrolujte hlavně:"
echo "  RBOARD_ADMIN_EMAIL   – přihlašovací e-mail administrátora"
echo "  VAPI_API_KEY         – doplňte, až budete mít klíč (webhook secret už je)"
echo
echo "Dál: ./scripts/preflight.sh && ./scripts/deploy.sh"
