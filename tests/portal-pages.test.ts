/**
 * Portál – rozpočet, asistenti a upozornění.
 *
 * Navazuje na `portal-security.test.ts` (ten drží finance a izolaci).
 * Tady jde o nové endpointy ze druhého kroku: `GET /budget` v UI,
 * `GET /assistants`, `GET /notifications` a `POST /notifications/read-all`.
 *
 * Stejná pravidla jako jinde: vlastní klienti, skutečné přihlášení přes
 * `/api/auth/login`, úklid po každém testu.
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

async function makeClient(options: { budgetCzk?: number; calls?: number; withAssistant?: boolean } = {}) {
  const created = await createTestClient({ ...options, password: PASSWORD });
  createdClients.push(created.clientId);
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: created.email, password: PASSWORD }),
  });
  if (response.status !== 200) throw new Error(`Přihlášení selhalo (${response.status}).`);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { ...created, cookie };
}

async function get(path: string, cookie: string) {
  const response = await fetch(`${app.baseUrl}/api/portal${path}`, { headers: { Cookie: cookie } });
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {}, raw };
}

async function post(path: string, cookie: string) {
  const response = await fetch(`${app.baseUrl}/api/portal${path}`, {
    method: "POST",
    headers: { Cookie: cookie },
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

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

async function recordUsage(clientId: string, assistantId: string | null, quantity: number) {
  await authPool.query(
    `INSERT INTO usage_events
       (client_id, assistant_id, service, event_type, quantity, unit, occurred_at,
        external_id, unit_price_czk, cost_czk, amount_czk, budget_amount_czk,
        post_budget_amount_czk, budget_period, data_origin)
     VALUES ($1,$2,'vapi','call',$3,'minute',now(),$4,6.5,2.25,$5,$5,0,
             to_char(now(),'YYYY-MM'),'production')`,
    [clientId, assistantId, quantity, `p2-${randomUUID()}`, quantity * 6.5],
  );
}

/* ---------------------------------- rozpočet -------------------------------- */

describe("rozpočet v portálu", () => {
  test("vrací rozpočet, čerpání, zbytek i procenta z vlastního účtu", async () => {
    const client = await makeClient({ budgetCzk: 1000 });
    await recordUsage(client.clientId, client.assistantId, 20); // 20 × 6.5 = 130

    const { status, body, raw } = await get("/budget", client.cookie);
    expect(status).toBe(200);

    const budget = body.budget as Record<string, number | boolean | string>;
    expect(budget.budgetCzk).toBe(1000);
    expect(budget.usedCzk).toBe(130);
    expect(budget.remainingCzk).toBe(870);
    expect(budget.percent).toBe(13);
    expect(budget.unlimited).toBe(false);
    expect(String(budget.period)).toMatch(/^\d{4}-\d{2}$/);

    // Historie obsahuje aktuální období a souhlasí s čerpáním.
    const history = body.history as { period: string; budgetCzk: number; totalCzk: number }[];
    expect(history.length).toBeGreaterThan(0);
    const current = history.find((row) => row.period === String(budget.period));
    expect(current?.budgetCzk).toBe(130);
    expect(current?.totalCzk).toBe(130);

    // Ani tady nesmí být náklad ani marže.
    const keys = allKeys(body);
    for (const forbidden of ["costCzk", "revenueCzk", "cost_czk", "revenue_czk", "margin"]) {
      expect(keys.has(forbidden)).toBe(false);
      expect(raw.includes(`"${forbidden}"`)).toBe(false);
    }
  });

  test("sazby patří klientovi a nesou příznak inherited/override", async () => {
    const client = await makeClient();
    await authPool.query(
      `INSERT INTO client_budget_rates (client_id, service, rate_czk, source)
       VALUES ($1,'vapi',12.5,'override')
       ON CONFLICT (client_id, service) DO UPDATE SET rate_czk = 12.5, source = 'override'`,
      [client.clientId],
    );

    const { body } = await get("/budget", client.cookie);
    const rates = body.rates as { service: string; rateCzk: number; source: string }[];
    const vapi = rates.find((r) => r.service === "vapi")!;
    expect(vapi.rateCzk).toBe(12.5);
    expect(vapi.source).toBe("override");
    // Ostatní služby zůstávají převzaté, ne přepsané.
    expect(rates.filter((r) => r.service !== "vapi").every((r) => r.source === "global")).toBe(true);
  });

  test("historie jde sečíst: do rozpočtu + nad rozpočet = celkem", async () => {
    // Regrese z vizuální kontroly: starší události (před zavedením rozpočtu)
    // mají budget_amount i post_budget nulové, ale amount_czk vyplněné.
    // Tabulka pak ukazovala „0 Kč do rozpočtu / — / 2 802,86 Kč“.
    const client = await makeClient({ budgetCzk: 1000 });
    // `budget_period` dopočítává trigger z `occurred_at`, takže datum určuje měsíc.
    for (const [month, day] of [["01", 15], ["02", 10]] as const) {
      // Starý styl: jen amount_czk, bez rozdělení na rozpočet.
      await authPool.query(
        `INSERT INTO usage_events
           (client_id, service, event_type, quantity, unit, occurred_at, external_id,
            unit_price_czk, cost_czk, amount_czk, budget_amount_czk,
            post_budget_amount_czk, data_origin)
         VALUES ($1,'vapi','call',10,'minute', $2::timestamptz, $3, 6.5, 2.25, 65, 0, 0, 'mock')`,
        [client.clientId, `2020-${month}-${day}T10:00:00Z`, `p2-old-${month}`],
      );
    }

    const { body } = await get("/budget", client.cookie);
    const history = body.history as { period: string; budgetCzk: number; postBudgetCzk: number; totalCzk: number }[];
    for (const row of history) {
      const sum = Math.round((row.budgetCzk + row.postBudgetCzk) * 100) / 100;
      expect(sum).toBe(Math.round(row.totalCzk * 100) / 100);
    }
    const old = history.find((row) => row.period === "2020-01")!;
    expect(old.totalCzk).toBe(65);
    expect(old.budgetCzk).toBe(65);
  });

  test("bez rozpočtu je unlimited a procenta nedávají smysl (0, ne NaN)", async () => {
    const client = await makeClient({ budgetCzk: 0 });
    const { status, body } = await get("/budget", client.cookie);
    expect(status).toBe(200);
    const budget = body.budget as Record<string, number | boolean>;
    expect(budget.unlimited).toBe(true);
    expect(budget.percent).toBe(0);
    expect(Number.isNaN(budget.percent)).toBe(false);
  });

  test("cizí klient má jiný rozpočet (data patří tenantovi)", async () => {
    const a = await makeClient({ budgetCzk: 500 });
    const b = await makeClient({ budgetCzk: 1500 });

    const [aRes, bRes] = await Promise.all([get("/budget", a.cookie), get("/budget", b.cookie)]);
    expect((aRes.body.budget as { budgetCzk: number }).budgetCzk).toBe(500);
    expect((bRes.body.budget as { budgetCzk: number }).budgetCzk).toBe(1500);

    // Historie musí odpovídat vlastnímu účtu, ne druhému klientovi.
    await recordUsage(b.clientId, b.assistantId, 10);
    const aAfter = await get("/budget", a.cookie);
    const aHistory = aAfter.body.history as { totalCzk: number }[];
    expect(aHistory.every((row) => row.totalCzk === 0)).toBe(true);
  });

  test("rozpočet je jen ke čtení – zápis skončí 404", async () => {
    const client = await makeClient({ budgetCzk: 800 });
    for (const method of ["PATCH", "POST", "PUT", "DELETE"]) {
      const response = await fetch(`${app.baseUrl}/api/portal/budget`, {
        method,
        headers: { "Content-Type": "application/json", Cookie: client.cookie },
        body: JSON.stringify({ monthly_budget_czk: 999999 }),
      });
      expect(response.status).toBe(404);
    }
    const after = await get("/budget", client.cookie);
    expect((after.body.budget as { budgetCzk: number }).budgetCzk).toBe(800);
  });
});

/* -------------------------------- asistenti --------------------------------- */

describe("seznam asistentů", () => {
  test("vrací jen veřejné údaje a vlastní asistenty", async () => {
    const client = await makeClient({ withAssistant: true });
    await authPool.query(
      `UPDATE assistants SET external_id = 'vapi-tajne', dashboard_url = 'https://x.test/y',
              config = '{"secret":true}'::jsonb
        WHERE id = $1`,
      [client.assistantId],
    );
    const { status, body, raw } = await get("/assistants", client.cookie);
    expect(status).toBe(200);

    const assistants = body.assistants as Record<string, unknown>[];
    expect(assistants).toHaveLength(1);
    expect(assistants[0].id).toBe(client.assistantId!);
    expect(assistants[0].name).toContain("Test asistent");
    // Minuty se berou z délky hovorů, ne z usage_events (viz níže).
    expect(assistants[0].minutes).toBe(0);

    const keys = allKeys(body);
    for (const forbidden of ["external_id", "dashboard_url", "config", "client_id"]) {
      expect(keys.has(forbidden)).toBe(false);
      expect(raw.includes(`"${forbidden}"`)).toBe(false);
    }
    expect(raw.includes("vapi-tajne")).toBe(false);
  });

  test("minuty odpovídají skutečným hovorům, i když chybí usage_events", async () => {
    // Regrese z vizuální kontroly: stránka hlásila „0 min“ vedle 48 hovorů,
    // protože sčítala jen usage_events od webhooku. Minuty musí vycházet
    // z délky hovorů, které portál stejně zobrazuje.
    const client = await makeClient({ calls: 4 });

    const { status, body } = await get("/assistants", client.cookie);
    expect(status).toBe(200);

    const assistant = (body.assistants as { calls: number; minutes: number }[])[0];
    expect(assistant.calls).toBe(4);
    // helpers zakládají hovory po 150 s → 4 × 2,5 min = 10 min.
    expect(assistant.minutes).toBe(10);

    // Součet minut nikdy nesmí být nula, když existují hovory.
    expect(assistant.calls > 0 && assistant.minutes === 0).toBe(false);
  });

  test("klient nevidí asistenty druhého klienta", async () => {
    const a = await makeClient();
    const b = await makeClient();

    const { body } = await get("/assistants", a.cookie);
    const ids = (body.assistants as { id: string }[]).map((x) => x.id);
    expect(ids).toContain(a.assistantId!);
    expect(ids).not.toContain(b.assistantId!);
  });

  test("stránka asistentů je jen ke čtení", async () => {
    const client = await makeClient();
    const response = await fetch(`${app.baseUrl}/api/portal/assistants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: client.cookie },
      body: JSON.stringify({ name: "Nový", phone_number: "+420777000111", external_id: "vapi-x" }),
    });
    expect([404, 405]).toContain(response.status);

    const still = await get("/assistants", client.cookie);
    expect((still.body.assistants as unknown[]).length).toBe(1);
  });
});

/* -------------------------------- upozornění -------------------------------- */

describe("upozornění", () => {
  async function seedNotification(clientId: string, title: string, read = false) {
    const { rows } = await authPool.query<{ id: string }>(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body, read_at)
       VALUES ('client', $1, 'invoice', 'info', $2, 'Tělo upozornění', $3)
       RETURNING id`,
      [clientId, title, read ? new Date().toISOString() : null],
    );
    return rows[0].id;
  }

  test("seznam vrací jen vlastní a počítá nepřečtená", async () => {
    const a = await makeClient();
    const b = await makeClient();
    await seedNotification(a.clientId, "A nové");
    await seedNotification(a.clientId, "A přečtené", true);
    await seedNotification(b.clientId, "B cizí");

    const { status, body } = await get("/notifications", a.cookie);
    expect(status).toBe(200);
    const titles = (body.notifications as { title: string }[]).map((n) => n.title);
    expect(titles).toHaveLength(2);
    expect(titles).toContain("A nové");
    expect(titles).toContain("A přečtené");
    expect(titles).not.toContain("B cizí");
    expect(body.total).toBe(2);
    expect(body.unread).toBe(1);
  });

  test("filtr unread=1 vrátí jen nepřečtená", async () => {
    const client = await makeClient();
    await seedNotification(client.clientId, "Nepřečtené");
    await seedNotification(client.clientId, "Přečtené", true);

    const { body } = await get("/notifications?unread=1", client.cookie);
    const titles = (body.notifications as { title: string }[]).map((n) => n.title);
    expect(titles).toEqual(["Nepřečtené"]);
    expect(body.unread).toBe(1);
    expect(body.total).toBe(2);
  });

  test("neplatný limit vrátí 400, ne 500", async () => {
    const client = await makeClient();
    for (const limit of ["abc", "0", "-5", "1.5", "101"]) {
      const { status, body } = await get(`/notifications?limit=${encodeURIComponent(limit)}`, client.cookie);
      expect(status).toBe(400);
      expect(body.field).toBe("limit");
    }
    const ok = await get("/notifications?limit=10", client.cookie);
    expect(ok.status).toBe(200);
  });

  test("označit vše jako přečtené se dotkne jen vlastních", async () => {
    const a = await makeClient();
    const b = await makeClient();
    await seedNotification(a.clientId, "A1");
    await seedNotification(a.clientId, "A2");
    const bId = await seedNotification(b.clientId, "B1");

    const result = await post("/notifications/read-all", a.cookie);
    expect(result.status).toBe(200);
    expect(result.body.marked).toBe(2);

    const aAfter = await get("/notifications", a.cookie);
    expect(aAfter.body.unread).toBe(0);

    // B má pořád nepřečtené – hromadná akce nesmí přetéct přes tenanta.
    const bAfter = await get("/notifications", b.cookie);
    expect(bAfter.body.unread).toBe(1);
    const row = await authPool.query<{ read_at: string | null }>(
      `SELECT read_at FROM notifications WHERE id = $1`,
      [bId],
    );
    expect(row.rows[0].read_at).toBeNull();
  });

  test("označení cizího upozornění je 404 a nic nezmění", async () => {
    const a = await makeClient();
    const b = await makeClient();
    const bId = await seedNotification(b.clientId, "B tajné");

    const result = await post(`/notifications/${bId}/read`, a.cookie);
    expect(result.status).toBe(404);

    const row = await authPool.query<{ read_at: string | null }>(
      `SELECT read_at FROM notifications WHERE id = $1`,
      [bId],
    );
    expect(row.rows[0].read_at).toBeNull();
  });

  test("upozornění pro admina se klientovi nezobrazí", async () => {
    const client = await makeClient();
    await authPool.query(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body)
       VALUES ('admin', $1, 'credit', 'critical', 'Interní', 'tajné')`,
      [client.clientId],
    );
    const { body } = await get("/notifications", client.cookie);
    expect(body.total).toBe(0);
  });
});

/* ------------------------------ přístupová práva ---------------------------- */

describe("přístup k novým endpointům", () => {
  test("nepřihlášený 401, admin session 403", async () => {
    for (const path of ["/assistants", "/notifications", "/budget"]) {
      const anon = await fetch(`${app.baseUrl}/api/portal${path}`);
      expect(anon.status).toBe(401);

      const asAdmin = await fetch(`${app.baseUrl}/api/portal${path}`, {
        headers: { Cookie: app.cookie },
      });
      expect(asAdmin.status).toBe(403);
    }
  });
});
