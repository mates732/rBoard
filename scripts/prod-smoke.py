#!/usr/bin/env python3
"""
rBoard – produkční smoke test (fáze 5).

Spouští se na serveru PO nasazení proti veřejné doméně:

    ./scripts/prod-smoke.py https://board.firma.cz
    ./scripts/prod-smoke.py https://localhost --insecure   # lokální stack

Co ověřuje: DNS, TLS certifikát a jeho platnost, HTTP→HTTPS přesměrování,
bezpečnostní hlavičky, /healthz a /readyz, admin i klientský login, cookie,
admin přehled, portál, izolaci tenantů, rozpočtový engine, trvalost dat po
restartu API, health workeru a skutečné spuštění zálohy se checksumem.

Neposílá žádné SMS, WhatsApp zprávy ani hovory. Vytvořená testovací data
uklidí (klient bez historie se smaže; u rozpočtového testu se nejdřív smaže
jeho vlastní usage historie, jinak by smazání správně odmítlo).

Report se ukládá do artifacts/deploy/smoke-<čas>.md a .json.
Hodnoty tajemství se nikdy nevypisují.
"""
from __future__ import annotations

import json
import os
import re
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV: dict[str, str] = {}
if (ROOT / ".env").exists():
    for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            ENV[key] = value.strip().strip('"')

ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
FLAGS = {a for a in sys.argv[1:] if a.startswith("--")}
DOMAIN = ENV.get("RBOARD_DOMAIN", "localhost")
BASE = ARGS[0] if ARGS else ENV.get("RBOARD_PUBLIC_URL") or f"https://{DOMAIN}"
BASE = BASE.rstrip("/")
INSECURE = "--insecure" in FLAGS or DOMAIN == "localhost"
SKIP_RESTART = "--skip-restart" in FLAGS
SKIP_BACKUP = "--skip-backup" in FLAGS

CTX = ssl.create_default_context()
if INSECURE:
    CTX.check_hostname = False
    CTX.verify_mode = ssl.CERT_NONE

results: list[dict] = []


def record(area: str, name: str, ok: bool | None, detail: str = "") -> None:
    status = "SKIP" if ok is None else ("PASS" if ok else "FAIL")
    results.append({"area": area, "name": name, "status": status, "detail": detail})
    print(f"{status:4}  {name}" + (f"  — {detail}" if detail else ""), flush=True)


def http(path: str, method: str = "GET", body=None, cookie: str | None = None,
         headers: dict | None = None, timeout: int = 20):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if cookie:
        req.add_header("Cookie", cookie)
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=timeout) as response:
            raw = response.read().decode()
            try:
                parsed = json.loads(raw) if raw else {}
            except ValueError:
                parsed = {"raw": raw[:200]}
            return response.status, parsed, response.headers
    except urllib.error.HTTPError as error:
        raw = error.read().decode()
        try:
            parsed = json.loads(raw) if raw else {}
        except ValueError:
            parsed = {"raw": raw[:200]}
        return error.code, parsed, error.headers
    except (urllib.error.URLError, socket.timeout, ssl.SSLError) as error:
        return 0, {"error": str(error)}, {}


def login(email: str, password: str):
    status, body, headers = http("/api/auth/login", "POST", {"email": email, "password": password})
    return status, (headers.get("Set-Cookie") or "").split(";")[0], body, headers


def compose(*args: str, timeout: int = 180) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", "compose", *args], cwd=ROOT, capture_output=True,
                          text=True, timeout=timeout)


def sql(query: str) -> str:
    master = ENV.get("POSTGRES_MASTER_USER", "rboard_master")
    db = ENV.get("RBOARD_DB", "rboard")
    out = compose("exec", "-T", "db", "psql", "-U", master, "-d", db, "-qAtc", query)
    return out.stdout.strip()


# ===========================================================================
print(f"rBoard produkční smoke test – {datetime.now(timezone.utc):%Y-%m-%d %H:%M UTC}")
print(f"cíl: {BASE}{'  (TLS ověření vypnuto)' if INSECURE else ''}\n")

# --- 1. DNS -----------------------------------------------------------------
if DOMAIN == "localhost":
    record("DNS", "doména je localhost – DNS se netestuje", None)
else:
    try:
        resolved = sorted({info[4][0] for info in socket.getaddrinfo(DOMAIN, 443, socket.AF_INET)})
        record("DNS", f"{DOMAIN} se rozlišuje", bool(resolved), ", ".join(resolved))
    except socket.gaierror as error:
        record("DNS", f"{DOMAIN} se rozlišuje", False, str(error))

# --- 2. TLS certifikát ------------------------------------------------------
if DOMAIN != "localhost":
    try:
        with socket.create_connection((DOMAIN, 443), timeout=10) as sock:
            with (CTX if not INSECURE else ssl._create_unverified_context()).wrap_socket(
                    sock, server_hostname=DOMAIN) as tls:
                cert = tls.getpeercert()
        issuer = " ".join(v for part in cert.get("issuer", ()) for k, v in part if k == "organizationName") \
            or " ".join(v for part in cert.get("issuer", ()) for k, v in part if k == "commonName")
        not_after = datetime.strptime(cert["notAfter"], "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        days = (not_after - datetime.now(timezone.utc)).days
        record("TLS", "certifikát je důvěryhodný", not INSECURE, f"vydavatel: {issuer or '?'}")
        record("TLS", "certifikát platí déle než 14 dní", days > 14, f"vyprší za {days} dní ({not_after:%Y-%m-%d})")
        record("TLS", "certifikát není self-signed",
               "let's encrypt" in (issuer or "").lower() or "zerossl" in (issuer or "").lower(),
               issuer or "?")
    except Exception as error:  # noqa: BLE001
        record("TLS", "TLS spojení", False, str(error))
else:
    record("TLS", "localhost – certifikát se netestuje", None)

# --- 3. HTTP → HTTPS --------------------------------------------------------
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


if DOMAIN != "localhost":
    try:
        plain = urllib.request.Request(f"http://{DOMAIN}/", method="GET")
        opener = urllib.request.build_opener(NoRedirect)
        with opener.open(plain, timeout=10) as response:
            code, location = response.status, response.headers.get("Location", "")
    except urllib.error.HTTPError as error:
        code, location = error.code, error.headers.get("Location", "")
    except Exception as error:  # noqa: BLE001
        code, location = 0, str(error)
    record("HTTPS", "HTTP přesměruje na HTTPS", code in (301, 302, 307, 308) and location.startswith("https://"),
           f"{code} → {location}")
else:
    record("HTTPS", "localhost – přesměrování se netestuje", None)


# --- 4. Hlavičky ------------------------------------------------------------
status, _, headers = http("/")
h = {k.lower(): v for k, v in headers.items()}
record("Hlavičky", "HSTS", "strict-transport-security" in h, h.get("strict-transport-security", ""))
record("Hlavičky", "CSP", "content-security-policy" in h)
record("Hlavičky", "X-Frame-Options DENY", h.get("x-frame-options", "").upper() == "DENY")
record("Hlavičky", "X-Content-Type-Options", h.get("x-content-type-options") == "nosniff")
record("Hlavičky", "Server hlavička není prozrazena", "server" not in h)
record("Hlavičky", "SPA se načte", status == 200, str(status))

# --- 5. Health --------------------------------------------------------------
status, health, _ = http("/healthz")
record("Health", "/healthz 200", status == 200, str(status))
record("Health", "databáze je up", health.get("database") == "up", str(health.get("database")))
record("Health", "verze je vyplněná", bool(health.get("version")), str(health.get("version")))
record("Health", "fronta je dostupná", "queue" in health)
status, ready, _ = http("/readyz")
record("Health", "/readyz 200", status == 200, f"{status} {json.dumps(ready)[:120]}")

# --- 6. Admin ---------------------------------------------------------------
admin_email = ENV.get("RBOARD_ADMIN_EMAIL", "")
admin_password = ENV.get("RBOARD_ADMIN_PASSWORD", "")
status, admin_cookie, admin_body, admin_headers = login(admin_email, admin_password)
if status == 200 and "requiresSetup" not in json.dumps(admin_body):
    record("Admin", "přihlášení", True, str(status))
    set_cookie = admin_headers.get("Set-Cookie") or ""
    record("Admin", "cookie HttpOnly", "HttpOnly" in set_cookie)
    record("Admin", "cookie Secure", "Secure" in set_cookie)
    record("Admin", "cookie SameSite=Lax", "SameSite=Lax" in set_cookie)
    status, overview, _ = http("/api/admin/overview", cookie=admin_cookie)
    record("Admin", "přehled", status == 200, str(status))
    status, _, _ = http("/api/admin/clients", cookie=admin_cookie)
    record("Admin", "seznam klientů", status == 200, str(status))
else:
    record("Admin", "přihlášení", False, f"{status} {json.dumps(admin_body)[:120]}")
    admin_cookie = ""

# --- 7. Demo účty -----------------------------------------------------------
status, demo, _ = http("/api/demo-accounts")
accounts = demo.get("accounts", demo) if isinstance(demo, dict) else demo
record("Produkce", "demo účty jsou vypnuté", status == 200 and not accounts, json.dumps(demo)[:80])

# --- 8. Klient a portál -----------------------------------------------------
suffix = os.urandom(3).hex()
client_email = f"smoke-{suffix}@example.test"
client_password = os.urandom(9).hex() + "Aa1!"
client_id = None
if admin_cookie:
    status, created, _ = http("/api/admin/clients", "POST", {
        "company_name": f"Smoke test {suffix}", "contact_name": "Smoke", "email": client_email,
        "phone": "+420700000555", "ico": "12345678", "street": "Testovací 1", "city": "Praha",
        "zip": "11000", "password": client_password, "monthly_budget_czk": 0,
        "post_budget_enabled": False,
    }, cookie=admin_cookie)
    client_id = (created.get("client") or {}).get("id")
    record("Klient", "založení přes API", status == 201 and bool(client_id), f"{status} {client_id}")

if client_id:
    status, client_cookie, _, _ = login(client_email, client_password)
    record("Klient", "přihlášení", status == 200, str(status))
    status, portal, _ = http("/api/portal/overview", cookie=client_cookie)
    record("Klient", "portál", status == 200, str(status))
    flat = json.dumps(portal)
    record("Klient", "portál nevrací náklady", "costCzk" not in flat and "revenueCzk" not in flat)

    status, _, _ = http("/api/admin/overview", cookie=client_cookie)
    record("Izolace", "klient na admin API → 403", status == 403, str(status))
    status, _, _ = http("/api/admin/overview")
    record("Izolace", "anonym na admin API → 401", status == 401, str(status))
    status, _, _ = http("/api/auth/login", "POST", {"email": client_email, "password": client_password},
                        headers={"Origin": "https://evil.example.cz"})
    record("Izolace", "cizí Origin → 403", status == 403, str(status))

    # --- 9. Rozpočet: 6 souběžných událostí po 10 Kč při rozpočtu 30 Kč ----
    budget_email = f"smoke-budget-{suffix}@example.test"
    status, created, _ = http("/api/admin/clients", "POST", {
        "company_name": f"Smoke budget {suffix}", "contact_name": "Smoke", "email": budget_email,
        "phone": "+420700000556", "ico": "12345678", "street": "Testovací 1", "city": "Praha",
        "zip": "11000", "password": client_password, "monthly_budget_czk": 30,
        "post_budget_enabled": False,
    }, cookie=admin_cookie)
    budget_id = (created.get("client") or {}).get("id")
    if budget_id:
        # API validuje ISO 8601 s "Z"; "+00:00" by odmítlo (z.iso.datetime()).
        occurred = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        statuses: list[int] = []
        lock = threading.Lock()

        def event(i: int) -> None:
            s, _, _ = http("/api/admin/usage/events", "POST", {
                "client_id": budget_id, "service": "vapi", "event_type": "call.minute",
                "quantity": 1, "unit": "min", "occurred_at": occurred,
                "external_id": f"smoke-{suffix}-{i}", "unit_price_czk": 10, "cost_czk": 4,
                "data_origin": "mock",
            }, cookie=admin_cookie)
            with lock:
                statuses.append(s)

        threads = [threading.Thread(target=event, args=(i,)) for i in range(6)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        allowed = statuses.count(201)
        blocked = statuses.count(402)
        record("Rozpočet", "souběh nikdy nepřekročí rozpočet", allowed == 3 and blocked == 3,
               f"201×{allowed}, 402×{blocked}")
        detail = sql(f"SELECT coalesce(sum(cost_czk),0) FROM usage_events WHERE client_id = '{budget_id}'")
        record("Rozpočet", "spotřeba ≤ 30 Kč", (float(detail or 0) <= 30.0), f"{detail} Kč")

        # Úklid vlastních dat: usage nejdřív, jinak by smazání klienta správně selhalo.
        sql(f"DELETE FROM usage_events WHERE client_id = '{budget_id}'; "
            f"DELETE FROM audit_log WHERE client_id = '{budget_id}';")
        status, _, _ = http(f"/api/admin/clients/{budget_id}", "DELETE", cookie=admin_cookie)
        record("Úklid", "smazání rozpočtového klienta", status in (200, 204), str(status))
    else:
        record("Rozpočet", "klient s rozpočtem založen", False, str(status))

# --- 10. Trvalost dat po restartu API --------------------------------------
if SKIP_RESTART or not client_id:
    record("Trvalost", "restart API přeskočen", None)
else:
    before = sql("SELECT count(*) FROM clients")
    compose("restart", "api")
    healthy = False
    for _ in range(60):
        state = subprocess.run(
            ["docker", "inspect", "rboard-api-1", "--format",
             "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.State}}{{end}}"],
            capture_output=True, text=True).stdout.strip()
        if state == "healthy":
            healthy = True
            break
        time.sleep(2)
    after = sql("SELECT count(*) FROM clients")
    status, _, _, _ = login(client_email, client_password)
    record("Trvalost", "API je po restartu healthy", healthy)
    record("Trvalost", "data zůstala", before == after, f"{before} → {after}")
    record("Trvalost", "login funguje po restartu", status == 200, str(status))

# --- 11. Worker -------------------------------------------------------------
services = compose("ps", "--status", "running", "--services").stdout.split()
record("Worker", "kontejner běží", "worker" in services)
state = subprocess.run(["docker", "inspect", "rboard-worker-1", "--format",
                        "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.State}}{{end}}"],
                       capture_output=True, text=True).stdout.strip()
record("Worker", "healthcheck healthy", state == "healthy", state)
beat = compose("exec", "-T", "worker", "sh", "-c",
               "echo $(( $(date +%s) - $(stat -c %Y /tmp/rboard-worker-heartbeat 2>/dev/null || echo 0) ))").stdout.strip()
try:
    age = int(beat)
except ValueError:
    age = 10 ** 6
record("Worker", "heartbeat je čerstvý (< 60 s)", age < 60, f"{age} s")

# --- 12. Záloha -------------------------------------------------------------
if SKIP_BACKUP:
    record("Záloha", "spuštění zálohy přeskočeno", None)
else:
    out = compose("run", "--rm", "--no-deps", "backup", timeout=300)
    record("Záloha", "backup skript doběhl", out.returncode == 0, out.stdout.strip().splitlines()[-1] if out.stdout.strip() else "")
    dumps = sorted((ROOT / "backups").glob("rboard-*.dump"), key=lambda p: p.stat().st_mtime, reverse=True)
    if dumps:
        newest = dumps[0]
        check = subprocess.run(["sha256sum", "-c", f"{newest.name}.sha256"],
                               cwd=ROOT / "backups", capture_output=True, text=True)
        record("Záloha", "checksum sedí", check.returncode == 0,
               f"{newest.name} ({newest.stat().st_size // 1024} kB)")
        record("Záloha", "záloha není prázdná", newest.stat().st_size > 10_000)
    else:
        record("Záloha", "soubor zálohy vznikl", False)

# --- úklid ------------------------------------------------------------------
if client_id:
    status, _, _ = http(f"/api/admin/clients/{client_id}", "DELETE", cookie=admin_cookie)
    record("Úklid", "smazání testovacího klienta", status in (200, 204), str(status))

# ===========================================================================
# Report
stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
out_dir = ROOT / "artifacts" / "deploy"
out_dir.mkdir(parents=True, exist_ok=True)
failed = [r for r in results if r["status"] == "FAIL"]
skipped = [r for r in results if r["status"] == "SKIP"]

(out_dir / f"smoke-{stamp}.json").write_text(
    json.dumps({"base": BASE, "run_at": datetime.now(timezone.utc).isoformat(),
                "results": results}, ensure_ascii=False, indent=2), encoding="utf-8")

lines = [
    f"# Produkční smoke test rBoardu – {stamp}",
    "",
    f"- Cíl: `{BASE}`",
    f"- Spuštěno: {datetime.now(timezone.utc):%Y-%m-%d %H:%M UTC}",
    f"- Výsledek: **{len(results) - len(failed) - len(skipped)} prošlo, "
    f"{len(failed)} selhalo, {len(skipped)} přeskočeno**",
    "",
    "| Oblast | Kontrola | Výsledek | Detail |",
    "| --- | --- | --- | --- |",
]
for r in results:
    detail = r["detail"].replace("|", "\\|")[:120]
    lines.append(f"| {r['area']} | {r['name']} | {r['status']} | {detail} |")
(out_dir / f"smoke-{stamp}.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

print()
print(f"{len(results) - len(failed) - len(skipped)}/{len(results)} prošlo, "
      f"{len(failed)} selhalo, {len(skipped)} přeskočeno")
print(f"Report: {out_dir}/smoke-{stamp}.md")
sys.exit(1 if failed else 0)
