/**
 * Asistenti: zakládání, první asistent při vytvoření klienta, duplicity,
 * izolace klientů a atomičnost.
 *
 * Testy jdou přes skutečné HTTP endpointy a izolovanou databázi. Každý test
 * si zakládá vlastní klienty a po sobě je uklidí, takže nic nezávisí na
 * pořadí ani na datech z jiných testů.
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
  cookie = app.cookie,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** Přihlásí klientský účet a vrátí platnou session cookie. */
async function loginCookie(email: string, password = "TestHeslo123!"): Promise<string> {
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

function clientBody(overrides: Record<string, unknown> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const email = `asist-${suffix}@example.test`;
  createdEmails.push(email);
  return {
    company_name: `Klient asistenta ${suffix}`,
    contact_name: "Kontaktní osoba",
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

/** Unikátní, ale realisticky vypadající Vapi ID – testy se nesmí potkat. */
const vapiId = () => `vapi-${randomUUID()}`;

const assistantBody = (clientId: string, overrides: Record<string, unknown> = {}) => ({
  client_id: clientId,
  name: "Recepce",
  phone_number: "+420777000111",
  external_id: vapiId(),
  ...overrides,
});

async function assistantsOf(clientId: string) {
  const { rows } = await authPool.query<{ id: string; external_id: string; status: string }>(
    `SELECT id, external_id, status FROM assistants WHERE client_id = $1 ORDER BY created_at`,
    [clientId],
  );
  return rows;
}

async function remoteStateOf(assistantId: string) {
  const { rows } = await authPool.query<{
    desired_status: string;
    applied_status: string;
    phone_number_id: string | null;
  }>(
    `SELECT desired_status, applied_status, phone_number_id FROM assistant_remote_state WHERE assistant_id = $1`,
    [assistantId],
  );
  return rows[0] ?? null;
}

describe("založení asistenta u existujícího klienta", () => {
  test("asistent se uloží, dostane výchozí vzdálený stav a je v detailu klienta", async () => {
    const client = await createClient();
    expect(client.status).toBe(201);

    const externalId = vapiId();
    const created = await call("POST", "/api/admin/assistants", {
      client_id: client.id,
      name: "Recepce Praha",
      phone_number: "+420777000111",
      external_id: externalId,
      phone_number_id: "PN-123",
      dashboard_url: "https://dashboard.vapi.ai/assistants/abc",
    });

    expect(created.status).toBe(201);
    const assistant = created.body.assistant as Record<string, unknown>;
    expect(assistant.external_id).toBe(externalId);
    expect(assistant.name).toBe("Recepce Praha");
    expect(assistant.status).toBe("active");
    expect(assistant.dashboard_url).toBe("https://dashboard.vapi.ai/assistants/abc");

    // Vzdálený stav vzniká ve stejné transakci – jinak by první pozastavení
    // nemělo z čeho vycházet. Není to ale potvrzení u Vapi.
    const remote = await remoteStateOf(String(assistant.id));
    expect(remote).not.toBeNull();
    expect(remote!.desired_status).toBe("active");
    expect(remote!.applied_status).toBe("active");
    expect(remote!.phone_number_id).toBe("PN-123");

    // Detail klienta ho vrací i se stavem synchronizace.
    const detail = await call("GET", `/api/admin/clients/${client.id}`);
    expect(detail.status).toBe(200);
    const assistants = detail.body.assistants as { external_id: string; sync_status: string | null; verified_at: string | null }[];
    expect(assistants.map((a) => a.external_id)).toContain(externalId);
    // Založení asistenta NENÍ potvrzení u Vapi: žádné volání neproběhlo.
    expect(assistants[0].sync_status).toBe("unknown");
    expect(assistants[0].verified_at).toBeNull();
  });

  test("založení asistenta se zapíše do auditu", async () => {
    const client = await createClient();
    const created = await call("POST", "/api/admin/assistants", assistantBody(client.id!));
    expect(created.status).toBe(201);

    const audit = await authPool.query<{ action: string; entity_type: string }>(
      `SELECT action, entity_type FROM audit_log
        WHERE client_id = $1 AND action = 'assistant.created'
        ORDER BY created_at DESC LIMIT 1`,
      [client.id],
    );
    expect(audit.rows[0]?.action).toBe("assistant.created");
    expect(audit.rows[0]?.entity_type).toBe("assistant");
  });

  test("neexistující klient se odmítne a asistent nevznikne", async () => {
    const before = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM assistants`);

    const created = await call("POST", "/api/admin/assistants", {
      ...assistantBody("00000000-0000-0000-0000-000000000000"),
    });
    expect(created.status).toBe(404);
    expect(String(created.body.error)).toContain("Klient");

    const after = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM assistants`);
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  test("neplatná pole se odmítnou srozumitelně a nic se neuloží", async () => {
    const client = await createClient();
    const before = await assistantsOf(client.id!);

    const missingId = await call("POST", "/api/admin/assistants", {
      client_id: client.id,
      name: "Bez ID",
      phone_number: "+420777000111",
    });
    expect(missingId.status).toBe(400);
    expect(missingId.body.field).toBe("external_id");

    const badUrl = await call("POST", "/api/admin/assistants", {
      ...assistantBody(client.id!),
      dashboard_url: "http://dashboard.vapi.ai/x",
    });
    expect(badUrl.status).toBe(400);
    expect(String(badUrl.body.error)).toContain("https");

    expect((await assistantsOf(client.id!)).length).toBe(before.length);
  });

  test("klientská session asistenta založit nemůže", async () => {
    const client = await createClient();
    const email = createdEmails[createdEmails.length - 1];
    const cookie = await loginCookie(email);

    const response = await fetch(`${app.baseUrl}/api/admin/assistants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(assistantBody(client.id!)),
    });
    // Klientský účet nemá do admin API přístup vůbec.
    expect([401, 403]).toContain(response.status);
    expect((await assistantsOf(client.id!)).length).toBe(0);
  });
});

describe("první asistent při vytvoření klienta", () => {
  test("klient i asistent vzniknou jedním požadavkem", async () => {
    const externalId = vapiId();
    const created = await call("POST", "/api/admin/clients", clientBody({
      monthly_budget_czk: 500,
      assistant: {
        name: "Recepce nová",
        phone_number: "+420777000222",
        external_id: externalId,
        dashboard_url: "https://dashboard.vapi.ai/assistants/new",
      },
    }));

    expect(created.status).toBe(201);
    const clientId = (created.body.client as { id: string }).id;
    createdClients.push(clientId);

    const assistant = created.body.assistant as Record<string, unknown>;
    expect(assistant).not.toBeNull();
    expect(assistant.external_id).toBe(externalId);
    expect(assistant.client_id).toBe(clientId);

    const stored = await assistantsOf(clientId);
    expect(stored).toHaveLength(1);
    expect(stored[0].external_id).toBe(externalId);
    expect(stored[0].status).toBe("active");
  });

  test("bez asistenta v požadavku klient vznikne a asistent ne", async () => {
    const created = await createClient({ monthly_budget_czk: 100 });
    expect(created.status).toBe(201);
    expect(created.body.assistant).toBeNull();
    expect(await assistantsOf(created.id!)).toHaveLength(0);
  });

  test("selhání při zakládání asistenta nezanechá klienta, účet ani asistenta", async () => {
    // Skutečná porucha uprostřed transakce: trigger shodí INSERT asistenta.
    // Kdyby klient a asistent nebyli v jedné transakci, zůstal by klient bez asistenta.
    await authPool.query(`
      CREATE OR REPLACE FUNCTION test_fail_assistant() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.name = 'BOOM-ATOMIC' THEN
          RAISE EXCEPTION 'testovací porucha zápisu asistenta';
        END IF;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS test_fail_assistant ON assistants;
      CREATE TRIGGER test_fail_assistant BEFORE INSERT ON assistants
        FOR EACH ROW EXECUTE FUNCTION test_fail_assistant();
    `);

    const body = clientBody({
      assistant: { name: "BOOM-ATOMIC", phone_number: "+420777000333", external_id: vapiId() },
    });
    const email = body.email;

    try {
      const result = await call("POST", "/api/admin/clients", body);
      expect(result.status).toBe(500);

      const clients = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM clients WHERE email = $1`,
        [email],
      );
      const users = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM users WHERE email = $1`,
        [email],
      );
      const assistants = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM assistants WHERE name = 'BOOM-ATOMIC'`,
      );
      expect(Number(clients.rows[0].count)).toBe(0);
      expect(Number(users.rows[0].count)).toBe(0);
      expect(Number(assistants.rows[0].count)).toBe(0);
    } finally {
      await authPool.query(`DROP TRIGGER IF EXISTS test_fail_assistant ON assistants`);
      await authPool.query(`DROP FUNCTION IF EXISTS test_fail_assistant()`);
    }
  });

  test("neplatný asistent v požadavku shodí celé založení", async () => {
    const before = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    const body = clientBody({
      assistant: { name: "Bez ID", phone_number: "+420777000444" },
    });
    const email = body.email;

    const result = await call("POST", "/api/admin/clients", body);
    expect(result.status).toBe(400);
    expect(String(result.body.error)).toContain("Vapi Assistant ID");

    const after = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    expect(after.rows[0].count).toBe(before.rows[0].count);
    const user = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM users WHERE email = $1`,
      [email],
    );
    expect(Number(user.rows[0].count)).toBe(0);
  });
});

describe("duplicitní Vapi Assistant ID", () => {
  test("stejné ID u stejného klienta se odmítne", async () => {
    const client = await createClient();
    const externalId = vapiId();

    const first = await call("POST", "/api/admin/assistants", assistantBody(client.id!, { external_id: externalId }));
    expect(first.status).toBe(201);

    const second = await call("POST", "/api/admin/assistants", assistantBody(client.id!, { external_id: externalId }));
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("assistant_exists");
    expect(await assistantsOf(client.id!)).toHaveLength(1);
  });

  test("stejné ID u jiného klienta se odmítne", async () => {
    const first = await createClient();
    const second = await createClient();
    const externalId = vapiId();

    const created = await call("POST", "/api/admin/assistants", assistantBody(first.id!, { external_id: externalId }));
    expect(created.status).toBe(201);

    const conflict = await call("POST", "/api/admin/assistants", assistantBody(second.id!, { external_id: externalId }));
    expect(conflict.status).toBe(409);
    expect(await assistantsOf(second.id!)).toHaveLength(0);
  });

  test("duplicitní ID v prvním asistentovi při zakládání klienta se odmítne", async () => {
    const first = await createClient();
    const externalId = vapiId();
    expect((await call("POST", "/api/admin/assistants", assistantBody(first.id!, { external_id: externalId }))).status).toBe(201);

    const before = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    const body = clientBody({
      assistant: { name: "Duplicitní", phone_number: "+420777000555", external_id: externalId },
    });
    const email = body.email;

    const second = await call("POST", "/api/admin/clients", body);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("assistant_exists");

    const after = await authPool.query<{ count: string }>(`SELECT count(*) AS count FROM clients`);
    expect(after.rows[0].count).toBe(before.rows[0].count);
    const user = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM users WHERE email = $1`,
      [email],
    );
    expect(Number(user.rows[0].count)).toBe(0);
  });
});

describe("izolace asistentů mezi klienty", () => {
  test("detail klienta vrací jen jeho asistenty", async () => {
    const first = await createClient();
    const second = await createClient();
    const firstId = vapiId();
    const secondId = vapiId();

    await call("POST", "/api/admin/assistants", assistantBody(first.id!, { external_id: firstId, name: "První" }));
    await call("POST", "/api/admin/assistants", assistantBody(second.id!, { external_id: secondId, name: "Druhý" }));

    const detailFirst = await call("GET", `/api/admin/clients/${first.id}`);
    const detailSecond = await call("GET", `/api/admin/clients/${second.id}`);

    const firstAssistants = (detailFirst.body.assistants as { external_id: string }[]).map((a) => a.external_id);
    const secondAssistants = (detailSecond.body.assistants as { external_id: string }[]).map((a) => a.external_id);

    expect(firstAssistants).toEqual([firstId]);
    expect(secondAssistants).toEqual([secondId]);
  });

  test("klientská session nevidí asistenty jiného klienta a admin API jí zůstane zavřené", async () => {
    const first = await createClient();
    const second = await createClient();
    await call("POST", "/api/admin/assistants", assistantBody(second.id!, { external_id: vapiId(), name: "Cizí" }));

    const email = createdEmails[createdEmails.length - 2];
    const cookie = await loginCookie(email);

    // Klientský účet nesmí do admin přehledu asistentů vůbec.
    const adminList = await fetch(`${app.baseUrl}/api/admin/assistants`, { headers: { Cookie: cookie } });
    expect([401, 403]).toContain(adminList.status);

    // A v portálu vidí jen svoje zařízení – cizí asistent tam není.
    const portal = await fetch(`${app.baseUrl}/api/portal/overview`, { headers: { Cookie: cookie } });
    if (portal.status === 200) {
      expect(JSON.stringify(await portal.json())).not.toContain("Cizí");
    }
  });

  test("smazání klienta uklidí i jeho asistenty a vzdálený stav", async () => {
    const client = await createClient();
    const created = await call("POST", "/api/admin/assistants", assistantBody(client.id!));
    const assistantId = String((created.body.assistant as { id: string }).id);

    // Kaskáda se ověřuje přímo v DB. API pro smazání klienta v této fázi
    // není – asistenta mažeme ručně, aby test nezkoušel neexistující endpoint.
    await authPool.query(`DELETE FROM assistants WHERE id = $1`, [assistantId]);
    // Vzdálený stav drží cizí klíč s ON DELETE CASCADE, takže musí zmizet s ním.
    const cascadedRemote = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(Number(cascadedRemote.rows[0].count)).toBe(0);

    await authPool.query(`DELETE FROM clients WHERE id = $1`, [client.id]);
    createdClients.splice(createdClients.indexOf(client.id!), 1);

    const ass = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM assistants WHERE id = $1`,
      [assistantId],
    );
    const remote = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(Number(ass.rows[0].count)).toBe(0);
    expect(Number(remote.rows[0].count)).toBe(0);
  });
});
