#!/usr/bin/env python3
"""
Kontrola nasazeného stacku přes skutečný reverse proxy.

Čte přihlašovací údaje z lokálního .env, ale nikdy je nevypisuje.
TLS certifikát je v lokálním testu self-signed, proto se ověření vypíná.

Použití: python3 artifacts/qa/deploy-check.py [https://localhost]
"""
import json
import os
import ssl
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


def call(path, method="GET", body=None, cookie=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if cookie:
        req.add_header("Cookie", cookie)
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=20) as response:
            raw = response.read().decode()
            return response.status, raw, response.headers
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode(), error.headers


def login(email, password):
    status, raw, headers = call("/api/auth/login", "POST", {"email": email, "password": password})
    cookie = (headers.get("Set-Cookie") or "").split(";")[0]
    return status, cookie, (json.loads(raw) if raw else {}), headers


# --- admin ---
status, admin_cookie, admin_body, admin_headers = login(
    ENV["RBOARD_ADMIN_EMAIL"], ENV["RBOARD_ADMIN_PASSWORD"]
)
check("admin login přes proxy", status == 200, str(status))
check("admin má roli admin", admin_body.get("user", {}).get("role") == "admin")
set_cookie = admin_headers.get("Set-Cookie") or ""
check("cookie HttpOnly", "HttpOnly" in set_cookie)
check("cookie Secure", "Secure" in set_cookie)
check("cookie SameSite=Lax", "SameSite=Lax" in set_cookie)

status, raw, _ = call("/api/admin/overview", cookie=admin_cookie)
check("admin overview", status == 200, str(status))

# --- klient vytvořený přes API (produkční tok, žádný seed) ---
suffix = str(int.from_bytes(os.urandom(3), "big"))
client_email = f"deploy-check-{suffix}@example.test"
client_password = os.urandom(9).hex() + "Aa1!"
status, raw, _ = call(
    "/api/admin/clients",
    "POST",
    {
        "company_name": f"Deploy check {suffix}",
        "contact_name": "Kontrolní kontakt",
        "email": client_email,
        "phone": "+420700000123",
        "ico": "12345678",
        "street": "Testovací 1",
        "city": "Praha",
        "zip": "11000",
        "password": client_password,
        "monthly_budget_czk": 0,
        "post_budget_enabled": False,
    },
    cookie=admin_cookie,
)
client_body = json.loads(raw) if raw else {}
client_id = (client_body.get("client") or {}).get("id")
check("založení klienta přes API", status == 201 and bool(client_id), f"{status} {client_id}")

status, client_cookie, client_body2, _ = login(client_email, client_password)
check("klientský login přes proxy", status == 200, str(status))
status, raw, _ = call("/api/portal/overview", cookie=client_cookie)
check("portál overview", status == 200, str(status))
overview = json.loads(raw) if raw else {}
flat = json.dumps(overview)
check("portál nevrací náklady", "costCzk" not in flat and "revenueCzk" not in flat)

# --- autorizace přes proxy ---
status, _, _ = call("/api/admin/overview", cookie=client_cookie)
check("klient na admin API → 403", status == 403, str(status))
status, _, _ = call("/api/admin/overview")
check("anonym na admin API → 401", status == 401, str(status))

# --- origin guard přes proxy ---
status, _, _ = call(
    "/api/auth/login",
    "POST",
    {"email": client_email, "password": client_password},
    headers={"Origin": "https://evil.example.cz"},
)
check("cizí Origin → 403", status == 403, str(status))

# --- SMS v produkci bez adaptéru musí selhat nahlas, ne předstírat odeslání ---
status, raw, _ = call(
    "/api/portal/sms",
    "POST",
    {"to": "+420700000999", "body": "Test nasazení", "idempotency_key": f"deploy-{suffix}-sms"},
    cookie=client_cookie,
)
check("SMS bez živého adaptéru nevydává úspěch za odeslání", status in (403, 409, 503), f"{status} {raw[:100]}")

# --- úklid ---
status, _, _ = call(f"/api/admin/clients/{client_id}", "DELETE", cookie=admin_cookie)
check("smazání testovacího klienta", status == 200, str(status))

failed = [name for name, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} prošlo, {len(failed)} selhalo")
sys.exit(1 if failed else 0)
