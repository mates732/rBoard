/**
 * Migrační runner.
 * Drží jedno databázové spojení, takže advisory lock skutečně chrání proti
 * souběžnému spuštění (např. při startu dvou instancí API).
 *
 * Použití: bun run server/migrate.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { env } from "./config";

const { Client } = pg;
const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");
const LOCK_KEY = 918_273_645;

async function main() {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const client = new Client({
    host: env.db.host,
    port: env.db.port,
    database: env.db.database,
    user: env.db.authUser,
    password: env.db.authPassword,
    ssl: env.db.ssl ? { rejectUnauthorized: false } : undefined,
    application_name: "rboard-migrate",
  });

  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    // Hesla rolí předáváme jako session nastavení – nikdy je nelepíme do SQL.
    // Migrace 005 je přečte přes current_setting a nastaví ALTER ROLE.
    if (env.db.authPassword) {
      await client.query("SELECT set_config('app.role_auth_password', $1, false)", [env.db.authPassword]);
    }
    if (env.db.appPassword) {
      await client.query("SELECT set_config('app.role_app_password', $1, false)", [env.db.appPassword]);
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ version: string }>("SELECT version FROM schema_migrations");
    const applied = new Set(rows.map((row) => row.version));
    let count = 0;

    for (const file of files) {
      const version = file.replace(/\.sql$/, "");
      if (applied.has(version)) continue;

      const sql = readFileSync(resolve(MIGRATIONS_DIR, file), "utf8");
      process.stdout.write(`• aplikuji migraci ${version}\n`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
        await client.query("COMMIT");
        count += 1;
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migrace ${version} selhala: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    console.log(count === 0 ? "• databáze je aktuální, žádné migrace k aplikaci" : `✓ aplikováno migrací: ${count}`);
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    await client.end();
  }
}

main().catch((error) => {
  console.error("✗ migrace selhaly:", error instanceof Error ? error.message : error);
  process.exit(1);
});
