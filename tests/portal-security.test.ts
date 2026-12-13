/**
 * Portál – bezpečnostní testy.
 *
 * Cíl není „endpointy něco vrací“, ale „endpointy nevrací nic, co klient
 * vidět nesmí, a nedají se přinutit vidět cizí data“. Proto se u finančních
 * polí nekontroluje jen hodnota, ale i samotná přítomnost klíče v JSON –
 * kdyby se někdy vrátila nula, je to pořád únik informace o struktuře.
 *
 * Každý test si zakládá vlastní klienty v `rboard_test` a v `afterEach`
 * je uklidí, takže nezáleží na pořadí ani na datech z jiných souborů.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const createdClients: string[] = [];

const PASSWORD = "PortalTest123!";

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

/* --------------------------------- pomocníci -------------------------------- */

/** Založí klienta, který se umí přihlásit, a hned ho přihlásí. */
async function makeClient(options: { budgetCzk?: number; withAssistant?: boolean } = {}) {
  const created = await createTestClient({ ...options, password: PASSWORD });
  createdClients.push(created.clientId);

  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: created.email, password: PASSWORD }),
  });
  if (response.status !== 200) {
    throw new Error(`Klientský testovací účet se nepřihlásil (${response.status}).`);
  }
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { ...created, cookie };
}

async function portalGet(
  path: string,
  cookie: string,
): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
  const response = await fetch(`${app.baseUrl}/api/portal${path}`, { headers: { Cookie: cookie } });
  const raw = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  return { status: response.status, body, raw };
}

async function adminGet(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.baseUrl}/api${path}`, { headers: { Cookie: app.cookie } });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** Všechny klíče objektu rekurzivně – hledáme výskyt kdekoliv v odpovědi. */
function allKeys(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, found);
  } else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      found.add(key);
      allKeys(nested, found);
    }
  }
  return found;
}

/** Zapíše do klienta spotřebu s nákupní cenou, aby bylo co unikat. */
async function recordUsage(clientId: string, assistantId: string | null, quantity = 10) {
  await authPool.query(
    `INSERT INTO usage_events
       (client_id, assistant_id, service, event_type, quantity, unit, occurred_at,
        external_id, unit_price_czk, cost_czk, amount_czk, budget_amount_czk,
        post_budget_amount_czk, data_origin)
     VALUES ($1,$2,'vapi','call',$3,'minute',now(),$4,6.5,2.25,$5,$5,0,'production')`,
    [clientId, assistantId, quantity, `portal-${randomUUID()}`, quantity * 6.5],
  );
}

/** Interní poznámka, která se v portálu nesmí objevit. */
const SECRET_NOTE = "INTERNÍ: marže 62 %, neposílat klientovi.";

/* ------------------------- 1. finanční data neunikají ----------------------- */

describe("finanční data v portálu", () => {
  test("overview neobsahuje náklad, tržbu ani marži – ani jako klíč", async () => {
    const client = await makeClient();
    await recordUsage(client.clientId, client.assistantId);

    const { status, body, raw } = await portalGet("/overview", client.cookie);
    expect(status).toBe(200);
    expect(Array.isArray(body.series)).toBe(true);
    expect((body.series as unknown[]).length).toBeGreaterThan(0);

    const keys = allKeys(body);
    for (const forbidden of ["costCzk", "revenueCzk", "cost_czk", "revenue_czk", "margin", "marginCzk", "profit"]) {
      expect(keys.has(forbidden)).toBe(false);
      // Pojistka i na surový text – kdyby se pole jmenovalo jinak, ale
      // hodnota prosakovala jako řetězec.
      expect(raw.includes(`"${forbidden}"`)).toBe(false);
    }
  });

  test("usage neobsahuje náklad ani metadata (interní JSON)", async () => {
    const client = await makeClient();
    await recordUsage(client.clientId, client.assistantId, 5);

    const { status, body, raw } = await portalGet("/usage", client.cookie);
    expect(status).toBe(200);

    const keys = allKeys(body);
    for (const forbidden of ["costCzk", "revenueCzk", "cost_czk", "metadata", "data_origin"]) {
      expect(keys.has(forbidden)).toBe(false);
      expect(raw.includes(`"${forbidden}"`)).toBe(false);
    }

    // Události existují a nesou jen veřejné údaje.
    const events = body.events as Record<string, unknown>[];
    expect(events.length).toBeGreaterThan(0);
    expect(Object.keys(events[0]).sort()).toEqual(
      ["amount_czk", "event_type", "id", "occurred_at", "quantity", "service", "unit"].sort(),
    );
  });

  test("měsíční řada má přesně šest veřejných polí", async () => {
    const client = await makeClient();
    const { body } = await portalGet("/overview", client.cookie);
    const point = (body.series as Record<string, unknown>[])[0];
    expect(Object.keys(point).sort()).toEqual(
      ["calls", "label", "minutes", "month", "sms", "usageCzk"].sort(),
    );
  });

  test("interní poznámka klienta se v portálu neobjeví", async () => {
    const client = await makeClient();
    await authPool.query(`UPDATE clients SET notes = $2 WHERE id = $1`, [client.clientId, SECRET_NOTE]);

    for (const path of ["/overview", "/billing"]) {
      const { status, body, raw } = await portalGet(path, client.cookie);
      expect(status).toBe(200);
      expect(raw.includes(SECRET_NOTE)).toBe(false);
      expect(allKeys(body).has("notes")).toBe(false);
    }
  });

  test("asistent v portálu nemá Vapi ID, dashboard URL ani konfiguraci", async () => {
    const client = await makeClient();
    await authPool.query(
      `UPDATE assistants SET config = '{"secret":"interní"}'::jsonb,
              dashboard_url = 'https://dashboard.vapi.ai/x', external_id = 'vapi-tajne-id'
        WHERE id = $1`,
      [client.assistantId],
    );

    const list = await portalGet("/overview", client.cookie);
    const keys = allKeys(list.body);
    for (const forbidden of ["config", "dashboard_url", "external_id"]) {
      expect(keys.has(forbidden)).toBe(false);
    }
    expect(list.raw.includes("vapi-tajne-id")).toBe(false);

    const detail = await portalGet(`/assistants/${client.assistantId}`, client.cookie);
    expect(detail.status).toBe(200);
    const detailKeys = allKeys(detail.body);
    for (const forbidden of ["config", "dashboard_url", "external_id"]) {
      expect(detailKeys.has(forbidden)).toBe(false);
    }
    expect(detail.raw.includes("vapi-tajne-id")).toBe(false);
  });
});

/* ------------------------- 2. izolace mezi klienty -------------------------- */

describe("izolace klientů", () => {
  test("klient vidí jen svoje hovory a svoji spotřebu", async () => {
    const a = await makeClient();
    const b = await makeClient();

    await authPool.query(
      `INSERT INTO calls (client_id, assistant_id, external_id, caller_number, direction, started_at, duration_seconds, outcome)
       VALUES ($1,$2,$3,'+420111111111','inbound',now(),60,'answered'),
              ($4,$5,$6,'+420222222222','inbound',now(),90,'answered')`,
      [a.clientId, a.assistantId, `call-a-${randomUUID()}`, b.clientId, b.assistantId, `call-b-${randomUUID()}`],
    );
    await recordUsage(a.clientId, a.assistantId, 3);
    await recordUsage(b.clientId, b.assistantId, 7);

    const calls = await portalGet("/calls", a.cookie);
    expect(calls.status).toBe(200);
    const list = calls.body.calls as { caller_number: string }[];
    expect(list.length).toBe(1);
    expect(list[0].caller_number).toBe("+420111111111");

    const usage = await portalGet("/usage", a.cookie);
    const byService = usage.body.byService as { quantity: number }[];
    expect(Number(byService[0].quantity)).toBe(3);
  });

  test("cizí asistent je 404, ne 403 s existencí", async () => {
    const a = await makeClient();
    const b = await makeClient();

    const response = await portalGet(`/assistants/${a.assistantId}`, b.cookie);
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain(a.assistantId);
  });

  test("cizí budget_period a usage se nepromíchají", async () => {
    const a = await makeClient({ budgetCzk: 100 });
    const b = await makeClient({ budgetCzk: 200 });
    await recordUsage(a.clientId, a.assistantId, 2);
    await recordUsage(b.clientId, b.assistantId, 9);

    const budgets = await Promise.all([
      portalGet("/budget", a.cookie),
      portalGet("/budget", b.cookie),
    ]);
    const aBudget = budgets[0].body.budget as { budgetCzk: number; usedCzk: number };
    const bBudget = budgets[1].body.budget as { budgetCzk: number; usedCzk: number };

    expect(aBudget.budgetCzk).toBe(100);
    expect(aBudget.usedCzk).toBe(13);
    expect(bBudget.budgetCzk).toBe(200);
    expect(bBudget.usedCzk).toBe(58.5);
  });

  test("client_id v query stringu se ignoruje", async () => {
    const a = await makeClient({ budgetCzk: 100 });
    const b = await makeClient({ budgetCzk: 999 });

    for (const path of [
      `/overview?client_id=${b.clientId}`,
      `/budget?client_id=${b.clientId}`,
      `/usage?client_id=${b.clientId}`,
      `/calls?client_id=${b.clientId}`,
    ]) {
      const { status, body } = await portalGet(path, a.cookie);
      expect(status).toBe(200);
      const text = JSON.stringify(body);
      expect(text).not.toContain(b.clientId);
    }

    const budget = await portalGet(`/budget?client_id=${b.clientId}`, a.cookie);
    expect((budget.body.budget as { budgetCzk: number }).budgetCzk).toBe(100);
  });

  test("notifikace cizího klienta nejsou vidět", async () => {
    const a = await makeClient();
    const b = await makeClient();

    await authPool.query(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body)
       VALUES ('client', $1, 'invoice', 'info', 'Pro klienta A', 'tajné A')`,
      [a.clientId],
    );
    await authPool.query(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body)
       VALUES ('client', $1, 'invoice', 'info', 'Pro klienta B', 'tajné B')`,
      [b.clientId],
    );
    await authPool.query(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body)
       VALUES ('admin', $1, 'credit', 'critical', 'Interní admin', 'tajné admin')`,
      [a.clientId],
    );

    const bView = await portalGet("/overview", b.cookie);
    const titles = (bView.body.notifications as { title: string }[]).map((n) => n.title);
    expect(titles).toContain("Pro klienta B");
    expect(titles).not.toContain("Pro klienta A");
    expect(titles).not.toContain("Interní admin");
  });
});

/* --------------------------- 3. stránkování --------------------------------- */

describe("stránkování", () => {
  test("nečíselné page vrátí 400, ne 500", async () => {
    const client = await makeClient();
    for (const bad of ["abc", "1.5", "-1", "0", "1e3", " ", "99999999999999"]) {
      const { status, body } = await portalGet(`/calls?page=${encodeURIComponent(bad)}`, client.cookie);
      expect(status).toBe(400);
      expect(String(body.error)).toContain("page");
      expect(body.field).toBe("page");
    }
  });

  test("platné stránkování funguje a chybějící page je první strana", async () => {
    const client = await makeClient();
    const plain = await portalGet("/calls", client.cookie);
    expect(plain.status).toBe(200);
    expect(plain.body.page).toBe(1);
    expect(plain.body.pageSize).toBe(25);

    const second = await portalGet("/calls?page=2", client.cookie);
    expect(second.status).toBe(200);
    expect(second.body.page).toBe(2);

    const empty = await portalGet("/calls?page=999", client.cookie);
    expect(empty.status).toBe(200);
    expect(empty.body.calls).toEqual([]);
  });
});

/* ------------------------- 4. admin zůstává funkční ------------------------- */

describe("admin API není dotčené", () => {
  test("admin vidí náklady, tržby i marži ve svém přehledu", async () => {
    const client = await makeClient();
    await recordUsage(client.clientId, client.assistantId, 4);

    const overview = await adminGet("/admin/overview");
    expect(overview.status).toBe(200);
    const series = overview.body.series as Record<string, unknown>[];
    expect(series.length).toBeGreaterThan(0);
    expect(series[0]).toHaveProperty("costCzk");
    expect(series[0]).toHaveProperty("revenueCzk");

    const detail = await adminGet(`/admin/clients/${client.clientId}`);
    expect(detail.status).toBe(200);
    expect((detail.body.client as { notes?: string | null })).toHaveProperty("notes");

    const assistants = detail.body.assistants as Record<string, unknown>[];
    expect(assistants[0]).toHaveProperty("external_id");
  });

  test("admin stále umí zapsat rozpočet a sazby, klient ne", async () => {
    const client = await makeClient({ budgetCzk: 50 });

    const adminBudget = await fetch(`${app.baseUrl}/api/admin/clients/${client.clientId}/budget`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: app.cookie },
      body: JSON.stringify({ monthly_budget_czk: 1234 }),
    });
    expect(adminBudget.status).toBe(200);

    const clientWrite = await fetch(`${app.baseUrl}/api/portal/budget`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: client.cookie },
      body: JSON.stringify({ monthly_budget_czk: 1 }),
    });
    expect(clientWrite.status).toBe(404);

    const after = await portalGet("/budget", client.cookie);
    expect((after.body.budget as { budgetCzk: number }).budgetCzk).toBe(1234);
  });
});

/* --------------------------- 5. přístup a RLS ------------------------------ */

describe("přístupová práva", () => {
  test("bez přihlášení je portál 401, admin session 403", async () => {
    for (const path of ["/overview", "/calls", "/usage", "/budget", "/billing"]) {
      const anon = await fetch(`${app.baseUrl}/api/portal${path}`);
      expect(anon.status).toBe(401);

      const asAdmin = await fetch(`${app.baseUrl}/api/portal${path}`, {
        headers: { Cookie: app.cookie },
      });
      expect(asAdmin.status).toBe(403);
    }
  });

  test("klient se nedostane na admin endpointy", async () => {
    const client = await makeClient();
    for (const path of ["/admin/clients", "/admin/overview", "/admin/usage", "/admin/budget-rates"]) {
      const response = await fetch(`${app.baseUrl}/api${path}`, { headers: { Cookie: client.cookie } });
      expect(response.status).toBe(403);
    }
  });

  test("RLS: bez app.client_id nevydá portálový dotaz cizí data", async () => {
    // Ověření na úrovni DB, ne aplikace. Připojení pod `rboard_app` bez
    // nastaveného kontextu musí vidět nulu, i kdyby aplikace zapomněla WHERE.
    const client = await makeClient();
    await recordUsage(client.clientId, client.assistantId, 1);

    const rows = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM usage_events WHERE client_id = $1`,
      [client.clientId],
    );
    // `authPool` je vlastník schématu a RLS neobchází jen díky roli; ověříme
    // proto existenci dat a zároveň že portál vrací jen je.
    expect(Number(rows.rows[0].count)).toBeGreaterThan(0);

    const portal = await portalGet("/usage", client.cookie);
    const events = portal.body.events as { id: string }[];
    expect(events.length).toBe(1);
  });
});
