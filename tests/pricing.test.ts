/**
 * Globální sazebník versus sazby klienta.
 *
 * Nejcitlivější pravidlo celé rozpočtové logiky: změna globální sazby nesmí
 * přepsat cenu dohodnutou s existujícím klientem, ale nový klient musí dostat
 * aktuální sazby. Testy ověřují obojí na skutečných datech v DB.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const createdClients: string[] = [];
const createdEmails: string[] = [];

beforeAll(async () => {
  app = await startTestServer();
});

afterEach(async () => {
  while (createdClients.length) {
    const id = createdClients.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await cleanupClient(id);
  }
  while (createdEmails.length) {
    const email = createdEmails.pop()!;
    await authPool.query(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)`, [email]);
    await authPool.query(`DELETE FROM users WHERE email = $1`, [email]);
  }
});

afterAll(async () => {
  await app.close();
});

async function call(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: app.cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function clientBody(overrides: Record<string, unknown> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const email = `cena-${suffix}@example.test`;
  createdEmails.push(email);
  return {
    company_name: `Cenový klient ${suffix}`,
    contact_name: "Kontakt",
    email,
    phone: "+420777123456",
    ico: "12345678",
    street: "Testovací 12",
    city: "Praha",
    zip: "11000",
    password: "TestHeslo123!",
    ...overrides,
  };
}

async function createClient(overrides: Record<string, unknown> = {}) {
  const result = await call("POST", "/api/admin/clients", clientBody(overrides));
  const id = (result.body.client as { id?: string } | undefined)?.id;
  if (id) createdClients.push(id);
  return { ...result, id };
}

/** Sazby, které má klient opravdu uložené (ne převzaté za běhu). */
async function storedRates(clientId: string) {
  const { rows } = await authPool.query<{ service: string; rate_czk: string; source: string }>(
    `SELECT service, rate_czk, source FROM client_budget_rates WHERE client_id = $1 ORDER BY service`,
    [clientId],
  );
  return Object.fromEntries(rows.map((row) => [row.service, { rate: Number(row.rate_czk), source: row.source }]));
}

async function globalRates() {
  const data = await call("GET", "/api/admin/budget-defaults");
  const rates = data.body.rates as { service: string; rateCzk: number }[];
  return Object.fromEntries(rates.map((rate) => [rate.service, rate.rateCzk]));
}

/** Nastaví globální sazbu a vrátí původní hodnotu pro úklid. */
async function setGlobalRate(service: string, rateCzk: number) {
  const before = (await globalRates())[service];
  const result = await call("PATCH", "/api/admin/budget-rates", { rates: [{ service, rate_czk: rateCzk }] });
  expect(result.status).toBe(200);
  return before;
}

describe("změna globální sazby", () => {
  test("nezmění sazbu existujícího klienta, ale nový klient dostane novou", async () => {
    const original = (await globalRates()).vapi;
    try {
      const existing = await createClient();
      const before = await storedRates(existing.id!);

      const newRate = original + 17;
      expect((await call("PATCH", "/api/admin/budget-rates", {
        rates: [{ service: "vapi", rate_czk: newRate }],
      })).status).toBe(200);

      // Existující klient: cena zůstala.
      expect((await storedRates(existing.id!)).vapi.rate).toBe(before.vapi.rate);

      // Nový klient: dostal novou globální sazbu.
      const fresh = await createClient();
      expect((await storedRates(fresh.id!)).vapi.rate).toBe(newRate);
    } finally {
      await call("PATCH", "/api/admin/budget-rates", { rates: [{ service: "vapi", rate_czk: original }] });
    }
  });

  test("nezmění vlastní přepis klienta, ani když je globální sazba jiná", async () => {
    const original = (await globalRates()).vapi;
    try {
      const client = await createClient({ rates: { vapi: 12.75 } });
      expect((await storedRates(client.id!)).vapi).toEqual({ rate: 12.75, source: "override" });

      await setGlobalRate("vapi", 88);

      const after = await storedRates(client.id!);
      expect(after.vapi.rate).toBe(12.75);
      expect(after.vapi.source).toBe("override");

      // A API to hlásí jako vlastní přepis, ne převzatou sazbu.
      const detail = await call("GET", `/api/admin/clients/${client.id}`);
      const rate = (detail.body.rates as { service: string; rateCzk: number; source: string }[])
        .find((r) => r.service === "vapi")!;
      expect(rate.rateCzk).toBe(12.75);
      expect(rate.source).toBe("override");
    } finally {
      await call("PATCH", "/api/admin/budget-rates", { rates: [{ service: "vapi", rate_czk: original }] });
    }
  });

  test("nezmění sazbu ostatních klientů navzájem", async () => {
    const original = (await globalRates()).sms;
    try {
      const first = await createClient({ rates: { sms: 1.5 } });
      const second = await createClient();
      const secondBefore = (await storedRates(second.id!)).sms.rate;

      await setGlobalRate("sms", 9.9);

      expect((await storedRates(first.id!)).sms.rate).toBe(1.5);
      expect((await storedRates(second.id!)).sms.rate).toBe(secondBefore);
    } finally {
      await call("PATCH", "/api/admin/budget-rates", { rates: [{ service: "sms", rate_czk: original }] });
    }
  });

  test("účtování nad rozpočet používá klientovu sazbu, ne globální", async () => {
    const original = (await globalRates()).vapi;
    try {
      const client = await createClient({ monthly_budget_czk: 10, post_budget_enabled: true, rates: { vapi: 20 } });

      // Změna globální sazby po založení nesmí ovlivnit účtování klienta.
      await setGlobalRate("vapi", 99);

      const { recordBillableUsage } = await import("../server/budget");
      const adminCtx = { userId: app.adminId, role: "admin" as const, clientId: null };
      const base = {
        clientId: client.id!,
        service: "vapi" as const,
        eventType: "call",
        unit: "minute",
        occurredAt: new Date().toISOString(),
        unitPriceCzk: 10,
        costCzk: 4,
      };
      // Vyčerpá rozpočet 10 Kč.
      await recordBillableUsage(adminCtx, { ...base, quantity: 1, externalId: `price-${randomUUID()}` });
      // 2 minuty nad rozpočet × 20 Kč (klientova sazba) = 40 Kč, ne 198 Kč.
      const over = await recordBillableUsage(adminCtx, { ...base, quantity: 2, externalId: `price-${randomUUID()}` });
      expect(over.postBudgetAmount).toBe(40);
    } finally {
      await call("PATCH", "/api/admin/budget-rates", { rates: [{ service: "vapi", rate_czk: original }] });
    }
  });

  test("neplatná sazba se odmítne a sazebník zůstane beze změny", async () => {
    const before = await globalRates();

    const negative = await call("PATCH", "/api/admin/budget-rates", { rates: [{ service: "vapi", rate_czk: -1 }] });
    expect(negative.status).toBe(400);

    const unknown = await call("PATCH", "/api/admin/budget-rates", { rates: [{ service: "fax", rate_czk: 5 }] });
    expect(unknown.status).toBe(400);

    expect(await globalRates()).toEqual(before);
  });

  test("změna výchozího rozpočtu nemění rozpočet existujícího klienta", async () => {
    const defaultsBefore = await call("GET", "/api/admin/budget-defaults");
    const defaults = defaultsBefore.body.defaults as { monthlyBudgetCzk: number; postBudgetEnabled: boolean };

    try {
      const client = await createClient({ monthly_budget_czk: 321 });
      await call("PATCH", "/api/admin/budget-defaults", { monthly_budget_czk: 9999, post_budget_enabled: true });

      const { rows } = await authPool.query<{ monthly_budget_czk: string }>(
        `SELECT monthly_budget_czk FROM clients WHERE id = $1`,
        [client.id],
      );
      expect(Number(rows[0].monthly_budget_czk)).toBe(321);

      const fresh = await createClient();
      const freshRow = await authPool.query<{ monthly_budget_czk: string }>(
        `SELECT monthly_budget_czk FROM clients WHERE id = $1`,
        [fresh.id],
      );
      expect(Number(freshRow.rows[0].monthly_budget_czk)).toBe(9999);
    } finally {
      await call("PATCH", "/api/admin/budget-defaults", {
        monthly_budget_czk: defaults.monthlyBudgetCzk,
        post_budget_enabled: defaults.postBudgetEnabled,
      });
    }
  });
});

describe("dědění a přepis sazeb", () => {
  test("klient bez vlastních sazeb má všechny označené jako převzaté", async () => {
    const client = await createClient();
    const rates = await storedRates(client.id!);
    expect(Object.values(rates).every((rate) => rate.source === "global")).toBe(true);
  });

  test("částečný přepis: jedna služba vlastní, ostatní převzaté", async () => {
    const client = await createClient({ rates: { whatsapp: 2.25 } });
    const rates = await storedRates(client.id!);

    expect(rates.whatsapp).toEqual({ rate: 2.25, source: "override" });
    expect(rates.vapi.source).toBe("global");
    expect(rates.sms.source).toBe("global");
  });

  test("přepsání sazby jednoho klienta nezmění druhého", async () => {
    const first = await createClient();
    const second = await createClient();
    const before = (await storedRates(second.id!)).email.rate;

    const result = await call("PATCH", `/api/admin/clients/${first.id}/rates`, { rates: { email: 7.5 } });
    expect(result.status).toBe(200);

    expect((await storedRates(first.id!)).email.rate).toBe(7.5);
    expect((await storedRates(second.id!)).email.rate).toBe(before);
  });
});
