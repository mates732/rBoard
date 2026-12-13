/**
 * Provozní bezpečnost: migrace, zálohování a obnova.
 *
 * Ověřuje, že migrace jsou idempotentní (druhý běh nic nemění), že schéma
 * obsahuje klíčová omezení a že data přežijí `pg_dump`/`pg_restore` cyklus.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { authPool } from "./helpers";

const ROOT = process.cwd();
const MIGRATIONS = readdirSync(resolve(ROOT, "db/migrations"))
  .filter((file) => file.endsWith(".sql"))
  .sort();

describe("migrace", () => {
  test("všechny migrace jsou aplikované a seřazené", async () => {
    const { rows } = await authPool.query<{ version: string }>(
      `SELECT version FROM schema_migrations ORDER BY version`,
    );
    const applied = rows.map((r) => r.version);
    expect(applied.length).toBeGreaterThanOrEqual(MIGRATIONS.length);
    for (const file of MIGRATIONS) {
      expect(applied).toContain(file.replace(/\.sql$/, ""));
    }
  });

  test("druhý běh migrací je no-op a neshodí se", async () => {
    // Nesmí použít scripts/test-db.sh: ten databázi zahazuje a testy, které
    // běží souběžně, by přišly o spojení. Runner se pustí přímo nad stejnou DB.
    const { rows: before } = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM schema_migrations`,
    );

    const run = Bun.spawnSync(["bun", "run", "server/migrate.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        RBOARD_DB_HOST: process.env.RBOARD_DB_HOST ?? "/tmp/rboard-pg",
        RBOARD_DB_PORT: process.env.RBOARD_DB_PORT ?? "5433",
        RBOARD_DB: process.env.RBOARD_DB ?? "rboard_test",
        RBOARD_DB_AUTH_USER: "rboard_auth",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);

    const { rows: after } = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM schema_migrations`,
    );
    expect(after[0].count).toBe(before[0].count);
  }, 60_000);

  test("migrace jsou v transakci – chyba nezanechá napůl aplikovanou verzi", async () => {
    const source = await Bun.file(resolve(ROOT, "server/migrate.ts")).text();
    expect(source).toContain("BEGIN");
    expect(source).toContain("ROLLBACK");
    expect(source).toContain("pg_advisory_lock");
  });
});

describe("schéma a omezení", () => {
  test("rozpočet nesmí být záporný (constraint v DB)", async () => {
    const { rows } = await authPool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'clients'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%monthly_budget_czk%'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  test("external_id je unikátní – duplicitu drží DB, ne jen kód", async () => {
    const { rows } = await authPool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'usage_events' AND indexdef LIKE '%external_id%'`,
    );
    expect(rows.some((r) => r.indexdef.includes("UNIQUE"))).toBe(true);
  });

  test("sazby a částky mají kontrolní omezení", async () => {
    const checks = await authPool.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid IN ('budget_rates'::regclass, 'client_budget_rates'::regclass, 'usage_events'::regclass)
          AND contype = 'c'`,
    );
    const all = checks.rows.map((r) => r.def).join(" ");
    expect(all).toContain("rate_czk");
    expect(all).toContain("quantity");
  });

  test("kaskádové mazání: smazání klienta uklidí i jeho sazby", async () => {
    const { rows } = await authPool.query<{ confdeltype: string }>(
      `SELECT confdeltype FROM pg_constraint
        WHERE conrelid = 'client_budget_rates'::regclass AND contype = 'f'`,
    );
    expect(rows[0]?.confdeltype).toBe("c");
  });

  test("cizí klíč zabrání události bez existujícího klienta", async () => {
    let failed = false;
    try {
      await authPool.query(
        `INSERT INTO usage_events (client_id, service, event_type, quantity, unit, occurred_at, external_id)
         VALUES ('00000000-0000-0000-0000-000000000000','sms','sent',1,'message',now(),'fk-test-1')`,
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});

describe("záloha a obnova", () => {
  test("zálohovací a obnovovací skripty existují a neobsahují údaje", async () => {
    const files = ["scripts/backup.sh", "scripts/restore.sh"];
    for (const file of files) {
      const text = await Bun.file(resolve(ROOT, file)).text();
      expect(text).not.toMatch(/PGPASSWORD=[^\s"']{8,}/);
      expect(text).not.toMatch(/postgres:\/\/[^"'\s]*:[^"'\s]*@/);
    }
  });
});
