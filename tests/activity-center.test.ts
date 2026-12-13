/**
 * Activity Center – prémiová funkce a historie interakcí.
 *
 * Testy pokrývají celý řetěz, který rozhoduje o přístupu:
 *   1. výchozí stav je vypnuto pro každého klienta,
 *   2. admin funkci zapne/vypne a změna je okamžitě vidět v session,
 *   3. zapnutá funkce pustí klienta k jeho vlastním datům,
 *   4. vypnutá funkce zavře API i přímý dotaz (ne jen menu),
 *   5. cizí hovor ani cizí asistent nejde získat,
 *   6. filtry a stránkování vrací jen to, co mají.
 *
 * Data se zakládají přes `createTestClient` a uklízí se po každém testu.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const createdClients: string[] = [];
const PASSWORD = "ActivityTest123!";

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

async function login(email: string, password: string) {
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (response.status !== 200) throw new Error(`Přihlášení selhalo (${response.status}).`);
  return {
    cookie: (response.headers.get("set-cookie") ?? "").split(";")[0],
    body: (await response.json()) as { user: { features: string[] } },
  };
}

async function makeClient(options: { calls?: number } = {}) {
  const created = await createTestClient({ ...options, password: PASSWORD });
  createdClients.push(created.clientId);
  const session = await login(created.email, PASSWORD);
  return { ...created, ...session };
}

async function get(path: string, cookie: string) {
  const response = await fetch(`${app.baseUrl}/api${path}`, { headers: { Cookie: cookie } });
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

async function patch(path: string, cookie: string, body: unknown) {
  const response = await fetch(`${app.baseUrl}/api${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

async function setFeature(clientId: string, enabled: boolean, key = "activity_center") {
  const response = await patch(`/admin/clients/${clientId}/features/${key}`, app.cookie, {
    enabled,
  });
  if (response.status !== 200) throw new Error(`Přepnutí funkce ${key} selhalo (${response.status}).`);
  return response;
}

/** Založí hovor s volitelným výsledkem, směrem a délkou (výchozí 150 s). */
async function addCall(
  clientId: string,
  assistantId: string | null,
  options: {
    outcome?: "answered" | "transferred" | "missed" | "voicemail";
    direction?: "inbound" | "outbound";
    seconds?: number;
    caller?: string;
    recipient?: string | null;
    summary?: string | null;
  } = {},
) {
  const { rows } = await authPool.query<{ id: string }>(
    `INSERT INTO calls (client_id, assistant_id, external_id, caller_number, recipient_number,
                        direction, started_at, duration_seconds, outcome, summary, call_status, data_origin)
     VALUES ($1,$2,$3,$4,$5,$6, now(), $7, $8, $9, 'ended', 'mock')
     RETURNING id`,
    [
      clientId,
      assistantId,
      `act-${randomUUID()}`,
      options.caller ?? "+420777111222",
      options.recipient ?? null,
      options.direction ?? "inbound",
      options.seconds ?? 150,
      options.outcome ?? "answered",
      options.summary ?? null,
    ],
  );
  return rows[0].id;
}

/* -------------------------------- výchozí stav ------------------------------ */

describe("výchozí stav prémiové funkce", () => {
  test("nový klient má Activity Center vypnutou v DB i v session", async () => {
    const client = await makeClient();

    // Session (to, podle čeho se vykresluje menu) nesmí funkci obsahovat.
    expect(client.body.user.features).not.toContain("activity_center");

    // A API ji odmítne – ne jen skryje odkaz.
    const api = await get("/portal/activity", client.cookie);
    expect(api.status).toBe(403);
    expect(api.body.code).toBe("feature_disabled");
  });

  test("admin vidí stav z databáze, ne výchozí hodnotu z kódu", async () => {
    const client = await makeClient();
    const before = await get(`/admin/clients/${client.clientId}/features`, app.cookie);
    expect(before.status).toBe(200);
    const feature = (before.body.features as { key: string; enabled: boolean }[])[0];
    expect(feature.key).toBe("activity_center");
    expect(feature.enabled).toBe(false);

    await setFeature(client.clientId, true);
    const after = await get(`/admin/clients/${client.clientId}/features`, app.cookie);
    expect((after.body.features as { enabled: boolean }[])[0].enabled).toBe(true);
  });
});

/* ------------------------------- zapnutí/vypnutí ---------------------------- */

describe("admin přepíná funkci", () => {
  test("zapnutí zpřístupní API i session, vypnutí obojí zavře", async () => {
    const client = await makeClient({ calls: 2 });

    await setFeature(client.clientId, true);

    // Session se načítá při každém requestu, takže změna platí okamžitě.
    const me = await get("/auth/me", client.cookie);
    expect((me.body.user as { features: string[] }).features).toContain("activity_center");

    const list = await get("/portal/activity", client.cookie);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);

    await setFeature(client.clientId, false);

    const blocked = await get("/portal/activity", client.cookie);
    expect(blocked.status).toBe(403);
    const meAfter = await get("/auth/me", client.cookie);
    expect((meAfter.body.user as { features: string[] }).features).not.toContain("activity_center");
  });

  test("vypnutí nesmaže historii – po zapnutí je zase celá", async () => {
    const client = await makeClient({ calls: 3 });
    await setFeature(client.clientId, true);
    const before = await get("/portal/activity", client.cookie);
    expect(before.body.total).toBe(3);

    await setFeature(client.clientId, false);
    // Data zůstávají v tabulce, jen k nim není přístup.
    const rows = await authPool.query<{ count: string }>(
      `SELECT count(*) FROM calls WHERE client_id = $1`,
      [client.clientId],
    );
    expect(Number(rows.rows[0].count)).toBe(3);

    await setFeature(client.clientId, true);
    const after = await get("/portal/activity", client.cookie);
    expect(after.body.total).toBe(3);
  });

  test("opakované zapnutí je idempotentní a vrací changed=false", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    const again = await patch(
      `/admin/clients/${client.clientId}/features/activity_center`,
      app.cookie,
      { enabled: true },
    );
    expect(again.status).toBe(200);
    expect(again.body.changed).toBe(false);
    expect(again.body.enabled).toBe(true);
  });

  test("neplatné tělo a neznámá funkce skončí 400/404", async () => {
    const client = await makeClient();
    const badBody = await patch(
      `/admin/clients/${client.clientId}/features/activity_center`,
      app.cookie,
      { enabled: "ano" },
    );
    expect(badBody.status).toBe(400);

    const unknown = await patch(
      `/admin/clients/${client.clientId}/features/neexistuje`,
      app.cookie,
      { enabled: true },
    );
    expect(unknown.status).toBe(404);
  });

  test("klient nemůže funkci zapnout sám", async () => {
    const client = await makeClient();
    // Admin endpoint je pro klienta nedostupný a v portálu žádný zápis není.
    const adminCall = await patch(
      `/admin/clients/${client.clientId}/features/activity_center`,
      client.cookie,
      { enabled: true },
    );
    expect(adminCall.status).toBe(403);

    const portalWrite = await fetch(`${app.baseUrl}/api/portal/features/activity_center`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: client.cookie },
      body: JSON.stringify({ enabled: true }),
    });
    expect([403, 404]).toContain(portalWrite.status);

    const still = await get("/portal/activity", client.cookie);
    expect(still.status).toBe(403);
  });
});

/* --------------------------------- výpis ----------------------------------- */

describe("výpis interakcí", () => {
  test("vrací vlastní hovory se všemi veřejnými údaji", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    await addCall(client.clientId, client.assistantId, {
      summary: "Zákazník chce objednat.",
      recipient: "+420222333444",
      seconds: 210,
    });

    const { status, body } = await get("/portal/activity", client.cookie);
    expect(status).toBe(200);
    const row = (body.activities as Record<string, unknown>[])[0];
    expect(row.assistant_name).toContain("Test asistent");
    expect(row.caller_number).toBe("+420777111222");
    expect(row.recipient_number).toBe("+420222333444");
    expect(row.duration_seconds).toBe(210);
    expect(row.outcome).toBe("answered");
    expect(row.summary).toBe("Zákazník chce objednat.");
    expect(row.channel).toBe("call");

    // Čas musí být ISO – jinak by ho UI neumělo naformátovat.
    expect(String(row.occurred_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Přepis ani nahrávka se v seznamu neposílají (jsou dlouhé).
    expect(row.transcript).toBeUndefined();
    expect(row.recordingUrl).toBeUndefined();
  });

  test("seznam neobsahuje finanční ani interní pole", async () => {
    const client = await makeClient({ calls: 2 });
    await setFeature(client.clientId, true);

    const response = await fetch(`${app.baseUrl}/api/portal/activity`, {
      headers: { Cookie: client.cookie },
    });
    const raw = await response.text();
    for (const forbidden of [
      "cost_czk",
      "costCzk",
      "amount_czk",
      "revenue",
      "margin",
      "external_id",
      "recording_url",
      "notes",
    ]) {
      expect(raw.includes(`"${forbidden}"`)).toBe(false);
    }
  });

  test("klient nevidí hovory druhého klienta", async () => {
    const a = await makeClient();
    const b = await makeClient();
    await setFeature(a.clientId, true);
    await setFeature(b.clientId, true);
    await addCall(a.clientId, a.assistantId, { caller: "+420111000111" });
    await addCall(b.clientId, b.assistantId, { caller: "+420999888777" });

    const listA = await get("/portal/activity", a.cookie);
    const callers = (listA.body.activities as { caller_number: string }[]).map((x) => x.caller_number);
    expect(callers).toContain("+420111000111");
    expect(callers).not.toContain("+420999888777");
    expect(listA.body.total).toBe(1);
  });
});

/* ---------------------------------- filtry --------------------------------- */

describe("filtry a stránkování", () => {
  async function seeded() {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    await addCall(client.clientId, client.assistantId, { outcome: "answered", direction: "inbound", caller: "+420601111222" });
    await addCall(client.clientId, client.assistantId, { outcome: "missed", direction: "inbound", caller: "+420603333444" });
    await addCall(client.clientId, client.assistantId, { outcome: "answered", direction: "outbound", caller: "+420605555666" });
    return client;
  }

  test("filtr výsledku a směru", async () => {
    const client = await seeded();

    const answered = await get("/portal/activity?outcome=answered", client.cookie);
    const outcomes = (answered.body.activities as { outcome: string }[]).map((x) => x.outcome);
    expect(outcomes).toEqual(["answered", "answered"]);

    const outbound = await get("/portal/activity?direction=outbound", client.cookie);
    expect((outbound.body.activities as unknown[]).length).toBe(1);
  });

  test("hledání podle čísla ignoruje mezery", async () => {
    const client = await seeded();
    const found = await get(`/portal/activity?q=${encodeURIComponent("601 111")}`, client.cookie);
    expect(found.body.total).toBe(1);
    expect((found.body.activities as { caller_number: string }[])[0].caller_number).toBe("+420601111222");

    const nothing = await get("/portal/activity?q=777000999", client.cookie);
    expect(nothing.body.total).toBe(0);
  });

  test("filtr asistenta bere jen jeho hovory", async () => {
    const client = await seeded();
    const mine = await get(`/portal/activity?assistant=${client.assistantId}`, client.cookie);
    expect(mine.body.total).toBe(3);

    const other = await get(
      `/portal/activity?assistant=${randomUUID()}`,
      client.cookie,
    );
    expect(other.body.total).toBe(0);
  });

  test("neplatné filtry vrátí 400 s polem, ne 500", async () => {
    const client = await seeded();
    for (const [query, field] of [
      ["period=xyz", "period"],
      ["outcome=vymyslene", "outcome"],
      ["direction=tam", "direction"],
      ["assistant=abc", "assistant"],
      ["limit=0", "limit"],
      ["limit=101", "limit"],
      ["page=abc", "page"],
    ] as const) {
      const result = await get(`/portal/activity?${query}`, client.cookie);
      expect(result.status).toBe(400);
      expect(result.body.field).toBe(field);
    }
  });

  test("stránkování vrací správné stránky a počty", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    for (let index = 0; index < 5; index += 1) {
      await addCall(client.clientId, client.assistantId);
    }

    const first = await get("/portal/activity?limit=2&page=1", client.cookie);
    expect(first.body.total).toBe(5);
    expect(first.body.page).toBe(1);
    expect(first.body.pageCount).toBe(3);
    expect((first.body.activities as unknown[]).length).toBe(2);

    const last = await get("/portal/activity?limit=2&page=3", client.cookie);
    expect((last.body.activities as unknown[]).length).toBe(1);

    // Stránka za koncem nesmí spadnout – vrátí prázdný seznam.
    const beyond = await get("/portal/activity?limit=2&page=99", client.cookie);
    expect(beyond.status).toBe(200);
    expect((beyond.body.activities as unknown[]).length).toBe(0);
  });
});

/* --------------------------------- detail ---------------------------------- */

describe("detail interakce", () => {
  test("přepis a nahrávka jdou vidět jen se zapnutými funkcemi", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    // Přepis i nahrávka jsou samostatné prémiové funkce.
    await setFeature(client.clientId, true, "call_transcripts");
    await setFeature(client.clientId, true, "call_recordings");
    const callId = await addCall(client.clientId, client.assistantId, { summary: "Shrnutí" });
    await authPool.query(
      `UPDATE calls SET transcript = $2, recording_url = $3 WHERE id = $1`,
      [callId, "Asistent: Dobrý den.\nVolající: Dobrý den.", "https://example.test/rec.mp3"],
    );

    const { status, body } = await get(`/portal/activity/${callId}`, client.cookie);
    expect(status).toBe(200);
    const activity = body.activity as Record<string, unknown>;
    expect(activity.transcript).toContain("Dobrý den");
    // URL poskytovatele se do klienta nikdy neposílá – jen náš proxy odkaz,
    // u kterého se oprávnění ověřuje znovu při každém stažení.
    expect(activity.recordingUrl).toBe(`/api/portal/activity/${callId}/recording`);
    expect(activity.summary).toBe("Shrnutí");
  });

  test("samostatné oprávnění: přepis ano, nahrávka ne", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    await setFeature(client.clientId, true, "call_transcripts");
    const callId = await addCall(client.clientId, client.assistantId);
    await authPool.query(
      `UPDATE calls SET transcript = 'Tajný přepis', recording_url = 'https://example.test/r.mp3' WHERE id = $1`,
      [callId],
    );

    const { body } = await get(`/portal/activity/${callId}`, client.cookie);
    const activity = body.activity as Record<string, unknown>;
    expect(activity.transcript).toBe("Tajný přepis");
    // Nahrávka bez oprávnění: data se vůbec nenačtou z databáze.
    expect(activity.recordingUrl).toBeNull();
    expect(activity.recordingAvailable).toBe(false);
  });

  test("bez oprávnění se přepis ani nahrávka z API vůbec nevrátí", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    const callId = await addCall(client.clientId, client.assistantId);
    await authPool.query(
      `UPDATE calls SET transcript = 'Interní přepis', recording_url = 'https://example.test/x.mp3' WHERE id = $1`,
      [callId],
    );

    const response = await fetch(`${app.baseUrl}/api/portal/activity/${callId}`, {
      headers: { Cookie: client.cookie },
    });
    const raw = await response.text();
    expect(response.status).toBe(200);
    // Ani text přepisu, ani URL nahrávky nesmí prosáknout do odpovědi.
    expect(raw).not.toContain("Interní přepis");
    expect(raw).not.toContain("example.test/x.mp3");
    const activity = (JSON.parse(raw) as { activity: Record<string, unknown> }).activity;
    expect(activity.transcript).toBeNull();
    expect(activity.recordingUrl).toBeNull();
  });

  test("bez přepisu a nahrávky vrací null, ne vymyšlená data", async () => {
    const client = await makeClient({ calls: 1 });
    await setFeature(client.clientId, true);
    const list = await get("/portal/activity", client.cookie);
    const id = (list.body.activities as { id: string }[])[0].id;

    const { body } = await get(`/portal/activity/${id}`, client.cookie);
    const activity = body.activity as Record<string, unknown>;
    expect(activity.transcript).toBeNull();
    expect(activity.recordingUrl).toBeNull();
  });

  test("cizí hovor vrací 404, i když klient zná jeho ID", async () => {
    const a = await makeClient();
    const b = await makeClient();
    await setFeature(a.clientId, true);
    const foreignCall = await addCall(b.clientId, b.assistantId);

    const result = await get(`/portal/activity/${foreignCall}`, a.cookie);
    expect(result.status).toBe(404);
    // Nesmí prozradit ani existenci záznamu.
    expect(JSON.stringify(result.body)).not.toContain(foreignCall);
  });

  test("detail při vypnuté funkci je 403 i s platným ID", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    const callId = await addCall(client.clientId, client.assistantId);
    await setFeature(client.clientId, false);

    const result = await get(`/portal/activity/${callId}`, client.cookie);
    expect(result.status).toBe(403);
    expect(result.body.code).toBe("feature_disabled");
  });

  test("neplatné ID je 404, ne chyba databáze", async () => {
    const client = await makeClient();
    await setFeature(client.clientId, true);
    for (const id of ["abc", "1; DROP TABLE calls", "00000000-0000-0000-0000-000000000000"]) {
      const result = await get(`/portal/activity/${encodeURIComponent(id)}`, client.cookie);
      expect(result.status).toBe(404);
    }
  });
});

/* -------------------------------- oprávnění -------------------------------- */

describe("oprávnění endpointů", () => {
  test("nepřihlášený nemá přístup k aktivitě ani k admin přepínači", async () => {
    const anonymous = await fetch(`${app.baseUrl}/api/portal/activity`);
    expect(anonymous.status).toBe(401);

    const admin = await fetch(`${app.baseUrl}/api/admin/clients/x/features`, { method: "GET" });
    expect(admin.status).toBe(401);
  });

  test("admin nesmí použít klientské API aktivity", async () => {
    const result = await get("/portal/activity", app.cookie);
    expect(result.status).toBe(403);
  });
});
