#!/usr/bin/env bun
/**
 * Doplní ukázkové odchozí hovory do existující demo databáze.
 *
 * Proč samostatně: `server/seed.ts` umí jen plný seed, a ten demo data maže
 * (`TRUNCATE`). Ukázku odchozích hovorů je potřeba umět přidat i tam, kde už
 * demo data jsou a mazat se nechce.
 *
 * Skript nic nemaže a je idempotentní: zapne přepínač funkce a přidá dva
 * hovory na klienta, pokud tam ještě nejsou (drží je idempotency klíč).
 * Hovory jsou vždy `mock` – žádné reálné volání, žádná usage událost.
 *
 * Použití:
 *   RBOARD_DB_HOST=/tmp/rboard-pg RBOARD_DB_PORT=5433 RBOARD_DB=rboard \
 *   RBOARD_DB_AUTH_USER=rboard_auth RBOARD_DB_APP_USER=rboard_app \
 *   bun run scripts/seed-outbound-demo.ts
 */
import { seedOutboundDemo } from "../server/seed";

const count = await seedOutboundDemo();
console.log(`• ukázkové odchozí hovory doplněny pro ${count} demo klientů`);
process.exit(0);
