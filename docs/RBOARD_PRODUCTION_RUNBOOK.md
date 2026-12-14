# rBoard – produkční runbook pro Dell server

> Platí pro nasazení z 14. 12. 2026 (`RBOARD_DELL_DEPLOYMENT.md`). Všechny
> příkazy se spouštějí v `/home/rflowadmin/projects/rBoard`, není-li uvedeno jinak.
> Tajemství se nikdy nevypisují do logů ani sdílených dokumentů.

## 1. Přístup a přihlášení

| Cesta | Adresa |
| --- | --- |
| Z tailnet zařízení (doporučeno) | https://rflow-server.tail315a8d.ts.net:8443 |
| Na serveru / SSH tunelem | https://localhost (tunel: `ssh -L 443:127.0.0.1:443 rflow-server`) |

- První návštěva: prohlížeč ukáže varování na interní Caddy CA. Pro trvalé
  odstranění může vlastník nainstalovat kořenový certifikát:
  `docker compose exec proxy cat /data/caddy/pki/authorities/local/root.crt > /tmp/rboard-ca.crt`
  a certifikát nainstalovat do důvěryhodného úložiště svého zařízení.
- Administrátor: e-mail `matyas@recepce.tech`, dočasné náhodné heslo pouze
  v `.env` na serveru (práva 600, v DB jen scrypt hash). Přečtení na serveru:
  `grep ^RBOARD_ADMIN_PASSWORD= .env` (výstup nikam neposílat; je to serverový
  konfigurační soubor, ne chat/git). Po naplnění plné správy hesel (změna/reset)
  hodnotu z `.env` odstranit a restartovat API: prázdné
  `RBOARD_ADMIN_PASSWORD=` + `docker compose restart api` — účet dál existuje
  s hashem v databázi a bootstrap (existuje-li admin) už nic nevytváří.
- TEST CLIENT: údaje v `.env.test-client` (600) na serveru. Je to test,
  ne zákazník — po Vapi testu ho smazat (admin UI/API) nebo mu rotovat heslo.
- Jmenovaní administrátoři si vlastník zakládá v administraci sám.

## 2. Zdraví a logy

| Kontrola | Příkaz / adresa |
| --- | --- |
| Živá kontrola | `curl -sk https://localhost/healthz` → `database:"up"`, `queue.state:"idle"`, `version:"dell1-20261214"` |
| Připravenost fronty | `curl -sk https://localhost/readyz` (503 při frontě starší než 15 min) |
| Stavy kontejnerů | `docker compose ps` |
| Logy API/worker/proxy | `docker compose logs -f api worker proxy` |
| DB stav | `docker compose exec db psql -U rboard_auth -d rboard -c 'SELECT count(*) FROM schema_migrations'` (má být 30) |

## 3. Běžný provoz

- **Stop:** `docker compose stop` (data ve volumes zůstávají).
- **Start:** `docker compose up -d` (migrace při startu API; počkat na
  `healthy` a `curl -sk https://localhost/healthz` = 200).
- **Restart jedné služby:** `docker compose restart api` (session klientů
  přežije — jsou v DB; ověřeno).
- **Záloha ručně:** `docker compose --profile ops run --rm backup`
  → `backups/rboard-<čas>.dump` + `.sha256`. Plán: crontab denně 02:30,
  retence 14 dní vestavěná ve skriptu.
- **Práce s daty TEST CLIENTa:** rozpočty, funkce a asistenty se mění
  v administraci (auditováno). Sazby existujících klientů se nemění
  globální úpravou — kopírují se při založení.
- **Měsíční fakturace:** ručně (generátor zatím neexistuje). Faktury
  evidovat a označovat zaplacení v administraci; historii nemazat.

## 4. Obnova ze zálohy

Následující postup byl ověřen drill-em; produkční DB se při zkoušce
nepřepisuje. Práva: obnova vždy jako `rboard_auth`, nikdy superuser.

Ověření obnovy do scratch databáze (bezpečná zkouška):

```bash
D=backups/rboard-20261214T091835Z.dump   # aktuální soubor ze seznamu ls -t backups/
(cd backups && sha256sum -c "$(basename $D).sha256")
docker compose exec -T db createdb -U rboard_master -O rboard_auth rboard_restore_dell
docker compose exec -T db pg_restore -U rboard_auth --clean --if-exists --no-owner \
  --single-transaction --exit-on-error -d rboard_restore_dell < "$D"
docker compose exec -T db psql -U rboard_auth -d rboard_restore_dell \
  -c "SELECT count(*) FROM schema_migrations"   # má být 30
docker compose exec -T db dropdb -U rboard_master rboard_restore_dell
```

Skutečná obnova produkce (jen při incidentu):

1. `docker compose stop api worker` (zastavit zápisy).
2. `scripts/restore.sh <dump>` uvnitř backup kontejneru:
   `docker compose --profile ops run --rm --entrypoint bash backup /scripts/restore.sh /backups/<soubor>.dump`
   s `FORCE=true` v prostředí, je-li to pro automatizaci nutné — jinak
   interaktivní potvrzení. Obnovovat do `PGDATABASE` produkční DB.
3. `docker compose start api worker`; `curl -sk https://localhost/healthz`;
   přihlášení administrátora a kontrola počtů klientů/hovorů.

Skript obnovy odmítne superusera a před obnovou ověřuje SHA256 i čitelnost
archivu. Po obnově běží `scripts/post-restore.sql` a `ANALYZE`.

## 5. Rollback nasazení

- **Okamžitý návrat služby:** `docker compose down` (bez `-v`! volumes
  `rboard_db-data` atd. zůstávají), příp. `docker compose up -d` znovu.
- **Návrat předchozí verze kódu:** snapshot je v
  `/home/rflowadmin/projects/rboard-snapshots/rboard-src-20261214T085113Z.tar.gz`
  (manifest vedle něj). Rozbalit do nového adresáře, zkopírovat `.env`
  (600) a deployment soubory (`docker-compose.override.yml`,
  `deploy/Caddyfile.dell`), pak `docker compose up -d --build`.
- **Data:** obnova zálohy podle oddílu 4. Záloha zakládá i stav před
  případným rollbackem kódu — vytvořit čerstvou před zásadním zásahem.

## 6. Aktualizace aplikace (pozdější)

1. Zkontrolovat diff vůči nasazenému snapshotu (manifest souborů).
2. Záloha: `docker compose --profile ops run --rm backup`.
3. `docker compose build api && docker compose up -d` — API při startu
   aplikuje nové migrace, worker/proxy se restartují dle potřeby.
4. Ověřit `/healthz`, přihlášení, počty migrací; při problému rollback dle 5.

## 7. Incidentní rychlá nápověda (Dell specifika)

| Příznak | Pravděpodobná příčina a akce |
| --- | --- |
| Web nejde otevřít z tailnet zařízení | Ověřit, že zařízení je v tailnetu a používá jméno s portem 8443; na serveru `docker compose ps` a `curl -sk https://localhost/healthz` |
| Prohlížeč hlásí certifikát Caddy CA | Očekávané v omezeném režimu; volitelně nainstalovat root CA (oddíl 1) |
| `/healthz` database down | `docker compose ps db`, logy db; API se samo znovu připojí po zotavení |
| `/readyz` 503 | Zpožděná fronta — zkontrolovat worker (`docker compose logs worker`), tabulku `jobs` |
| Webhook Vapi vrací 503 | Očekávané do naplnění Vapi nastavení (viz `RBOARD_VAPI_NEXT_STEPS.md`) |
| Asistent „nepozastavený“ po vyčerpání rozpočtu | Rozhoduje `assistant_remote_state`: desired=`paused` je záměr; applied se bez Vapi klíče nepotvrdí (audit `assistant.remote_not_configured`) |
| Disk plný zálohami | Skript drží 14 dní; ručně promazat starší `.dump` včetně `.sha256` |

## 8. Bezpečnostní poznámky tohoto nasazení

- Proxy naslouchá jen na `127.0.0.1` a tailnet IP:8443. Veřejný internet
  službu nevidí (443 na tailnet IP patří tailscaled Funnel pro jinou službu).
- `.env` i `.env.test-client` mají práva 600, jsou mimo git. Hodnoty se
  nikdy netisknou do odpovědí API, logů ani dokumentů.
- DB a Redis nemají publikované porty. API/worker běží pod uživatelem
  `rboard` s `no-new-privileges`.
- Změny DNS, firewallu, veřejných certifikátů a Tailscale konfigurace
  vyžadují samostatnou autorizaci — v tomto nasazení se neprováděly.

## Vercel + Funnel veřejná cesta (2026-12-14)

- Frontend: `https://rboard-lilac.vercel.app` (Vercel projekt `mates-projects-f1486734/rboard`, GitHub `mates732/rBoard` připojený).
- Architektura: prohlížeč → Vercel (SPA + rewrites) → Tailscale Funnel `https://rflow-server.tail315a8d.ts.net:10000` → Dell `127.0.0.1:8081` (Caddy) → API. Dell `.env` `RBOARD_TRUSTED_ORIGINS` obsahuje produkční Vercel origin.
- Kontrola koncového stavu: `curl https://rboard-lilac.vercel.app/healthz` = 200 `database: up`; přihlášení admina přes web; špatné heslo 401.
- Vypnutí veřejné cesty: `sudo tailscale funnel --https=10000 off` (případně `tailscale funnel reset` pro všechny Funnel cesty — pozor, smaže i původní `:443`); API dál běží lokálně na `127.0.0.1:8081` a neveřejném `:5555` tunelu.
- Známý nedodělek: commit `c429146` nepushnutý (deploy klíč bez write přístupu do `mates732/rBoard`); po udělení přístupu pushnout a produkce se sama nasadí z Gitu.
