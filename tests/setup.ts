/**
 * Testovací prostředí.
 *
 * Testy běží proti izolované databázi `rboard_test` (scripts/test-db.sh), nikdy
 * proti vývojovým nebo produkčním datům. Každý test si zakládá vlastního klienta
 * s náhodným e-mailem a na konci ho uklidí, takže testy na sobě nezávisí.
 *
 * Pozor: modul `config` čte prostředí při importu, proto se RBOARD_* proměnné
 * musí nastavit dřív, než se načte server/budget.ts nebo server/db.ts.
 */
import { afterAll, beforeAll } from "bun:test";

const PG_SOCK = process.env.RBOARD_PGSOCK ?? "/tmp/rboard-pg";
const PG_PORT = process.env.RBOARD_PGPORT ?? "5433";
const TEST_DB = process.env.RBOARD_TEST_DB ?? "rboard_test";

// Izolovaná databáze – nastavit PŘED importem aplikačních modulů.
process.env.NODE_ENV = "development";
process.env.RBOARD_DB_HOST = PG_SOCK;
process.env.RBOARD_DB_PORT = PG_PORT;
process.env.RBOARD_DB = TEST_DB;
process.env.RBOARD_DB_AUTH_USER = "rboard_auth";
process.env.RBOARD_DB_APP_USER = "rboard_app";
process.env.RBOARD_DB_PASSWORD = "";
process.env.RBOARD_DB_APP_PASSWORD = "";
process.env.RBOARD_SEED_DEMO = "false";
process.env.RBOARD_WORKER_ENABLED = "false";
// Vapi v testech nikdy nesmí volat síť – klíč schválně chybí.
// Prázdný řetězec místo `delete`: Bun po preload načítá `.env` a delete by
// klíč z produkčního `.env` vrátil zpět do prostředí testů.
process.env.VAPI_API_KEY = "";

beforeAll(async () => {
  const { authPool } = await import("../server/db");
  const { rows } = await authPool.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
  const versions = rows.map((row) => row.version);
  if (!versions.includes("008_vapi_columns")) {
    throw new Error(
      `Testovací databáze nemá všechny migrace (${versions.join(", ")}). Spusťte: bash scripts/test-db.sh`,
    );
  }
  // Pojistka: testy nesmí omylem běžet nad vývojovou databází.
  if (TEST_DB === "rboard") {
    throw new Error("Testy nesmí běžet nad databází rboard. Nastavte RBOARD_TEST_DB.");
  }
});

afterAll(async () => {
  const { authPool } = await import("../server/db");
  await authPool.end();
});
