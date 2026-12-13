/**
 * Izolace na úrovni databáze, ne jen API.
 *
 * Nález z auditu Fáze 1: pohledy byly bez `security_invoker`, takže je
 * PostgreSQL spouštěl právy vlastníka (`rboard_auth`), který RLS nepodléhá.
 * Klientská role `rboard_app` přes `client_activity` viděla všechny hovory
 * všech klientů. Přes API to neunikalo jen proto, že každý dotaz měl navíc
 * `WHERE client_id = <ze session>` – což je obrana, která nesmí být jediná.
 *
 * Testy níže mluví přímo s databází jako `rboard_app` s nastaveným
 * `app.client_id`, tedy stejně, jako to dělá `withTenant()`. Kdyby někdo
 * v budoucnu přidal další pohled nebo sundal `security_invoker`, spadnou.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { authPool, cleanupClient, createTestClient } from "./helpers";

/** Přímé spojení pod klientskou rolí (RLS platí). */
let appPool: import("pg").Pool;
let clientA: { clientId: string; email: string };
let clientB: { clientId: string; email: string };

let outboundA = "";
let outboundB = "";

beforeAll(async () => {
  const { Pool } = await import("pg");
  appPool = new Pool({
    host: process.env.RBOARD_DB_HOST,
    port: Number(process.env.RBOARD_DB_PORT),
    database: process.env.RBOARD_DB,
    user: process.env.RBOARD_DB_APP_USER ?? "rboard_app",
    password: process.env.RBOARD_DB_APP_PASSWORD ?? "",
    max: 2,
  });
  clientA = await createTestClient({ calls: 3 });
  clientB = await createTestClient({ calls: 4 });

  // Odchozí hovory mají vlastní tabulku, takže je test musí založit zvlášť.
  const seedOutbound = async (clientId: string, key: string) => {
    const created = await authPool.query<{ id: string }>(
      `INSERT INTO outbound_calls (client_id, recipient_phone, purpose, provider,
                                   simulation_scenario, data_origin, idempotency_key)
       VALUES ($1,'+420111222333','Test izolace tenantů','simulator','completed','mock',$2)
       RETURNING id`,
      [clientId, key],
    );
    const id = created.rows[0].id;
    await authPool.query(
      `INSERT INTO outbound_call_events (call_id, client_id, status, note)
       VALUES ($1,$2,'queued','Testovací událost.')`,
      [id, clientId],
    );
    return id;
  };
  outboundA = await seedOutbound(clientA.clientId, `iso-outbound-a-${Date.now()}`);
  outboundB = await seedOutbound(clientB.clientId, `iso-outbound-b-${Date.now()}`);
});

afterAll(async () => {
  await appPool.end();
  await cleanupClient(clientA.clientId);
  await cleanupClient(clientB.clientId);
});

/** Spustí dotaz jako klientská role s tenantem `clientId`. */
async function asTenant<T extends Record<string, unknown>>(
  clientId: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const connection = await appPool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT set_config('app.client_id', $1, true)", [clientId]);
    const result = await connection.query<T>(sql, params);
    await connection.query("ROLLBACK");
    return result.rows;
  } finally {
    connection.release();
  }
}

describe("databázová izolace klientů", () => {
  test("pohled client_activity nevrací cizí hovory", async () => {
    const rows = await asTenant<{ client_id: string }>(clientA.clientId, "SELECT client_id FROM client_activity");
    expect(rows.length).toBeGreaterThan(0);
    // Každý řádek musí patřit přihlášenému klientovi – ani jeden cizí.
    expect(new Set(rows.map((row) => row.client_id))).toEqual(new Set([clientA.clientId]));
  });

  test("pohled client_activity nevidí klienta B", async () => {
    const rows = await asTenant<{ count: string }>(
      clientB.clientId,
      "SELECT count(*)::text AS count FROM client_activity WHERE client_id = $1",
      [clientA.clientId],
    );
    expect(rows[0].count).toBe("0");
  });

  test("pohled client_budget_status ukazuje jen vlastní řádek", async () => {
    const rows = await asTenant<{ client_id: string }>(clientA.clientId, "SELECT client_id FROM client_budget_status");
    expect(rows).toHaveLength(1);
    expect(rows[0].client_id).toBe(clientA.clientId);
  });

  test("pohled assistant_remote_status neukazuje asistenty jiného klienta", async () => {
    const rows = await asTenant<{ client_id: string }>(
      clientA.clientId,
      "SELECT client_id FROM assistant_remote_status",
    );
    expect(rows.every((row) => row.client_id === clientA.clientId)).toBe(true);
  });

  test("outbound_calls nevrátí cizí hovor ani bez WHERE ve dotazu", async () => {
    const rows = await asTenant<{ client_id: string }>(
      clientA.clientId,
      "SELECT id, client_id FROM outbound_calls",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((row) => (row as { id?: string }).id === outboundA)).toBe(true);
    expect(new Set(rows.map((row) => row.client_id))).toEqual(new Set([clientA.clientId]));
  });

  test("outbound_call_events nevrátí cizí událost ani bez WHERE ve dotazu", async () => {
    const rows = await asTenant<{ client_id: string }>(
      clientA.clientId,
      "SELECT client_id FROM outbound_call_events",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((row) => row.client_id))).toEqual(new Set([clientA.clientId]));
  });

  test("tenant nemůže posunout cizí odchozí hovor", async () => {
    const connection = await appPool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query("SELECT set_config('app.client_id', $1, true)", [clientA.clientId]);
      const result = await connection.query(
        "UPDATE outbound_calls SET status = 'cancelled' WHERE id = $1",
        [outboundB],
      );
      await connection.query("ROLLBACK");
      // RLS řádek nevidí, takže UPDATE nesmí zasáhnout ani jeden řádek.
      expect(result.rowCount).toBe(0);
    } finally {
      connection.release();
    }
    const check = await authPool.query<{ status: string }>(
      "SELECT status FROM outbound_calls WHERE id = $1",
      [outboundB],
    );
    expect(check.rows[0].status).toBe("queued");
  });

  test("provozní pohled vapi_webhook_health není pro klienta dostupný", async () => {
    let denied = false;
    try {
      await asTenant(clientA.clientId, "SELECT * FROM vapi_webhook_health");
    } catch (error) {
      denied = /permission denied/i.test(String(error));
    }
    expect(denied).toBe(true);
  });

});
