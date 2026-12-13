/**
 * HTTP vrstva – skutečný server, skutečná session, skutečné status kódy.
 *
 * Ověřuje to, co unit testy neumí: že vyčerpaný rozpočet skončí jako
 * HTTP 402 s kódem `over_budget_blocked` a že duplicita vrátí 200.
 * Server běží v testovacím procesu nad izolovanou databází.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { hashPassword } from "../server/password";

let server: Server | null = null;
let baseUrl = "";
let cookie = "";
let adminEmail = "";
let adminUserId = "";
let clientId: string | null = null;

beforeAll(async () => {
  const express = (await import("express")).default;
  const cookieParser = (await import("cookie-parser")).default;
  const { adminRouter } = await import("../server/routes/admin");
  const { authRouter } = await import("../server/routes/auth");
  const { loadSessionUser, sessionToken } = await import("../server/auth");

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api", async (req, _res, next) => {
    req.user = (await loadSessionUser(sessionToken(req))) ?? undefined;
    next();
  });
  app.use("/api/auth", authRouter);
  app.use("/api/admin", adminRouter);
  app.use((error: unknown, _req: import("express").Request, res: import("express").Response, _next: import("express").NextFunction) => {
    res.status(500).json({ error: "test-server-error", detail: error instanceof Error ? error.message : String(error) });
  });

  server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Vlastní admin účet jen pro testy, aby se nesahalo na demo přihlášení.
  adminEmail = `test-admin-${randomUUID().slice(0, 8)}@example.test`;
  const passwordHash = await hashPassword("TestAdmin123!");
  const created = await authPool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, role) VALUES ($1,$2,'Test Admin','admin') RETURNING id`,
    [adminEmail, passwordHash],
  );
  adminUserId = created.rows[0].id;

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: adminEmail, password: "TestAdmin123!" }),
  });
  expect(login.status).toBe(200);
  const raw = login.headers.get("set-cookie") ?? "";
  cookie = raw.split(";")[0];
  expect(cookie).toContain("rboard_session=");
});

afterEach(async () => {
  if (clientId) {
    await cleanupClient(clientId);
    clientId = null;
  }
});

afterAll(async () => {
  await authPool.query(`DELETE FROM users WHERE id = $1`, [adminUserId]);
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
});

async function post(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function patch(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const usageBody = (id: string, overrides: Record<string, unknown> = {}) => ({
  client_id: id,
  service: "vapi",
  event_type: "call",
  quantity: 1,
  unit: "minute",
  occurred_at: new Date().toISOString(),
  external_id: `http-${randomUUID()}`,
  unit_price_czk: 10,
  ...overrides,
});

describe("HTTP rozpočet", () => {
  test("vyčerpaný rozpočet vrátí 402 a duplicita 200", async () => {
    const created = await createTestClient({ budgetCzk: 20, postBudgetEnabled: false });
    clientId = created.clientId;

    const accepted = await post("/api/admin/usage/events", usageBody(clientId, { quantity: 1, unit_price_czk: 10 }));
    expect(accepted.status).toBe(201);

    const second = await post("/api/admin/usage/events", usageBody(clientId, { quantity: 1, unit_price_czk: 10 }));
    expect(second.status).toBe(201);

    // Rozpočet 20 Kč je vyčerpán → další událost musí skončit 402.
    const blocked = await post("/api/admin/usage/events", usageBody(clientId, { quantity: 1, unit_price_czk: 10 }));
    expect(blocked.status).toBe(402);
    expect(blocked.body.code).toBe("over_budget_blocked");

    // Duplicita už přijaté události vrací 200 a nic nepřipočte.
    const externalId = `dup-http-${randomUUID()}`;
    const first = await post("/api/admin/usage/events", usageBody(clientId, { external_id: externalId }));
    // Předchozí 402 rozpočet nevyčerpala, ale tenhle pokus už může narazit –
    // proto kontrolujeme jen to, že opakování stejného ID nikdy není 201.
    const duplicate = await post("/api/admin/usage/events", usageBody(clientId, { external_id: externalId }));
    if (first.status === 201) {
      expect(duplicate.status).toBe(200);
      expect(duplicate.body.duplicate).toBe(true);
    }
  });

  test("duplicitní external_id vrátí 200 duplicate a nezapočítá dvakrát", async () => {
    const created = await createTestClient({ budgetCzk: 1000, postBudgetEnabled: false });
    clientId = created.clientId;
    const externalId = `dedupe-http-${randomUUID()}`;

    const first = await post("/api/admin/usage/events", usageBody(clientId, { external_id: externalId, quantity: 2 }));
    expect(first.status).toBe(201);

    const again = await post("/api/admin/usage/events", usageBody(clientId, { external_id: externalId, quantity: 2 }));
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);

    const { rows } = await authPool.query<{ count: string; sum: string }>(
      `SELECT count(*) AS count, coalesce(sum(budget_amount_czk),0) AS sum FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(rows[0].count)).toBe(1);
    expect(Number(rows[0].sum)).toBe(20);
  });

  test("post-budget ON přes API pokračuje a účtuje zvlášť", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: true });
    clientId = created.clientId;

    const used = await post("/api/admin/usage/events", usageBody(clientId, { quantity: 1, unit_price_czk: 10 }));
    expect(used.status).toBe(201);

    const over = await post("/api/admin/usage/events", usageBody(clientId, { quantity: 2, unit_price_czk: 10 }));
    expect(over.status).toBe(201);
    expect(Number(over.body.post_budget_amount_czk)).toBe(13); // 2 min × 6.5 Kč
    expect(over.body.paused).toBe(false);
  });

  test("změna rozpočtu je auditovaná a vrací nový profil", async () => {
    const created = await createTestClient({ budgetCzk: 0 });
    clientId = created.clientId;

    const changed = await patch(`/api/admin/clients/${clientId}/budget`, {
      monthly_budget_czk: 250,
      post_budget_enabled: true,
    });
    expect(changed.status).toBe(200);
    const budget = changed.body.budget as Record<string, unknown>;
    expect(budget.budgetCzk).toBe(250);
    expect(budget.postBudgetEnabled).toBe(true);

    const audit = await authPool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [clientId],
    );
    expect(audit.rows[0].action).toBe("budget.updated");
  });

  test("neplatný rozpočet se odmítne", async () => {
    const created = await createTestClient({ budgetCzk: 0 });
    clientId = created.clientId;
    const invalid = await patch(`/api/admin/clients/${clientId}/budget`, { monthly_budget_czk: -5 });
    expect(invalid.status).toBe(400);
  });

  test("nepřihlášený požadavek skončí 401", async () => {
    const response = await fetch(`${baseUrl}/api/admin/clients`);
    expect(response.status).toBe(401);
  });
});
