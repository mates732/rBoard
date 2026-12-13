/**
 * Odchozí hovory – chování, které musí platit bez ohledu na to, jaký
 * poskytovatel se jednou připojí.
 *
 * Testy hlídají:
 *   1. úplný životní cyklus (queued → … → completed) i všechny koncové scénáře,
 *   2. naplánovaný hovor se zařadí do fronty, ne aby skočil rovnou,
 *   3. idempotence: stejný klíč nezaloží druhý hovor,
 *   4. souběžný posun nezapíše dvě události za jeden přechod,
 *   5. zrušení jen z otevřených stavů, opakování jen po neúspěchu a se stropem,
 *   6. neplatné přechody se odmítnou (409), ne tiše ignorují,
 *   7. tenant nevidí ani neposune cizí hovor (404, ne 403),
 *   8. vypnutá funkce zavře API, ne jen menu,
 *   9. simulátor nikdy neznamená `configured`/`operational`,
 *  10. simulovaný hovor nevytvoří jedinou billable usage událost,
 *  11. portál nedostane poskytovatele, jeho ID, scénář ani idempotency klíč,
 *  12. příchozí Vapi hovory zůstávají v Activity Center vedle odchozích.
 *
 * Simulace je v testech povolená, protože testovací prostředí není produkce.
 * Nikde se nevolá skutečný poskytovatel – `SimulatorProvider` je součást kódu
 * a jeden test to ověřuje podstrčeným `fetch`, který by každé volání shodil.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const created: string[] = [];
const PASSWORD = "OutboundTest123!";

beforeAll(async () => {
  app = await startTestServer();
});

afterEach(async () => {
  while (created.length) {
    const id = created.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await cleanupClient(id);
  }
});

afterAll(async () => {
  await app.close();
});

type Call = {
  id: string;
  recipient_phone: string;
  contact_name: string | null;
  purpose: string;
  status: string;
  outcome: string | null;
  duration_seconds: number;
  attempts: number;
  error_code: string | null;
  error_message: string | null;
  result_note: string | null;
  scheduled_for: string | null;
  simulated: boolean;
  can_cancel: boolean;
  can_retry: boolean;
  created_at: string;
  started_at: string | null;
  answered_at: string | null;
  ended_at: string | null;
  cancelled_at: string | null;
  client_id?: string;
};

async function makeClient(
  options: {
    enableOutbound?: boolean;
    activity?: boolean;
    budgetCzk?: number;
    calls?: number;
  } = {},
) {
  const client = await createTestClient({
    budgetCzk: options.budgetCzk,
    calls: options.calls,
    password: PASSWORD,
  });
  created.push(client.clientId);
  if (options.enableOutbound !== false) {
    await authPool.query(
      `INSERT INTO client_features (client_id, feature_key, enabled)
       VALUES ($1, 'outbound_calls', true)
       ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = true`,
      [client.clientId],
    );
  }
  if (options.activity) {
    await authPool.query(
      `INSERT INTO client_features (client_id, feature_key, enabled)
       VALUES ($1, 'activity_center', true)
       ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = true`,
      [client.clientId],
    );
  }
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: client.email, password: PASSWORD }),
  });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { ...client, cookie };
}

type CallOptions = {
  cookie?: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

async function call(path: string, options: CallOptions = {}) {
  const response = await fetch(`${app.baseUrl}/api${path}`, {
    method: options.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const raw = await response.text();
  return {
    status: response.status,
    body: raw ? (JSON.parse(raw) as Record<string, unknown>) : ({} as Record<string, unknown>),
  };
}

const admin = (path: string, options: CallOptions = {}) =>
  call(path, { ...options, cookie: app.cookie });

/** Založí požadavek na hovor z portálu a vrátí DTO. */
async function requestCall(
  client: { cookie: string },
  body: Record<string, unknown> = {},
  key = `oc-${randomUUID()}`,
) {
  return call("/portal/outbound-calls", {
    cookie: client.cookie,
    method: "POST",
    headers: { "Idempotency-Key": key },
    body: {
      recipientPhone: "+420 605 118 447",
      contactName: "Petra Svobodová",
      purpose: "Potvrzení rezervace na čtvrtek",
      ...body,
    },
  });
}

async function advance(client: { cookie: string }, id: string) {
  return call(`/portal/outbound-calls/${id}/advance`, {
    cookie: client.cookie,
    method: "POST",
  });
}

/** Projde hovor krok za krokem až do koncového stavu a vrátí poslední odpověď. */
async function runToEnd(client: { cookie: string }, id: string, maxSteps = 8) {
  let last = await advance(client, id);
  for (let step = 0; step < maxSteps; step += 1) {
    const current = (last.body.call as Call | null)?.status;
    if (!current) break;
    if (["completed", "no_answer", "busy", "failed", "cancelled"].includes(current)) break;
    last = await advance(client, id);
  }
  return last;
}

async function detail(client: { cookie: string }, id: string) {
  return call(`/portal/outbound-calls/${id}`, { cookie: client.cookie });
}

async function usageCount(clientId: string) {
  const row = await authPool.query<{ n: string }>(
    `SELECT count(*) AS n FROM usage_events WHERE client_id = $1`,
    [clientId],
  );
  return Number(row.rows[0].n);
}

async function budgetCzk(clientId: string) {
  const row = await authPool.query<{ budget: string; post: string }>(
    `SELECT coalesce(sum(budget_amount_czk),0) AS budget,
            coalesce(sum(post_budget_amount_czk),0) AS post
       FROM usage_events WHERE client_id = $1`,
    [clientId],
  );
  return {
    budget: Number(row.rows[0].budget),
    post: Number(row.rows[0].post),
  };
}

async function eventStatuses(id: string) {
  const rows = await authPool.query<{ status: string }>(
    `SELECT status FROM outbound_call_events WHERE call_id = $1 ORDER BY created_at, id`,
    [id],
  );
  return rows.rows.map((row) => row.status);
}

describe("životní cyklus", () => {
  test("nový požadavek je ve frontě a nese jen to, co klient zadal", async () => {
    const client = await makeClient();
    const response = await requestCall(client);
    expect(response.status).toBe(201);
    const created = response.body.call as Call;
    expect(created.status).toBe("queued");
    expect(created.recipient_phone).toBe("+420605118447");
    expect(created.contact_name).toBe("Petra Svobodová");
    expect(created.purpose).toBe("Potvrzení rezervace na čtvrtek");
    expect(created.duration_seconds).toBe(0);
    expect(created.attempts).toBe(0);
    expect(created.simulated).toBe(true);
    expect(created.can_cancel).toBe(true);
    expect(created.can_retry).toBe(false);
    // Událost vzniká s požadavkem – historie není prázdná.
    expect(await eventStatuses(created.id)).toEqual(["queued"]);
  });

  test("queued → initiated → ringing → answered → completed", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;

    const steps: string[] = [];
    for (let step = 0; step < 4; step += 1) {
      const response = await advance(client, created.id);
      expect(response.status).toBe(200);
      steps.push((response.body.call as Call).status);
    }
    expect(steps).toEqual(["initiated", "ringing", "answered", "completed"]);
    // Dokončený hovor se dál neposouvá – ani omylem nevrátí 200.
    expect((await advance(client, created.id)).status).toBe(409);

    const final = (await detail(client, created.id)).body.call as Call;
    expect(final.status).toBe("completed");
    expect(final.outcome).toBe("answered");
    // Délka je odvozená z otisku, ne z hodin – musí být v rozumném rozsahu.
    expect(final.duration_seconds).toBeGreaterThanOrEqual(45);
    expect(final.duration_seconds).toBeLessThan(240);
    expect(final.started_at).toBeTruthy();
    expect(final.answered_at).toBeTruthy();
    expect(final.ended_at).toBeTruthy();
    expect(final.can_cancel).toBe(false);

    expect(await eventStatuses(created.id)).toEqual([
      "queued",
      "initiated",
      "ringing",
      "answered",
      "completed",
    ]);
  });

  test("délka hovoru je deterministická pro stejný hovor", async () => {
    const client = await makeClient();
    const first = (await requestCall(client)).body.call as Call;
    const second = (await requestCall(client)).body.call as Call;
    const a = (await runToEnd(client, first.id)).body.call as Call;
    const b = (await runToEnd(client, second.id)).body.call as Call;
    // Různé hovory mají různý otisk; opakované čtení téhož musí dát totéž.
    const again = (await detail(client, first.id)).body.call as Call;
    expect(again.duration_seconds).toBe(a.duration_seconds);
    expect(a.duration_seconds).toBeGreaterThan(0);
    expect(b.id).not.toBe(a.id);
  });

  test("naplánovaný hovor čeká, pak se zařadí do fronty a dojde až do konce", async () => {
    const client = await makeClient();
    const scheduledFor = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    const response = await requestCall(client, { scheduledFor });
    expect(response.status).toBe(201);
    const created = response.body.call as Call;
    expect(created.status).toBe("scheduled");
    expect(created.scheduled_for).toBeTruthy();
    // Naplánovaný hovor se dá zrušit dřív, než začne.
    expect(created.can_cancel).toBe(true);

    const queued = await advance(client, created.id);
    expect((queued.body.call as Call).status).toBe("queued");

    const final = (await runToEnd(client, created.id)).body.call as Call;
    expect(final.status).toBe("completed");
    expect(await eventStatuses(created.id)).toEqual([
      "scheduled",
      "queued",
      "initiated",
      "ringing",
      "answered",
      "completed",
    ]);
  });

  test("scénář no_answer skončí jako nezvednuto a nabídne opakování", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "no_answer" })).body.call as Call;
    const final = (await runToEnd(client, created.id)).body.call as Call;
    expect(final.status).toBe("no_answer");
    expect(final.outcome).toBe("missed");
    expect(final.ended_at).toBeTruthy();
    expect(final.can_retry).toBe(true);
    // Nezvednutý hovor nemá odehranou délku.
    expect(final.duration_seconds).toBe(0);
  });

  test("scénář busy skončí jako obsazeno", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "busy" })).body.call as Call;
    const final = (await runToEnd(client, created.id)).body.call as Call;
    expect(final.status).toBe("busy");
    expect(final.can_retry).toBe(true);
  });

  test("scénář failed nese naši bezpečnou větu, ne text poskytovatele", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "failed" })).body.call as Call;
    const final = (await runToEnd(client, created.id)).body.call as Call;
    expect(final.status).toBe("failed");
    expect(final.error_code).toBe("unavailable");
    expect(final.error_message).toBe("Hlasová brána je dočasně nedostupná.");
    expect(final.can_retry).toBe(true);
  });

  test("zrušení z fronty ukončí hovor a dál se neposouvá", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;
    const cancelled = await call(`/portal/outbound-calls/${created.id}/cancel`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(cancelled.status).toBe(200);
    const body = cancelled.body.call as Call;
    expect(body.status).toBe("cancelled");
    expect(body.cancelled_at).toBeTruthy();
    expect(body.can_cancel).toBe(false);
    expect(body.can_retry).toBe(false);

    // Zrušený hovor už nejde posunout ani zrušit podruhé.
    expect((await advance(client, created.id)).status).toBe(409);
    expect(
      (
        await call(`/portal/outbound-calls/${created.id}/cancel`, {
          cookie: client.cookie,
          method: "POST",
        })
      ).status,
    ).toBe(409);
    expect(await eventStatuses(created.id)).toEqual(["queued", "cancelled"]);
  });
});

describe("idempotence a souběh", () => {
  test("stejný idempotency klíč nezaloží druhý hovor", async () => {
    const client = await makeClient();
    const key = `oc-${randomUUID()}`;
    const first = await requestCall(client, {}, key);
    const second = await requestCall(client, {}, key);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect((second.body.call as Call).id).toBe((first.body.call as Call).id);

    const rows = await authPool.query<{ n: string }>(
      `SELECT count(*) AS n FROM outbound_calls WHERE client_id = $1`,
      [client.clientId],
    );
    expect(Number(rows.rows[0].n)).toBe(1);
    // Ani historie se nezdvojí – duplicita nic nezapsala.
    expect(await eventStatuses((first.body.call as Call).id)).toEqual(["queued"]);
  });

  test("dva klienti se stejným klíčem si navzájem nepřekážejí", async () => {
    const a = await makeClient();
    const b = await makeClient();
    const key = `shared-${randomUUID()}`;
    const first = await requestCall(a, {}, key);
    const second = await requestCall(b, {}, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect((first.body.call as Call).id).not.toBe((second.body.call as Call).id);
  });

  test("souběžné posuny nezapíší duplicitní událost", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;

    // Dva požadavky na stejný krok najednou. Buď jeden narazí na
    // `WHERE status = …` (409), nebo se provedou dva po sobě jdoucí kroky.
    // V obou případech platí: historie má přesně jednu událost na přechod,
    // žádné dvě stejné za sebou a poslední událost = skutečný stav.
    const responses = await Promise.all([advance(client, created.id), advance(client, created.id)]);
    const successes = responses.filter((response) => response.status === 200).length;
    expect(successes).toBeGreaterThanOrEqual(1);
    expect(responses.every((response) => [200, 409].includes(response.status))).toBe(true);

    const statuses = await eventStatuses(created.id);
    expect(statuses).toHaveLength(1 + successes);
    expect(statuses[0]).toBe("queued");
    for (let index = 1; index < statuses.length; index += 1) {
      expect(statuses[index]).not.toBe(statuses[index - 1]);
    }

    const final = (await detail(client, created.id)).body.call as Call;
    expect(final.status).toBe(statuses[statuses.length - 1]);
    expect(["initiated", "ringing"]).toContain(final.status);
  });

  test("zrušení a posun v souběhu nikdy nedají dva koncové stavy", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;
    const [moved, cancelled] = await Promise.all([
      advance(client, created.id),
      call(`/portal/outbound-calls/${created.id}/cancel`, {
        cookie: client.cookie,
        method: "POST",
      }),
    ]);
    expect([moved.status, cancelled.status].every((status) => [200, 409].includes(status))).toBe(true);
    // Projít může jeden i oba (posun do `initiated` a z něj zrušit je platné),
    // ale nikdy nesmí vzniknout stav, který by historii odporoval.
    expect([moved.status, cancelled.status].filter((status) => status === 200).length).toBeGreaterThanOrEqual(1);

    const final = (await detail(client, created.id)).body.call as Call;
    expect(["initiated", "cancelled"]).toContain(final.status);
    const statuses = await eventStatuses(created.id);
    // Historie odpovídá skutečnému stavu a nemá duplicitní přechod.
    expect(statuses[statuses.length - 1]).toBe(final.status);
    expect(statuses).toHaveLength(new Set(statuses).size);
  });
});

describe("zrušení a opakování", () => {
  test("opakování po nezvednutí vrátí hovor do fronty se stejným ID", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "no_answer" })).body.call as Call;
    const missed = (await runToEnd(client, created.id)).body.call as Call;
    expect(missed.attempts).toBe(0);

    const retried = await call(`/portal/outbound-calls/${created.id}/retry`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(retried.status).toBe(200);
    const back = retried.body.call as Call;
    expect(back.id).toBe(created.id);
    expect(back.status).toBe("queued");
    expect(back.attempts).toBe(1);
    expect(back.outcome).toBeNull();
    expect(back.error_code).toBeNull();
    expect(back.started_at).toBeNull();
    expect(back.ended_at).toBeNull();
    // Scénář zůstává vlastností požadavku, ne pokusu.
    const final = (await runToEnd(client, created.id)).body.call as Call;
    expect(final.status).toBe("no_answer");
  });

  test("strop pokusů je tři a čtvrté opakování se odmítne", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "busy" })).body.call as Call;
    await runToEnd(client, created.id);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const retried = await call(`/portal/outbound-calls/${created.id}/retry`, {
        cookie: client.cookie,
        method: "POST",
      });
      expect(retried.status).toBe(200);
      expect((retried.body.call as Call).attempts).toBe(attempt);
      await runToEnd(client, created.id);
    }

    const blocked = await call(`/portal/outbound-calls/${created.id}/retry`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(blocked.status).toBe(409);
    expect(String(blocked.body.error)).toContain("pokusy");
  });

  test("dokončený hovor znovu zkusit nelze", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;
    await runToEnd(client, created.id);
    const retried = await call(`/portal/outbound-calls/${created.id}/retry`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(retried.status).toBe(409);
    // Rozhodnutý hovor se nevrátí do fronty – historie zůstane bez druhého "queued".
    const statuses = await eventStatuses(created.id);
    expect(statuses.filter((status) => status === "queued")).toHaveLength(1);
    expect(statuses[statuses.length - 1]).toBe("completed");
  });

  test("rozhodnutý hovor zrušit nelze", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "no_answer" })).body.call as Call;
    await runToEnd(client, created.id);
    const cancelled = await call(`/portal/outbound-calls/${created.id}/cancel`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(cancelled.status).toBe(409);
  });
});

describe("validace a neplatné přechody", () => {
  test("neplatné číslo, krátký účel i neznámý scénář se odmítnou jako 400", async () => {
    const client = await makeClient();
    const badPhone = await requestCall(client, { recipientPhone: "12" });
    expect(badPhone.status).toBe(400);

    const badPurpose = await requestCall(client, { purpose: "x" });
    expect(badPurpose.status).toBe(400);

    const badScenario = await requestCall(client, { scenario: "teleport" });
    expect(badScenario.status).toBe(400);

    const past = await requestCall(client, { scheduledFor: new Date(Date.now() - 60_000).toISOString() });
    expect(past.status).toBe(400);

    const rows = await authPool.query<{ n: string }>(
      `SELECT count(*) AS n FROM outbound_calls WHERE client_id = $1`,
      [client.clientId],
    );
    expect(Number(rows.rows[0].n)).toBe(0);
  });

  test("neznámý filtr stavu se odmítne, neignoruje", async () => {
    const client = await makeClient();
    const response = await call("/portal/outbound-calls?status=teleport", { cookie: client.cookie });
    expect(response.status).toBe(400);
    expect(String(response.body.field)).toBe("status");
  });

  test("neplatné ID vrací 404, ne 500", async () => {
    const client = await makeClient();
    expect((await detail(client, "not-a-uuid")).status).toBe(404);
    expect(
      (await call("/portal/outbound-calls/not-a-uuid/advance", {
        cookie: client.cookie,
        method: "POST",
      })).status,
    ).toBe(404);
  });
});

describe("oprávnění a izolace tenantů", () => {
  test("nepřihlášený požadavek skončí 401", async () => {
    expect((await call("/portal/outbound-calls")).status).toBe(401);
    expect((await call("/portal/outbound-calls", { method: "POST", body: {} })).status).toBe(401);
  });

  test("vypnutá funkce zavře API, ne jen menu", async () => {
    const client = await makeClient({ enableOutbound: false });
    const list = await call("/portal/outbound-calls", { cookie: client.cookie });
    expect(list.status).toBe(403);
    expect(list.body.code).toBe("feature_disabled");
    expect(list.body.feature).toBe("outbound_calls");

    const create = await requestCall(client);
    expect(create.status).toBe(403);
    expect(create.body.code).toBe("feature_disabled");
  });

  test("simulace se nevydá klientovi s produkčním původem dat", async () => {
    const client = await makeClient();
    // Produkční klient bez produkční hlasové brány nesmí dostat ani simulátor.
    await authPool.query(`UPDATE clients SET data_origin = 'production' WHERE id = $1`, [
      client.clientId,
    ]);
    const list = await call("/portal/outbound-calls", { cookie: client.cookie });
    expect(list.status).toBe(403);
    expect(list.body.code).toBe("feature_disabled");
  });

  test("klient se nedostane k administrátorským endpointům", async () => {
    const client = await makeClient();
    // Klient je přihlášený, ale nemá roli admin → 403 (ne 401, ne 500).
    expect((await call("/admin/outbound-calls", { cookie: client.cookie })).status).toBe(403);
    expect(
      (
        await call("/admin/outbound-calls", {
          cookie: client.cookie,
          method: "POST",
          body: { clientId: client.clientId, recipientPhone: "+420605118447", purpose: "Test" },
        })
      ).status,
    ).toBe(403);
  });

  test("tenant nevidí ani neposune cizí hovor", async () => {
    const owner = await makeClient();
    const intruder = await makeClient();
    const created = (await requestCall(owner)).body.call as Call;

    // 404, ne 403 – cizí ID nesmí prozradit, že existuje.
    expect((await detail(intruder, created.id)).status).toBe(404);
    expect((await advance(intruder, created.id)).status).toBe(404);
    expect(
      (
        await call(`/portal/outbound-calls/${created.id}/cancel`, {
          cookie: intruder.cookie,
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(`/portal/outbound-calls/${created.id}/retry`, {
          cookie: intruder.cookie,
          method: "POST",
        })
      ).status,
    ).toBe(404);

    const list = await call("/portal/outbound-calls", { cookie: intruder.cookie });
    expect(list.status).toBe(200);
    expect(list.body.calls).toEqual([]);

    // Cizí pokusy nic nezměnily.
    const unchanged = (await detail(owner, created.id)).body.call as Call;
    expect(unchanged.status).toBe("queued");
    expect(await eventStatuses(created.id)).toEqual(["queued"]);
  });

  test("seznam i detail patří jen vlastnímu klientovi", async () => {
    const a = await makeClient();
    const b = await makeClient();
    const aCall = (await requestCall(a, { contactName: "Klient A" })).body.call as Call;
    const bCall = (await requestCall(b, { contactName: "Klient B" })).body.call as Call;

    const aList = await call("/portal/outbound-calls", { cookie: a.cookie });
    const ids = (aList.body.calls as Call[]).map((row) => row.id);
    expect(ids).toEqual([aCall.id]);
    expect(ids).not.toContain(bCall.id);

    const bDetail = (await detail(b, bCall.id)).body.call as Call;
    expect(bDetail.contact_name).toBe("Klient B");
  });

  test("administrátor vidí hovory všech klientů", async () => {
    const a = await makeClient();
    const b = await makeClient();
    const aCall = (await requestCall(a)).body.call as Call;
    const bCall = (await requestCall(b)).body.call as Call;

    const response = await admin(`/admin/outbound-calls?limit=100`);
    expect(response.status).toBe(200);
    const ids = (response.body.calls as Call[]).map((row) => row.id);
    expect(ids).toContain(aCall.id);
    expect(ids).toContain(bCall.id);
    const row = (response.body.calls as Call[]).find((item) => item.id === aCall.id)!;
    expect(row.client_id).toBe(a.clientId);
  });

  test("administrátorský simulátor odmítne klienta bez práva na simulaci", async () => {
    const client = await makeClient({ enableOutbound: false });
    const response = await admin(`/admin/outbound-calls`, {
      method: "POST",
      body: {
        clientId: client.clientId,
        recipientPhone: "+420605118447",
        purpose: "Test bez oprávnění",
      },
    });
    expect(response.status).toBe(409);
    expect(String(response.body.error)).toContain("Simulátor");
  });

  test("administrátorský simulátor zapíše audit", async () => {
    const client = await makeClient();
    const response = await admin(`/admin/outbound-calls`, {
      method: "POST",
      body: {
        clientId: client.clientId,
        recipientPhone: "+420 605 118 447",
        contactName: "Auditní kontakt",
        purpose: "Ověření auditu simulace",
        scenario: "completed",
      },
    });
    expect(response.status).toBe(201);
    const id = (response.body.call as Call).id;

    const audit = await authPool.query<{ action: string; changes: Record<string, unknown> }>(
      `SELECT action, changes FROM audit_log WHERE entity_id = $1 ORDER BY created_at`,
      [id],
    );
    expect(audit.rows.map((row) => row.action)).toContain("outbound.call_simulated");

    await admin(`/admin/outbound-calls/${id}/advance`, { method: "POST" });
    const after = await authPool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY created_at`,
      [id],
    );
    expect(after.rows.map((row) => row.action)).toContain("outbound.advanced_simulated");
  });
});

/** Rekurzivně posbírá všechny klíče z odpovědi – pro kontrolu úniku dat. */
function collectKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      into.add(key);
      collectKeys(nested, into);
    }
  }
  return into;
}

describe("únik interních dat", () => {
  test("portál nikdy nedostane poskytovatele, scénář ani idempotency klíč", async () => {
    const client = await makeClient({ activity: true });
    const created = (await requestCall(client)).body.call as Call;
    await runToEnd(client, created.id);

    const responses = [
      await call("/portal/outbound-calls", { cookie: client.cookie }),
      await detail(client, created.id),
      await call("/portal/activity", { cookie: client.cookie }),
      await call(`/portal/activity/${created.id}`, { cookie: client.cookie }),
    ];
    const forbidden = [
      "provider",
      "provider_call_id",
      "simulation_scenario",
      "data_origin",
      "idempotency_key",
      "requested_by",
      "business_phone",
    ];
    for (const response of responses) {
      expect(response.status).toBe(200);
      const keys = collectKeys(response.body);
      for (const name of forbidden) {
        expect(keys.has(name)).toBe(false);
      }
      // Surová odpověď poskytovatele ani náklad nesmí být nikde.
      const raw = JSON.stringify(response.body).toLowerCase();
      expect(raw).not.toContain("cost_czk");
      expect(raw).not.toContain("unit_price");
    }
  });

  test("portál vidí jen naše bezpečné chybové věty", async () => {
    const client = await makeClient();
    const created = (await requestCall(client, { scenario: "failed" })).body.call as Call;
    await runToEnd(client, created.id);
    const body = (await detail(client, created.id)).body;
    const serialized = JSON.stringify(body);
    expect(serialized).toContain("Hlasová brána je dočasně nedostupná.");
    // Interní kódy zůstávají strojové, ale nesmí nést text poskytovatele.
    const call = body.call as Call;
    expect(call.error_message).not.toContain("vapi");
    expect(call.error_message).not.toContain("stack");
  });
});

describe("rozpočet a spotřeba", () => {
  test("simulovaný hovor nevytvoří jedinou billable usage událost", async () => {
    const client = await makeClient({ budgetCzk: 500 });
    const before = { count: await usageCount(client.clientId), ...(await budgetCzk(client.clientId)) };
    expect(before.count).toBe(0);

    for (const scenario of ["completed", "no_answer", "busy", "failed"] as const) {
      const created = (await requestCall(client, { scenario })).body.call as Call;
      await runToEnd(client, created.id);
    }
    const cancelled = (await requestCall(client)).body.call as Call;
    await call(`/portal/outbound-calls/${cancelled.id}/cancel`, {
      cookie: client.cookie,
      method: "POST",
    });

    const after = { count: await usageCount(client.clientId), ...(await budgetCzk(client.clientId)) };
    expect(after).toEqual(before);
    expect(after.budget).toBe(0);
    expect(after.post).toBe(0);

    // Rozpočet zůstává nedotčený i po celém cyklu.
    const budget = await call("/portal/budget", { cookie: client.cookie });
    expect(budget.status).toBe(200);
  });

  test("simulace nikdy neudělá funkci configured ani operational", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;
    await runToEnd(client, created.id);

    const response = await admin(`/admin/clients/${client.clientId}/features`);
    expect(response.status).toBe(200);
    const feature = (
      response.body.features as {
        key: string;
        enabled: boolean;
        configured: boolean;
        operational: boolean;
        simulation: boolean;
        detail: string | null;
      }[]
    ).find((item) => item.key === "outbound_calls")!;
    expect(feature.enabled).toBe(true);
    expect(feature.configured).toBe(false);
    expect(feature.operational).toBe(false);
    // Demo klient v neprodukčním prostředí simulaci vidí – a je označená.
    expect(feature.simulation).toBe(true);
    expect(feature.detail).toBeTruthy();
  });
});

describe("simulátor a síť", () => {
  test("bez poskytovatele se živý režim nespustí", async () => {
    const { resolveOutboundCallProvider } = await import("../server/outbound-calls");
    expect(resolveOutboundCallProvider(false)).toBeNull();
    expect(resolveOutboundCallProvider(true)).not.toBeNull();
  });

  test("životní cyklus neudělá ani jedno síťové volání", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;

    const { advanceOutboundCall } = await import("../server/outbound-calls");
    const { withTenant } = await import("../server/db");
    const spy = spyOn(globalThis, "fetch");
    try {
      await withTenant({ userId: "", role: "client", clientId: client.clientId }, async (q) => {
        for (let step = 0; step < 6; step += 1) {
          const result = await advanceOutboundCall(q, {
            clientId: client.clientId,
            id: created.id,
            actor: "client",
          });
          if (result.kind !== "ok") break;
          if (["completed", "no_answer", "busy", "failed"].includes(result.call.status)) break;
        }
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    const final = (await detail(client, created.id)).body.call as Call;
    expect(final.status).toBe("completed");
  });
});

describe("Activity Center", () => {
  test("odchozí hovor se v přehledu i detailu pozná a nezduplikuje", async () => {
    const client = await makeClient({ activity: true, calls: 1 });
    const created = (await requestCall(client)).body.call as Call;
    await runToEnd(client, created.id);

    const list = await call("/portal/activity", { cookie: client.cookie });
    expect(list.status).toBe(200);
    const rows = list.body.activities as { id: string; channel: string; call_status: string }[];
    expect(rows.some((row) => row.channel === "call")).toBe(true);
    const outboundRows = rows.filter((row) => row.id === created.id);
    expect(outboundRows).toHaveLength(1);
    expect(outboundRows[0].channel).toBe("outbound");
    expect(outboundRows[0].call_status).toBe("completed");

    const detailResponse = await call(`/portal/activity/${created.id}`, { cookie: client.cookie });
    expect(detailResponse.status).toBe(200);
    const activity = detailResponse.body.activity as {
      channel: string;
      simulated: boolean;
      outbound: { call: Call; events: { status: string }[] } | null;
    };
    expect(activity.channel).toBe("outbound");
    expect(activity.simulated).toBe(true);
    expect(activity.outbound).not.toBeNull();
    expect(activity.outbound!.events.map((event) => event.status)).toEqual([
      "queued",
      "initiated",
      "ringing",
      "answered",
      "completed",
    ]);
  });

  test("bez funkce odchozích hovorů se v Activity Center neobjeví", async () => {
    const client = await makeClient({ activity: true });
    const created = (await requestCall(client)).body.call as Call;
    await runToEnd(client, created.id);

    // Vypneme jen odchozí hovory, Activity Center zůstává.
    await authPool.query(
      `UPDATE client_features SET enabled = false WHERE client_id = $1 AND feature_key = 'outbound_calls'`,
      [client.clientId],
    );

    const list = await call("/portal/activity", { cookie: client.cookie });
    const rows = list.body.activities as { id: string }[];
    expect(rows.some((row) => row.id === created.id)).toBe(false);
    expect((await call(`/portal/activity/${created.id}`, { cookie: client.cookie })).status).toBe(404);
  });
});

describe("filtry administrátorského simulátoru", () => {
  test("filtr asistenta vrátí jen jeho hovory", async () => {
    const client = await makeClient();
    const assistants = await authPool.query<{ id: string; name: string }>(
      `SELECT id, name FROM assistants WHERE client_id = $1`,
      [client.clientId],
    );
    const first = assistants.rows[0].id;
    // Druhý asistent u stejného klienta – hovor musí jít jednoznačně přiřadit.
    const second = await authPool.query<{ id: string }>(
      `INSERT INTO assistants (client_id, name, provider, external_id, phone_number, status, data_origin)
       VALUES ($1,'Druhý asistent','vapi',$2,'+420111222444','active','mock')
       RETURNING id`,
      [client.clientId, `vapi-test-second-${randomUUID().slice(0, 8)}`],
    );
    const aCall = (
      await requestCall(client, { assistantId: first, contactName: "První" })
    ).body.call as Call;
    const bCall = (
      await requestCall(client, { assistantId: second.rows[0].id, contactName: "Druhý" })
    ).body.call as Call;

    const filtered = await admin(`/admin/outbound-calls?assistant=${first}&limit=100`);
    expect(filtered.status).toBe(200);
    const ids = (filtered.body.calls as Call[]).map((row) => row.id);
    expect(ids).toContain(aCall.id);
    expect(ids).not.toContain(bCall.id);

    // I při filtru na klienta musí admin vidět jeho jméno a asistenta –
    // jinak tabulka ukáže „—“ a „Nepřiřazený“.
    const firstRow = (filtered.body.calls as (Call & { client_name?: string; assistant_name?: string | null })[]).find(
      (row) => row.id === aCall.id,
    )!;
    expect(firstRow.client_name).toBeTruthy();
    expect(firstRow.assistant_name).toBeTruthy();

    // Asistenti pro filtr chodí s odpovědí, aby je UI nemuselo hádat.
    const assistantsOut = filtered.body.assistants as { id: string; client_id: string }[];
    expect(assistantsOut.some((item) => item.id === first)).toBe(true);
    expect(assistantsOut.every((item) => item.client_id === client.clientId)).toBe(true);
  });

  test("filtr data bere celé dny a vrací 400 u nesmyslného tvaru", async () => {
    const client = await makeClient();
    const created = (await requestCall(client)).body.call as Call;

    const today = new Date().toISOString().slice(0, 10);
    const inside = await admin(`/admin/outbound-calls?from=${today}&to=${today}&limit=100`);
    expect(inside.status).toBe(200);
    expect((inside.body.calls as Call[]).map((row) => row.id)).toContain(created.id);

    const past = await admin(`/admin/outbound-calls?to=2000-01-01&limit=100`);
    expect(past.status).toBe(200);
    expect((past.body.calls as Call[]).map((row) => row.id)).not.toContain(created.id);

    expect((await admin(`/admin/outbound-calls?from=včera`)).status).toBe(400);
    expect((await admin(`/admin/outbound-calls?from=2026-12-08&to=2026-12-01`)).status).toBe(400);
    expect((await admin(`/admin/outbound-calls?assistant=abc`)).status).toBe(400);
  });

  test("filtry nejdou obejít mimo roli admina", async () => {
    const client = await makeClient();
    const response = await call(`/admin/outbound-calls?from=${new Date().toISOString().slice(0, 10)}`, {
      cookie: client.cookie,
    });
    expect(response.status).toBe(403);
  });
});

describe("Activity Center – značky a jedinečnost", () => {
  test("seznam nese simulated u odchozích a ne u příchozích hovorů", async () => {
    const client = await makeClient({ activity: true, calls: 1 });
    const outbound = (await requestCall(client)).body.call as Call;
    await runToEnd(client, outbound.id);

    const list = await call("/portal/activity?period=30d", { cookie: client.cookie });
    const rows = list.body.activities as {
      id: string;
      channel: string;
      simulated: boolean;
      duration_seconds: number;
      recipient_number: string | null;
    }[];

    const outboundRow = rows.find((row) => row.id === outbound.id)!;
    expect(outboundRow.channel).toBe("outbound");
    expect(outboundRow.simulated).toBe(true);
    // Příjemce i délka musí být v seznamu, ne jen v detailu.
    expect(outboundRow.recipient_number).toBe("+420605118447");
    expect(outboundRow.duration_seconds).toBeGreaterThan(0);

    const inboundRow = rows.find((row) => row.channel === "call")!;
    expect(inboundRow.simulated).toBe(false);
    expect(inboundRow.channel).toBe("call");
  });

  test("po každém přechodu zůstává jeden záznam, ne jeden na stav", async () => {
    const client = await makeClient({ activity: true });
    const created = (await requestCall(client)).body.call as Call;

    const countRows = async () => {
      const list = await call("/portal/activity?period=30d&limit=100", { cookie: client.cookie });
      const rows = list.body.activities as { id: string }[];
      return rows.filter((row) => row.id === created.id).length;
    };

    expect(await countRows()).toBe(1);
    await advance(client, created.id);
    expect(await countRows()).toBe(1);
    await runToEnd(client, created.id);
    expect(await countRows()).toBe(1);

    // A v DB je pořád jeden řádek ve pohledu i v tabulce.
    const view = await authPool.query<{ n: string }>(
      `SELECT count(*) AS n FROM client_activity WHERE id = $1 AND channel = 'outbound'`,
      [created.id],
    );
    expect(Number(view.rows[0].n)).toBe(1);
  });

  test("SMS a WhatsApp zůstávají beze změny a bez simulated příznaku", async () => {
    const client = await makeClient({ activity: true });
    await authPool.query(
      `INSERT INTO client_features (client_id, feature_key, enabled)
       VALUES ($1, 'sms', true), ($1, 'whatsapp', true)
       ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = true`,
      [client.clientId],
    );
    await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      headers: { "Idempotency-Key": `sms-${randomUUID()}` },
      body: { to: "+420605118447", body: "Testovací zpráva pro Activity Center." },
    });

    const list = await call("/portal/activity?period=30d", { cookie: client.cookie });
    expect(list.status).toBe(200);
    const rows = list.body.activities as { channel: string; simulated: boolean }[];
    const sms = rows.find((row) => row.channel === "sms");
    expect(sms).toBeTruthy();
    expect(sms!.simulated).toBe(false);
  });
});
