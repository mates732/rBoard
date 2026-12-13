# rBoard

Provozní a klientská platforma recepce.tech — **Fáze 1 (základní skelet)**.

rBoard je navržený pro **vlastní Linux server (Dell)** s Dockerem. Základní provoz
nevyžaduje Vercel, Supabase, Firebase ani jiný cloud; externí jsou jen produktové
integrace (Vapi, SMS, WhatsApp), které jsou nahraditelné.

## Co je hotové (Fáze 1)

- Přihlášení, role administrátor / klient, session cookie, rate limiting.
- Admin: dashboard, klienti (seznam + detail + vytvoření), asistenti, spotřeba,
  fakturace, upozornění, audit log.
- Klientský portál: přehled, hovory, spotřeba, fakturace, nastavení.
- PostgreSQL se striktním oddělením tenantů (Row Level Security) a auditem.
- Demo data jsou označená `data_origin = 'mock'` a v UI mají štítek „demo“.
  V produkci se demo účty nezobrazují.

## Lokální vývoj

```bash
cp .env.example .env      # pro vývoj není potřeba, výchozí hodnoty stačí
bun install
bun run db:setup          # spustí lokální PostgreSQL a migrace
bun run dev               # UI na http://localhost:3000, API na :3001
```

Demo přihlášení: `majitel@recepce.tech` / `Admin123!`,
klientský účet `lucie.horakova@dentalcare.cz` / `Klient123!`.

## Produkční nasazení

```bash
cp .env.example .env      # doplňte doménu, hesla a prvního administrátora
docker compose up -d --build
```

Kompletní postup (server, HTTPS, zálohy, obnova, přesun na jiný server,
bezpečnostní checklist) je v [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

| Soubor | Účel |
| --- | --- |
| `Dockerfile` | produkční image (API, worker i migrace) |
| `docker-compose.yml` | db, redis, api, worker, proxy, backup |
| `.env.example` | všechny konfigurační proměnné |
| `db/migrations/` | verzované databázové migrace |
| `scripts/backup.sh`, `scripts/restore.sh` | záloha a obnova |
| `deploy/Caddyfile` | reverse proxy + HTTPS |

## Kontrola a build

```bash
bun run typecheck
bun run build
bun run start             # produkce: UI i API z jednoho procesu
```
