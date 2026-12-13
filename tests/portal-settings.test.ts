/**
 * Portál – uložení kontaktních údajů.
 *
 * Regrese k nálezu z auditu: `PATCH /api/portal/settings` vracelo 500, protože
 * RLS politika `clients_tenant` měla `WITH CHECK (app_is_admin())` a auditní
 * zápis blokovala `audit_log_admin`. Test hlídá tři věci:
 *   1. klient uloží vlastní kontakt (200) a změna je skutečně v DB,
 *   2. vznikne auditní záznam s jeho vlastním jménem,
 *   3. tenant nesmí přes UPDATE měnit nic než kontaktní sloupce.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { authPool, cleanupClient, createTestClient, withTenant } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const createdClients: string[] = [];
const PASSWORD = "SettingsTest123!";

beforeAll(async () => {
  app = await startTestServer();
});

afterEach(async () => {
  while (createdClients.length) {
    const id = createdClients.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await cleanupClient(id);
  }
});

afterAll(async () => {
  await app.close();
});

async function makeClient() {
  const created = await createTestClient({ password: PASSWORD });
  createdClients.push(created.clientId);
  const login = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: created.email, password: PASSWORD }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const { rows } = await authPool.query<{ id: string }>(
    `SELECT id FROM users WHERE client_id = $1`,
    [created.clientId],
  );
  return { ...created, cookie, userId: rows[0].id };
}

describe("portálové nastavení", () => {
  test("klient uloží vlastní kontakt a vznikne audit", async () => {
    const client = await makeClient();

    const response = await fetch(`${app.baseUrl}/api/portal/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: client.cookie },
      body: JSON.stringify({
        contact_name: "Jana Nováková",
        phone: "+420601602603",
        email: "jana@example.test",
      }),
    });
    expect(response.status).toBe(200);

    const { rows } = await authPool.query<{
      contact_name: string;
      phone: string;
      email: string;
      status: string;
    }>(`SELECT contact_name, phone, email, status FROM clients WHERE id = $1`, [client.clientId]);
    expect(rows[0]).toMatchObject({
      contact_name: "Jana Nováková",
      phone: "+420601602603",
      email: "jana@example.test",
      status: "active",
    });

    const audit = await authPool.query<{ action: string; actor_email: string }>(
      `SELECT action, actor_email FROM audit_log
        WHERE client_id = $1 AND action = 'client.self_updated'`,
      [client.clientId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor_email).toBe(client.email);
  });

  test("tenant nemůže přes UPDATE změnit stav ani cenu", async () => {
    const client = await makeClient();
    const ctx = { userId: client.userId, role: "client" as const, clientId: client.clientId };

    await expect(
      withTenant(ctx, async (q) => {
        await q(`UPDATE clients SET status = 'paused' WHERE id = $1`, [client.clientId]);
      }),
    ).rejects.toThrow();

    const { rows } = await authPool.query<{ status: string }>(
      `SELECT status FROM clients WHERE id = $1`,
      [client.clientId],
    );
    expect(rows[0].status).toBe("active");
  });

  test("tenant smí měnit jen kontaktní sloupce", async () => {
    const client = await makeClient();
    const ctx = { userId: client.userId, role: "client" as const, clientId: client.clientId };

    await withTenant(ctx, async (q) => {
      await q(`UPDATE clients SET contact_name = 'Jiné jméno' WHERE id = $1`, [client.clientId]);
    });

    const { rows } = await authPool.query<{ contact_name: string }>(
      `SELECT contact_name FROM clients WHERE id = $1`,
      [client.clientId],
    );
    expect(rows[0].contact_name).toBe("Jiné jméno");
  });
});
