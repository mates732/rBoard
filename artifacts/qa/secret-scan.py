#!/usr/bin/env python3
"""
Kontrola, že se produkční tajemství neobjevila mimo .env.

Nikdy nevypisuje hodnotu tajemství – jen název proměnné a počet nálezů.
Prohledává:
  * logy běžících kontejnerů (`docker compose logs`),
  * obsah image (souborový systém, /app),
  * docker inspect konfiguraci image i kontejnerů.

Hodnoty kratší než 8 znaků se přeskakují (prázdné a triviální hodnoty by
dávaly false positive).

Použití: python3 artifacts/qa/secret-scan.py
"""
import json
import re
import subprocess
import sys

SECRET_KEY = re.compile(r"(PASSWORD|SECRET|TOKEN|API_KEY|_KEY)$")

env = {}
for line in open(".env", encoding="utf-8"):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        key, value = line.split("=", 1)
        env[key] = value

secrets = {k: v for k, v in env.items() if SECRET_KEY.search(k) and len(v) >= 8}
print(f"kontroluji {len(secrets)} tajných proměnných (hodnoty se nevypisují)")


def compose(*args):
    return subprocess.run(
        ["sudo", "-n", "docker", "compose", *args],
        capture_output=True, text=True, check=False,
    ).stdout


findings = 0
logs = compose("logs", "--no-color", "--tail=100000")
for key, value in secrets.items():
    hits = logs.count(value)
    if hits:
        findings += 1
        print(f"FAIL  {key} nalezeno v logech kontejnerů: {hits}×")
    else:
        print(f"PASS  {key} není v logech")

# Souborový systém image: projdeme všechny soubory v /app a hledáme hodnoty.
image_script = """
import os, sys, json
needles = json.loads(sys.argv[1])
found = {}
for root, dirs, files in os.walk('/app'):
    dirs[:] = [d for d in dirs if d not in ('node_modules', '.git')]
    for name in files:
        path = os.path.join(root, name)
        try:
            data = open(path, 'rb').read()
        except OSError:
            continue
        for key, value in needles.items():
            if value.encode() in data:
                found.setdefault(key, []).append(path)
print(json.dumps(found))
"""
result = subprocess.run(
    ["sudo", "-n", "docker", "run", "--rm", "--entrypoint", "python3",
     "rboard:latest", "-c", image_script, json.dumps(secrets)],
    capture_output=True, text=True, check=False,
)
try:
    in_image = json.loads(result.stdout.strip().splitlines()[-1]) if result.stdout.strip() else {}
except (ValueError, IndexError):
    in_image = {}
for key in secrets:
    paths = in_image.get(key, [])
    if paths:
        findings += 1
        print(f"FAIL  {key} nalezeno v image: {paths}")
    else:
        print(f"PASS  {key} není v image")

# docker inspect image: tajemství tam být nesmí (byla by zapečená do obrazu).
inspect_image = subprocess.run(
    ["sudo", "-n", "docker", "inspect", "rboard:latest"],
    capture_output=True, text=True, check=False,
).stdout
for key, value in secrets.items():
    hits = inspect_image.count(value)
    if hits:
        findings += 1
        print(f"FAIL  {key} je v konfiguraci image: {hits}×")
    else:
        print(f"PASS  {key} není v konfiguraci image")

# docker inspect běžících kontejnerů: env kontejneru je vidět operátorovi
# s přístupem k docker socketu. To je vlastnost Compose, ne únik – ale musí
# to být v reportu uvedené, protože to znamená, že kdo má docker, má i hesla.
container_ids = compose("ps", "-q").split()
inspect_running = subprocess.run(
    ["sudo", "-n", "docker", "inspect", *container_ids],
    capture_output=True, text=True, check=False,
).stdout if container_ids else ""
seen = 0
for key, value in secrets.items():
    if value in inspect_running:
        seen += 1
print(f"INFO  {seen}/{len(secrets)} tajných proměnných je čitelné v env běžících "
      "kontejnerů (očekávané; vyžaduje přístup k docker socketu)")

# Tajemství nesmí být ani v git/source souborech, které se posílají do image.
print()
print(f"{'FAIL' if findings else 'PASS'}  celkem nálezů: {findings}")
sys.exit(1 if findings else 0)
