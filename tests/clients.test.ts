/**
 * Zakládání klienta s rozpočtem.
 *
 * Ověřuje skutečný HTTP endpoint proti izolované databázi – validaci,
 * dědění globálních výchozích hodnot, přepisy sazeb, atomicitu a to, že se
 * nový klient okamžitě chová podle rozpočtu.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";
import { recordBillableUsage, budgetProfile } from "../server/budget";
import { withTenant } from "../server/db";
import type { TenantContext } from "../server/db";

let app: TestServer;
let adminCtx: TenantContext;
const createdClients: string[] = [];

beforeAll(async () => {
  app = await startTestServer();
  adminCtx = { userId: app.adminId, role: "admin", clientId: null };
});

afterEach(async () => {
  while (createdClients.length) {
    const id = createdClients.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1 AND role = 'client'`, [id]);
    await cleanupClient(id);
  }
});

afterAll(async () => {
  await app.close();
});

/** Validní tělo formuláře; testy přidávají jen to, co ověřují. */
function clientBody(overrides: Record<string, unknown> = {}) {
  const suffix = randomUUID().slice(0, 8);
  return {
    company_name: `Testovací klient ${suffix}`,
    contact_name: "Testovací kontakt",
    email: `onboard-${suffix}@example.test`,
    phone: "+420777123456",
    ico: "12345678",
    street: "Testovací 12",
    city: "Praha",
    zip: "11000",
    password: "TestHeslo123!",
    ...overrides,
  };
}

async function post(path: string, body: unknown) {
  const response = await fetch(`${app.baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: app.cookie },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function patch(path: string, body: unknown) {
  const response = await fetch(`${app.baseUrl}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: app.cookie },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function get(path: string) {
  const response = await fetch(`${app.baseUrl}${path}`, { headers: { Cookie: app.cookie } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Založí klienta a zapamatuje si ho pro úklid. */
async function createClient(overrides: Record<string, unknown> = {}) {
  const result = await post("/api/admin/clients", clientBody(overrides));
  const id = (result.body.client as { id?: string } | undefined)?.id;
  if (id) createdClients.push(id);
  return { ...result, id };
}

async function clientBudgetRow(clientId: string) {
  const { rows } = await authPool.query<{ monthly_budget_czk: string; post_budget_enabled: boolean }>(
    `SELECT monthly_budget_czk, post_budget_enabled FROM clients WHERE id = $1`,
    [clientId],
  );
  return rows[0];
}

async function storedRates(clientId: string) {
  const { rows } = await authPool.query<{ service: string; rate_czk: string; source: string }>(
    `SELECT service, rate_czk, source FROM client_budget_rates WHERE client_id = $1 ORDER BY service`,
    [clientId],
  );
  return Object.fromEntries(rows.map((row) => [row.service, { rate: Number(row.rate_czk), source: row.source }]));
}

async function setGlobalDefaults(monthlyBudgetCzk: number, postBudgetEnabled: boolean) {
  const result = await patch("/api/admin/budget-defaults", {
    monthly_budget_czk: monthlyBudgetCzk,
    post_budget_enabled: postBudgetEnabled,
  });
  expect(result.status).toBe(200);
}

const usage = (clientId: string, overrides: Record<string, unknown> = {}) => ({
  clientId,
  service: "vapi" as const,
  eventType: "call",
  quantity: 1,
  unit: "minute",
  occurredAt: new Date().toISOString(),
  externalId: `onboard-${randomUUID()}`,
  unitPriceCzk: 10,
  costCzk: 4,
  ...overrides,
});

describe("vytvoření klienta – rozpočet a sazby", () => {
  test("bez zadaného rozpočtu převezme globální výchozí hodnoty", async () => {
    await setGlobalDefaults(750, true);

    const created = await createClient({ monthly_budget_czk: undefined, post_budget_enabled: undefined });
    expect(created.status).toBe(201);

    const budget = created.body.budget as Record<string, unknown>;
    expect(budget.budgetCzk).toBe(750);
    expect(budget.postBudgetEnabled).toBe(true);
    expect((created.body.inherited as Record<string, unknown>).monthlyBudgetCzk).toBe(true);

    const row = await clientBudgetRow(created.id!);
    expect(Number(row.monthly_budget_czk)).toBe(750);
    expect(row.post_budget_enabled).toBe(true);
  });

  test("explicitní rozpočet přebije výchozí hodnotu a zůstane uložený", async () => {
    await setGlobalDefaults(750, false);

    const created = await createClient({ monthly_budget_czk: 2400, post_budget_enabled: true });
    expect(created.status).toBe(201);

    const budget = created.body.budget as Record<string, unknown>;
    expect(budget.budgetCzk).toBe(2400);
    expect(budget.postBudgetEnabled).toBe(true);
    expect((created.body.inherited as Record<string, unknown>).monthlyBudgetCzk).toBe(false);

    const row = await clientBudgetRow(created.id!);
    expect(Number(row.monthly_budget_czk)).toBe(2400);
    expect(row.post_budget_enabled).toBe(true);
  });

  test("částečný přepis: rozpočet vlastní, režim převzatý z výchozích hodnot", async () => {
    await setGlobalDefaults(300, true);

    const created = await createClient({ monthly_budget_czk: 900 });
    expect(created.status).toBe(201);

    const inherited = created.body.inherited as Record<string, unknown>;
    expect(inherited.monthlyBudgetCzk).toBe(false);
    expect(inherited.postBudgetEnabled).toBe(true);

    const budget = created.body.budget as Record<string, unknown>;
    expect(budget.budgetCzk).toBe(900);
    expect(budget.postBudgetEnabled).toBe(true);
  });

  test("post-budget vypnutý se uloží i při zapnutém globálním výchozím stavu", async () => {
    await setGlobalDefaults(500, true);
    const created = await createClient({ post_budget_enabled: false });
    expect(created.status).toBe(201);
    expect((created.body.budget as Record<string, unknown>).postBudgetEnabled).toBe(false);
    expect((await clientBudgetRow(created.id!)).post_budget_enabled).toBe(false);
  });

  test("vlastní sazby se uloží pro klienta a ostatní zůstanou převzaté", async () => {
    await setGlobalDefaults(1000, true);

    const created = await createClient({ rates: { vapi: 9.25, sms: 2.4 } });
    expect(created.status).toBe(201);

    const rates = await storedRates(created.id!);
    expect(rates.vapi.rate).toBe(9.25);
    expect(rates.vapi.source).toBe("override");
    expect(rates.sms.rate).toBe(2.4);
    expect(rates.sms.source).toBe("override");
    // Nezadaná služba si bere globální sazbu, ale jako snapshot.
    expect(rates.email.source).toBe("global");

    const inherited = created.body.inherited as { rates: string[] };
    expect(inherited.rates).not.toContain("vapi");
    expect(inherited.rates).toContain("email");
  });

  test("sazba shodná s globální se neoznačí jako přepis", async () => {
    await setGlobalDefaults(1000, true);
    const globals = await get("/api/admin/budget-defaults");
    const vapi = (globals.body.rates as { service: string; rateCzk: number }[]).find((r) => r.service === "vapi")!;

    const created = await createClient({ rates: { vapi: vapi.rateCzk } });
    expect(created.status).toBe(201);
    expect((await storedRates(created.id!)).vapi.source).toBe("global");
  });

  test("změna globální sazby nezmění cenu existujícího klienta", async () => {
    await setGlobalDefaults(1000, true);
    const created = await createClient();

    const before = await storedRates(created.id!);
    const original = (await get("/api/admin/budget-defaults")).body.rates as {
      service: string;
      rateCzk: number;
    }[];
    const originalVapi = original.find((r) => r.service === "vapi")!.rateCzk;

    try {
      const changed = await patch("/api/admin/budget-rates", {
        rates: [{ service: "vapi", rate_czk: 99 }],
      });
      expect(changed.status).toBe(200);

      // Globální sazba se změnila…
      const after = (await get("/api/admin/budget-defaults")).body.rates as { service: string; rateCzk: number }[];
      expect(after.find((r) => r.service === "vapi")!.rateCzk).toBe(99);
      // … ale klient má pořád svou zkopírovanou hodnotu.
      expect((await storedRates(created.id!)).vapi.rate).toBe(before.vapi.rate);
    } finally {
      await patch("/api/admin/budget-rates", { rates: [{ service: "vapi", rate_czk: originalVapi }] });
    }
  });

  test("nový klient okamžitě účtuje podle svých sazeb", async () => {
    await setGlobalDefaults(100, true);
    const created = await createClient({ monthly_budget_czk: 10, rates: { vapi: 20 } });

    // Vyčerpá rozpočet.
    await recordBillableUsage(adminCtx, usage(created.id!, { quantity: 1, unitPriceCzk: 10 }));
    // 2 minuty nad rozpočet × vlastní sazba 20 Kč = 40 Kč, ne 13 Kč z globální sazby.
    const over = await recordBillableUsage(adminCtx, usage(created.id!, { quantity: 2, unitPriceCzk: 10 }));
    expect(over.postBudgetAmount).toBe(40);
  });
});

describe("vytvoření klienta – validace", () => {
  test("záporný rozpočet se odmítne a nic se nezaloží", async () => {
    const before = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    const result = await createClient({ monthly_budget_czk: -1 });
    expect(result.status).toBe(400);
    expect(String(result.body.error)).toContain("záporný");
    expect(result.body.field).toBe("monthly_budget_czk");

    const after = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  test("nečíselný rozpočet se odmítne", async () => {
    const result = await createClient({ monthly_budget_czk: "hodně" });
    expect(result.status).toBe(400);
    expect(result.body.field).toBe("monthly_budget_czk");
  });

  test("rozpočet s více než dvěma desetinnými místy se odmítne", async () => {
    const result = await createClient({ monthly_budget_czk: 10.123 });
    expect(result.status).toBe(400);
    expect(String(result.body.error)).toContain("desetinná");
  });

  test("příliš vysoký rozpočet se odmítne", async () => {
    const result = await createClient({ monthly_budget_czk: 20_000_000 });
    expect(result.status).toBe(400);
  });

  test("záporná sazba se odmítne", async () => {
    const result = await createClient({ rates: { sms: -3 } });
    expect(result.status).toBe(400);
    expect(String(result.body.field)).toContain("sms");
  });

  test("neznámá služba v sazbách se odmítne", async () => {
    const result = await createClient({ rates: { fax: 5 } });
    expect(result.status).toBe(400);
  });

  test("neplatný režim post-budgetu se odmítne", async () => {
    const result = await createClient({ post_budget_enabled: "ano" });
    expect(result.status).toBe(400);
    expect(result.body.field).toBe("post_budget_enabled");
  });

  test("chybějící povinná pole se odmítnou srozumitelně", async () => {
    const result = await post("/api/admin/clients", { company_name: "", email: "neplatny" });
    expect(result.status).toBe(400);
    expect(typeof result.body.error).toBe("string");
  });

  test("duplicitní e-mail se odmítne bez částečného založení", async () => {
    const email = `dupe-${randomUUID().slice(0, 8)}@example.test`;
    const first = await createClient({ email });
    expect(first.status).toBe(201);

    const before = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    const second = await createClient({ email });
    expect(second.status).toBe(409);

    const after = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });
});

describe("vytvoření klienta – atomicita a izolace", () => {
  test("selhání uvnitř transakce nezanechá klienta, účet ani sazby", async () => {
    // Skutečná porucha uprostřed zápisu: dočasný trigger shodí INSERT sazeb.
    // Kdyby create-client neběžel v transakci, zůstal by klient a účet napůl.
    const email = `atomic-${randomUUID().slice(0, 8)}@example.test`;
    await authPool.query(`
      CREATE OR REPLACE FUNCTION test_fail_rate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.rate_czk = 4321.99 THEN
          RAISE EXCEPTION 'testovací porucha zápisu sazby';
        END IF;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS test_fail_rate ON client_budget_rates;
      CREATE TRIGGER test_fail_rate BEFORE INSERT ON client_budget_rates
        FOR EACH ROW EXECUTE FUNCTION test_fail_rate();
    `);

    try {
      const result = await createClient({ email, rates: { other: 4321.99 } });
      expect(result.status).toBe(500);

      const clients = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM clients WHERE email = $1`,
        [email],
      );
      const users = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM users WHERE email = $1`,
        [email],
      );
      const rates = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM client_budget_rates WHERE client_id IN (SELECT id FROM clients WHERE email = $1)`,
        [email],
      );
      expect(Number(clients.rows[0].count)).toBe(0);
      expect(Number(users.rows[0].count)).toBe(0);
      expect(Number(rates.rows[0].count)).toBe(0);
    } finally {
      await authPool.query(`DROP TRIGGER IF EXISTS test_fail_rate ON client_budget_rates`);
      await authPool.query(`DROP FUNCTION IF EXISTS test_fail_rate()`);
    }
  });

  test("zakládání klienta nezmění rozpočet existujícího klienta", async () => {
    await setGlobalDefaults(200, false);
    const existing = await createClient({ monthly_budget_czk: 1234 });

    await setGlobalDefaults(50_000, true);
    const second = await createClient();
    expect(second.status).toBe(201);

    const row = await clientBudgetRow(existing.id!);
    expect(Number(row.monthly_budget_czk)).toBe(1234);
    expect(row.post_budget_enabled).toBe(false);
  });

  test("vytvořený klient má profil rozpočtu a nulovou spotřebu", async () => {
    const created = await createClient({ monthly_budget_czk: 400 });
    const profile = await withTenant(adminCtx, (q) => budgetProfile(q, created.id!));
    expect(profile?.budgetCzk).toBe(400);
    expect(profile?.usedCzk).toBe(0);
    expect(profile?.remainingCzk).toBe(400);
  });

  test("detail klienta vrací sazby se zdrojem i výchozí nastavení", async () => {
    await setGlobalDefaults(600, true);
    const created = await createClient({ rates: { sms: 3.5 } });

    const detail = await get(`/api/admin/clients/${created.id}`);
    expect(detail.status).toBe(200);

    const rates = detail.body.rates as { service: string; rateCzk: number; source: string }[];
    expect(rates.find((r) => r.service === "sms")?.source).toBe("override");
    expect(rates.find((r) => r.service === "sms")?.rateCzk).toBe(3.5);
    expect(rates.find((r) => r.service === "vapi")?.source).toBe("global");

    const config = detail.body.budgetConfig as Record<string, unknown>;
    expect(config.monthlyBudgetCzk).toBe(600);
    expect(config.budgetInherited).toBe(true);
  });

  test("přepsání sazeb jednoho klienta nemění ostatní", async () => {
    const first = await createClient();
    const second = await createClient();
    const before = await storedRates(second.id!);

    const result = await patch(`/api/admin/clients/${first.id}/rates`, { rates: { vapi: 42 } });
    expect(result.status).toBe(200);

    expect((await storedRates(first.id!)).vapi.rate).toBe(42);
    expect((await storedRates(second.id!)).vapi.rate).toBe(before.vapi.rate);
  });

  test("neplatné přepsání sazeb se odmítne", async () => {
    const client = await createClient();
    const result = await patch(`/api/admin/clients/${client.id}/rates`, { rates: { vapi: -5 } });
    expect(result.status).toBe(400);
  });

  test("globální výchozí nastavení se ukládá a je auditované", async () => {
    await setGlobalDefaults(1234, true);
    const data = await get("/api/admin/budget-defaults");
    expect((data.body.defaults as Record<string, unknown>).monthlyBudgetCzk).toBe(1234);

    const audit = await authPool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE action = 'budget.defaults_updated' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(audit.rows[0]?.action).toBe("budget.defaults_updated");
  });

  test("prázdného klienta lze smazat přes API", async () => {
    const client = await createClient();
    const response = await fetch(`${app.baseUrl}/api/admin/clients/${client.id}`, {
      method: "DELETE",
      headers: { Cookie: app.cookie },
    });
    expect(response.status).toBe(200);

    const { rows } = await authPool.query(`SELECT 1 FROM clients WHERE id = $1`, [client.id]);
    expect(rows).toHaveLength(0);

    // Úklid už není potřeba – klient je pryč.
    const index = createdClients.indexOf(client.id!);
    if (index >= 0) createdClients.splice(index, 1);
  });
});
