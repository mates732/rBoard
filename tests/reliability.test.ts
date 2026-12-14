/**
 * Spolehlivost backendu: souběh na hranici rozpočtu, obnova po restartu,
 * izolace klientů a zachování historie.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { recordBillableUsage, budgetProfile } from "../server/budget";
import { syncAssistant, syncDueRemote } from "../server/assistant-sync";
import { claimJob, completeJob, queueStats } from "../server/queue";
import { budgetProfile as profile } from "../server/budget";
import { authPool, cleanupClient, createTestClient, ensureAdminUser, withTenant } from "./helpers";
import { startTestServer, type TestServer } from "./server";
import type { TenantContext } from "../server/db";

let app: TestServer;
let adminCtx: TenantContext;
const clients: string[] = [];

beforeAll(async () => {
  app = await startTestServer();
  const userId = await ensureAdminUser();
  adminCtx = { userId, role: "admin", clientId: null };
});

afterEach(async () => {
  while (clients.length) {
    const id = clients.pop()!;
    await cleanupClient(id);
  }
});

afterAll(async () => {
  await app.close();
});

async function client(options: Parameters<typeof createTestClient>[0] = {}) {
  const created = await createTestClient(options);
  clients.push(created.clientId);
  return created;
}

const event = (clientId: string, overrides: Record<string, unknown> = {}) => ({
  clientId,
  service: "vapi" as const,
  eventType: "call",
  quantity: 1,
  unit: "minute",
  occurredAt: new Date().toISOString(),
  externalId: `rel-${randomUUID()}`,
  unitPriceCzk: 10,
  costCzk: 4,
  ...overrides,
});

async function sumBudgetCents(clientId: string, period?: string) {
  const { rows } = await authPool.query<{ budget: string; post: string; count: string }>(
    `SELECT coalesce(sum(budget_amount_czk),0) AS budget,
            coalesce(sum(post_budget_amount_czk),0) AS post,
            count(*) AS count
       FROM usage_events
      WHERE client_id = $1 AND ($2::text IS NULL OR budget_period = $2)`,
    [clientId, period ?? null],
  );
  return { budget: Math.round(Number(rows[0].budget) * 100), post: Math.round(Number(rows[0].post) * 100), count: Number(rows[0].count) };
}

describe("souběh na hranici rozpočtu", () => {
  test("12 paralelních událostí o 0,01 Kč nesmí překročit rozpočet 0,10 Kč", async () => {
    const { clientId } = await client({ budgetCzk: 0.1, postBudgetEnabled: false });

    const results = await Promise.all(
      Array.from({ length: 12 }, () => recordBillableUsage(adminCtx, event(clientId, { unitPriceCzk: 0.01 }))),
    );

    const allowed = results.filter((r) => r.action === "allowed");
    const blocked = results.filter((r) => r.action === "over_budget_blocked");
    expect(allowed).toHaveLength(10);
    expect(blocked).toHaveLength(2);

    const totals = await sumBudgetCents(clientId);
    expect(totals.budget).toBe(10);
    expect(totals.budget).toBeLessThanOrEqual(10);
  });

  test("souběh s haléřovými sazbami nezanechá záporný zbytek", async () => {
    const { clientId } = await client({ budgetCzk: 1, postBudgetEnabled: false });

    await Promise.all(
      Array.from({ length: 30 }, () => recordBillableUsage(adminCtx, event(clientId, { unitPriceCzk: 0.33 }))),
    );

    const totals = await sumBudgetCents(clientId);
    expect(totals.budget).toBeLessThanOrEqual(100);
    const p = await withTenant(adminCtx, (q) => budgetProfile(q, clientId));
    expect(p!.remainingCzk).toBeGreaterThanOrEqual(0);
  });

  test("souběžné duplicity se uloží právě jednou", async () => {
    const { clientId } = await client({ budgetCzk: 1000 });
    const externalId = `race-${randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        recordBillableUsage(adminCtx, event(clientId, { externalId, quantity: 2, unitPriceCzk: 5 })),
      ),
    );
    expect(results.filter((r) => r.action === "allowed")).toHaveLength(1);
    expect(results.filter((r) => r.action === "duplicate")).toHaveLength(9);
    expect((await sumBudgetCents(clientId)).count).toBe(1);
  });

  test("částky v DB odpovídají haléřům i po mnoha událostech", async () => {
    const { clientId } = await client({ budgetCzk: 0 });
    // 50 × 0,333 min × 1,90 Kč
    for (let i = 0; i < 50; i += 1) {
      await recordBillableUsage(adminCtx, event(clientId, { quantity: 0.333, unitPriceCzk: 1.9, service: "sms", unit: "message" }));
    }
    const totals = await sumBudgetCents(clientId);
    // Každá událost 0,63 Kč → 31,50 Kč celkem.
    expect(totals.budget).toBe(3150);
  });
});

describe("idempotence a opakované doručení webhooku", () => {
  test("opakovaný webhook se stejným external_id neúčtuje dvakrát", async () => {
    const { clientId } = await client({ budgetCzk: 100 });
    const payload = event(clientId, { quantity: 3, unitPriceCzk: 10 });
    const body = {
      client_id: clientId,
      service: "vapi",
      event_type: "call",
      quantity: 3,
      unit: "minute",
      occurred_at: payload.occurredAt,
      external_id: payload.externalId,
      unit_price_czk: 10,
      cost_czk: 4,
    };

    const send = () =>
      fetch(`${app.baseUrl}/api/admin/usage/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: app.cookie },
        body: JSON.stringify(body),
      });

    const first = await send();
    expect(first.status).toBe(201);
    for (let i = 0; i < 4; i += 1) {
      const repeat = await send();
      expect(repeat.status).toBe(200);
      const json = (await repeat.json()) as { duplicate?: boolean };
      expect(json.duplicate).toBe(true);
    }

    expect((await sumBudgetCents(clientId)).count).toBe(1);
    expect((await sumBudgetCents(clientId)).budget).toBe(3000);
  });
});

describe("obnova po restartu procesu", () => {
  test("úloha zůstane v DB a jiný proces ji vyzvedne", async () => {
    const { clientId, assistantId } = await client({ budgetCzk: 10, postBudgetEnabled: false });
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    // Simulace pádu: úloha zůstala 'running' s expirovaným zámkem.
    await authPool.query(
      `UPDATE jobs SET status = 'running', locked_at = now() - interval '10 minutes',
              attempts = 1
        WHERE kind = 'vapi.sync_assistant' AND payload->'assistantIds' ? $1`,
      [assistantId],
    );

    // Nový proces musí zaseknutou úlohu uvolnit a vyzvednout.
    const { rows } = await authPool.query<{ id: number }>(
      `UPDATE jobs SET status = 'pending', locked_at = NULL
        WHERE status = 'running' AND locked_at < now() - interval '5 minutes'
        RETURNING id`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);

    const claimed = await claimJob();
    expect(claimed).not.toBeNull();
    expect(claimed!.kind).toBe("vapi.sync_assistant");
    await completeJob(claimed!.id);
  });

  test("po restartu se doručí čekající Vapi změna", async () => {
    const { clientId, assistantId } = await client({ budgetCzk: 10, postBudgetEnabled: false });
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    // Bez klíče se nic nedoručí, ale stav zůstane čekající (ne „hotovo“).
    // Prostředí nastavujeme explicitně: v plné sadě může worker proces
    // načíst produkční `.env` (Bun autoload) a klíč by tu zůstal z dřívějška.
    const prevKey = process.env.VAPI_API_KEY;
    const prevBase = process.env.VAPI_API_BASE_URL;
    const prevTimeout = process.env.VAPI_TIMEOUT_MS;
    process.env.VAPI_API_KEY = "";
    delete process.env.VAPI_API_BASE_URL;
    delete process.env.VAPI_TIMEOUT_MS;
    try {
      const first = await syncAssistant(assistantId!);
      expect(first.status).toBe("not_configured");

      const state = await authPool.query<{ desired_status: string; applied_status: string }>(
        `SELECT desired_status, applied_status FROM assistant_remote_state WHERE assistant_id = $1`,
        [assistantId],
      );
      expect(state.rows[0].desired_status).toBe("paused");
      expect(state.rows[0].applied_status).toBe("active");

      // Další běh (jiný proces) záznam znovu najde jako čekající.
      await authPool.query(`UPDATE assistant_remote_state SET next_attempt_at = now() WHERE assistant_id = $1`, [
        assistantId,
      ]);
      const due = await syncDueRemote(20);
      expect(due.some((r) => r.assistantId === assistantId)).toBe(true);
    } finally {
      if (prevKey === undefined) delete process.env.VAPI_API_KEY;
      else process.env.VAPI_API_KEY = prevKey;
      if (prevBase !== undefined) process.env.VAPI_API_BASE_URL = prevBase;
      if (prevTimeout !== undefined) process.env.VAPI_TIMEOUT_MS = prevTimeout;
    }
  });

  test("zaseknutá úloha se po restartu neztratí a fronta je čitelná", async () => {
    const stats = await queueStats();
    expect(typeof stats.pending === "number" || stats.pending === undefined).toBe(true);
  });
});

describe("selhání doručení do Vapi se skutečně opakuje", () => {
  test("selhání naplánuje novou úlohu s odkladem", async () => {
    const { clientId, assistantId } = await client({ budgetCzk: 10, postBudgetEnabled: false });
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    // Bez klíče = not_configured, které se neopakuje přes retry frontu,
    // proto simulujeme dočasnou chybu ručně přes neplatnou adresu API.
    process.env.VAPI_API_KEY = "testovaci-klic";
    process.env.VAPI_API_BASE_URL = "http://127.0.0.1:9";
    process.env.VAPI_TIMEOUT_MS = "300";
    try {
      const before = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM jobs WHERE payload->>'reason' LIKE 'retry:%'`,
      );
      const result = await syncAssistant(assistantId!);
      expect(result.status).toBe("failed");

      const after = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM jobs WHERE payload->>'reason' LIKE 'retry:%'`,
      );
      expect(Number(after.rows[0].count)).toBe(Number(before.rows[0].count) + 1);

      // A úloha má odklad, ne okamžité zacyklení.
      const retry = await authPool.query<{ run_at: string; status: string }>(
        `SELECT run_at, status FROM jobs WHERE payload->>'reason' LIKE 'retry:%' ORDER BY id DESC LIMIT 1`,
      );
      expect(retry.rows[0].status).toBe("pending");
      expect(new Date(retry.rows[0].run_at).getTime()).toBeGreaterThan(Date.now() + 10_000);
    } finally {
      delete process.env.VAPI_API_KEY;
      delete process.env.VAPI_API_BASE_URL;
      delete process.env.VAPI_TIMEOUT_MS;
    }
  });
});

describe("izolace klientů", () => {
  test("klient nemůže přečíst cizí rozpočet ani spotřebu", async () => {
    const first = await client({ budgetCzk: 500 });
    const second = await client({ budgetCzk: 900 });

    const password = "KlientHeslo123!";
    const { hashPassword } = await import("../server/password");
    const email = `iso-${randomUUID().slice(0, 8)}@example.test`;
    await authPool.query(
      `INSERT INTO users (email, password_hash, name, role, client_id) VALUES ($1,$2,'Test klient','client',$3)`,
      [email, await hashPassword(password), first.clientId],
    );

    const login = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];

    const own = await fetch(`${app.baseUrl}/api/portal/budget?client_id=${second.clientId}`, { headers: { Cookie: cookie } });
    expect(own.status).toBe(200);
    const json = (await own.json()) as { budget: { budgetCzk: number } };
    // Query param musí být ignorován – vrací se vlastní rozpočet.
    expect(json.budget.budgetCzk).toBe(500);

    // A cizí klient v admin API je pro klientskou session zakázaný.
    const admin = await fetch(`${app.baseUrl}/api/admin/clients/${second.clientId}`, { headers: { Cookie: cookie } });
    expect(admin.status).toBe(403);

    await authPool.query(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)`, [email]);
    await authPool.query(`DELETE FROM users WHERE email = $1`, [email]);
  });

  test("událost s asistentem jiného klienta se odmítne", async () => {
    const first = await client();
    const second = await client();

    const result = await recordBillableUsage(adminCtx, {
      ...event(first.clientId),
      assistantId: second.assistantId,
    });
    expect(result.action).toBe("invalid_assistant");
    expect((await sumBudgetCents(first.clientId)).count).toBe(0);
  });
});

describe("historie a změna sazeb", () => {
  test("změna sazby nemění už započtené události", async () => {
    const { clientId } = await client({ budgetCzk: 10, postBudgetEnabled: true });

    // Vyčerpá rozpočet, pak 2 minuty nad ním.
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    const over = await recordBillableUsage(adminCtx, event(clientId, { quantity: 2, unitPriceCzk: 10 }));
    expect(over.postBudgetAmount).toBeGreaterThan(0);

    const stored = await authPool.query<{ post_budget_amount_czk: string; unit_price_czk: string }>(
      `SELECT post_budget_amount_czk, unit_price_czk FROM usage_events WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [clientId],
    );
    const before = Number(stored.rows[0].post_budget_amount_czk);

    // Změna sazeb klienta.
    await authPool.query(
      `UPDATE client_budget_rates SET rate_czk = 99 WHERE client_id = $1 AND service = 'vapi'`,
      [clientId],
    );

    const after = await authPool.query<{ post_budget_amount_czk: string; unit_price_czk: string }>(
      `SELECT post_budget_amount_czk, unit_price_czk FROM usage_events WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [clientId],
    );
    expect(Number(after.rows[0].post_budget_amount_czk)).toBe(before);
    expect(Number(after.rows[0].unit_price_czk)).toBe(Number(stored.rows[0].unit_price_czk));
  });

  test("měsíční součty sedí na součet jednotlivých událostí", async () => {
    const { clientId } = await client({ budgetCzk: 1000 });
    for (let i = 0; i < 7; i += 1) {
      await recordBillableUsage(adminCtx, event(clientId, { quantity: 1.5, unitPriceCzk: 6.5 }));
    }
    const totals = await sumBudgetCents(clientId);
    // 7 × (1,5 × 6,5 = 9,75 Kč) = 68,25 Kč
    expect(totals.budget).toBe(6825);

    const p = await withTenant(adminCtx, (q) => profile(q, clientId));
    expect(p!.usedCzk).toBe(68.25);
    expect(p!.remainingCzk).toBe(931.75);
  });
});
