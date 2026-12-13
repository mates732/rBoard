#!/usr/bin/env node
/**
 * Spouštěcí skript kontejneru API.
 * Pořadí: čekání na DB → migrace → bootstrap admina → (volitelně demo seed) → API.
 * Každý krok je idempotentní, takže restart kontejneru nic nerozbije.
 */
import { spawnSync } from "node:child_process";
import { env } from "./config";

const MAX_WAIT_MS = Number(process.env.RBOARD_DB_WAIT_MS ?? 60_000);

async function waitForDatabase() {
  const { Pool } = (await import("pg")).default;
  const deadline = Date.now() + MAX_WAIT_MS;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    const pool = new Pool({
      host: env.db.host,
      port: env.db.port,
      database: env.db.database,
      user: env.db.authUser,
      password: env.db.authPassword,
      ssl: env.db.ssl ? { rejectUnauthorized: false } : undefined,
      max: 1,
    });
    try {
      await pool.query("SELECT 1");
      await pool.end();
      console.log(`[start] databáze dostupná (pokus ${attempt})`);
      return;
    } catch (error) {
      await pool.end().catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      if (Date.now() + 2000 > deadline) {
        throw new Error(`Databáze není dostupná: ${message}`);
      }
      console.log(`[start] čekám na databázi (${message})`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { stdio: "inherit", env: process.env });
  if (result.status !== 0) {
    throw new Error(`Příkaz selhal (${result.status}): ${command} ${args.join(" ")}`);
  }
}

async function main() {
  await waitForDatabase();

  if (process.env.RBOARD_RUN_MIGRATIONS === "true") {
    console.log("[start] aplikuji databázové migrace");
    run("bash", ["scripts/migrate.sh"]);
  }

  const { bootstrapAdmin } = await import("./bootstrap");
  await bootstrapAdmin();

  if (env.seedDemo) {
    console.log("[start] RBOARD_SEED_DEMO=true → doplňuji demo data");
    const { seed } = await import("./seed");
    await seed();
  }

  await import("./index");
}

main().catch((error) => {
  console.error("[start] start selhal:", error);
  process.exit(1);
});
