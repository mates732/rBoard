#!/usr/bin/env python3
"""
Ověření, jak se chová kanál, který je v datech „nakonfigurovaný", ale v kódu
nemá živý adaptér.

Účel: zjistit, jestli administrace označí SMS/WhatsApp za provozuschopnou
dřív, než existuje adaptér, a co klient dostane při odeslání. Skript nic
neodesílá – volá jen vlastní API, které skončí chybou před voláním brány.

Data jsou označená `qa-gate-` a na konci se uklidí.
Použití: python3 artifacts/qa/channel-gate-probe.py [https://localhost]
"""
import json
import os
import ssl
import subprocess
import sys
import urllib.error
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://localhost"
ENV = {}
for line in open(".env", encoding="utf-8"):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        key, value = line.split("=", 1)
        ENV[key] = value

CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}" + (f"  — {detail}" if detail else ""))


def call(path, method="GET", body=None, cookie=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if cookie:
        req.add_header("Cookie", cookie)
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=20) as response:
            raw = response.read().decode()
            return response.status, (json.loads(raw) if raw else {}), response.headers
    except urllib.error.HTTPError as error:
        raw = error.read().decode()
        try:
            parsed = json.loads(raw) if raw else {}
        except ValueError:
            parsed = {"raw": raw}
        return error.code, parsed, error.headers


def sql(query):
    return subprocess.run(
        ["sudo", "-n", "docker", "compose", "exec", "-T", "db",
         "psql", "-U", "rboard_master", "-d", "rboard", "-qAtc", query],
        capture_output=True, text=True, check=False,
    )


status, body, headers = call(
    "/api/auth/login", "POST",
    {"email": ENV["RBOARD_ADMIN_EMAIL"], "password": ENV["RBOARD_ADMIN_PASSWORD"]},
)
admin = (headers.get("Set-Cookie") or "").split(";")[0]
check("admin login", status == 200, str(status))

suffix = os.urandom(3).hex()
email = f"qa-gate-{suffix}@example.test"
password = os.urandom(9).hex() + "Aa1!"
status, body, _ = call(
    "/api/admin/clients", "POST",
    {
        "company_name": f"QA gate {suffix}", "contact_name": "QA", "email": email,
        "phone": "+420700000321", "ico": "12345678", "street": "QA 1", "city": "Praha",
        "zip": "11000", "password": password, "monthly_budget_czk": 0,
        "post_budget_enabled": False,
    },
    cookie=admin,
)
client_id = (body.get("client") or {}).get("id")
check("klient založen", status == 201 and bool(client_id), f"{status} {client_id}")

# Produkční řádek služby: přesně to, co by operátor nastavil po podpisu smlouvy.
sql(
    f"""INSERT INTO client_services (client_id, kind, name, status, monthly_price_czk, activated_at, data_origin)
        VALUES ('{client_id}', 'sms', 'qa-gate brána', 'active', 0, now(), 'production')"""
)
status, body, _ = call(
    f"/api/admin/clients/{client_id}/features/sms", "PATCH", {"enabled": True}, cookie=admin
)
feature = body.get("feature") or {}
check("admin zapne SMS", status == 200, str(status))
print(f"      stav: enabled={feature.get('enabled')} configured={feature.get('configured')} "
      f"operational={feature.get('operational')} detail={feature.get('detail')!r}")
check(
    "SMS bez adaptéru se nehlásí jako provozuschopná",
    feature.get("operational") is False,
    f"operational={feature.get('operational')}",
)

status, _, client_headers = call("/api/auth/login", "POST", {"email": email, "password": password})
client = (client_headers.get("Set-Cookie") or "").split(";")[0]
check("klientský login", status == 200, str(status))

status, body, _ = call(
    "/api/portal/sms", "POST",
    {"to": "+420700000999", "body": "QA gate probe", "idempotency_key": f"qa-gate-{suffix}"},
    cookie=client,
)
check("odeslání skončí chybou, ne falešným úspěchem", status in (503, 403), f"{status} {json.dumps(body)[:120]}")

# Úklid
sql(f"DELETE FROM client_services WHERE client_id = '{client_id}' AND name = 'qa-gate brána'")
status, _, _ = call(f"/api/admin/clients/{client_id}", "DELETE", cookie=admin)
check("úklid", status == 200, str(status))

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} prošlo, {len(failed)} selhalo")
sys.exit(1 if failed else 0)
