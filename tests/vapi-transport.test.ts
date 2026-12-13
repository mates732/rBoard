/**
 * Doružení do Vapi proti lokálnímu stubu.
 *
 * Skutečné Vapi API tady NEVOLÁME. Stub přesně napodobuje dokumentované
 * chování `PATCH /phone-number/:id` a ověřuje, že klient posílá správné tělo,
 * správné hlavičky a že si nikdy nevymyslí potvrzený stav.
 *
 * Co tento soubor prokazuje: tvar požadavku, ověření odpovědi i čtení zpět,
 * ošetření chyb a timeoutů a rozlišení interního a potvrzeného stavu.
 * Co neprokazuje: že reálné Vapi na tento požadavek odpoví stejně. To vyžaduje
 * VAPI_API_KEY a skutečné ID asistenta a čísla.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { pauseAssistantRemote, resumeAssistantRemote, setVapiFetch, vapiConfigured } from "../server/vapi";
import { authPool, cleanupClient, createTestClient } from "./helpers";

type StubPhone = { id: string; assistantId: string | null; number: string; name?: string };

let server: { port: number; stop: (force?: boolean) => void; url: URL };
let baseUrl: string;
let phones: StubPhone[] = [];
let requests: { method: string; path: string; auth: string | null; body: unknown }[] = [];
/** Chování stubu pro příští PATCH (výchozí = úspěch). */
let patchMode: "ok" | "ignored" | "500" | "hang" = "ok";

const env = process.env;

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const body = request.method === "PATCH" ? await request.json().catch(() => null) : null;
        requests.push({
          method: request.method,
          path: url.pathname + url.search,
          auth: request.headers.get("authorization"),
          body,
        });

        if (url.pathname === "/phone-number" && request.method === "GET") {
          return Response.json(phones);
        }

        const match = url.pathname.match(/^\/phone-number\/([^/]+)$/);
        if (match) {
          const phone = phones.find((p) => p.id === match[1]);
          if (!phone) return new Response("not found", { status: 404 });
          if (request.method === "PATCH") {
            if (patchMode === "500") return new Response("boom", { status: 500 });
            if (patchMode === "hang") {
              // Nedokončená odpověď → klient musí skončit timeoutem.
              await new Promise((resolve) => setTimeout(resolve, 3_000));
              return Response.json(phone);
            }
            if (patchMode === "ignored") return Response.json(phone);
            const next = (body as { assistantId?: string | null }).assistantId ?? null;
            phone.assistantId = next;
            return Response.json(phone);
          }
          return Response.json(phone);
        }
        return new Response("not found", { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  server?.stop(true);
  setVapiFetch(null);
  delete env.VAPI_API_KEY;
  delete env.VAPI_API_BASE_URL;
});

afterEach(() => {
  requests = [];
  patchMode = "ok";
  phones = [];
  setVapiFetch(null);
  delete env.VAPI_API_KEY;
  delete env.VAPI_API_BASE_URL;
});

function configureStub(extra: Record<string, string> = {}) {
  env.VAPI_API_KEY = "test-key-not-real";
  env.VAPI_API_BASE_URL = baseUrl;
  env.VAPI_TIMEOUT_MS = "500";
  Object.assign(env, extra);
}

describe("Vapi transport proti stubu", () => {
  test("bez klíče se neprovede žádný požadavek", async () => {
    delete env.VAPI_API_KEY;
    expect(vapiConfigured()).toBe(false);

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("not_configured");
    expect(requests).toHaveLength(0);
  });

  test("pozastavení pošle PATCH s assistantId null, ověřené čtením", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: "asst_1", number: "+420111222333" }];

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(true);

    const patch = requests.find((r) => r.method === "PATCH")!;
    expect(patch.path).toBe("/phone-number/phone_1");
    expect(patch.body).toEqual({ assistantId: null });
    // Autentizace jde v hlavičce, nikdy v URL ani v těle.
    expect(patch.auth).toBe("Bearer test-key-not-real");
    expect(JSON.stringify(patch.body)).not.toContain("test-key-not-real");

    // Ověření: GET před PATCH (vlastnictví) i po něm (potvrzení).
    const gets = requests.filter((r) => r.method === "GET");
    expect(gets.length).toBeGreaterThanOrEqual(2);
    expect(phones[0].assistantId).toBeNull();
  });

  test("bez zadaného ID čísla se číslo dohledá podle asistenta", async () => {
    configureStub();
    phones = [
      { id: "phone_other", assistantId: "asst_other", number: "+420999888777" },
      { id: "phone_mine", assistantId: "asst_mine", number: "+420111222333" },
    ];

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_mine" });
    expect(result.ok).toBe(true);
    const patch = requests.find((r) => r.method === "PATCH")!;
    expect(patch.path).toBe("/phone-number/phone_mine");
  });

  test("asistent bez čísla se neoznačí jako pozastavený", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: "asst_other", number: "+420111222333" }];

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_missing" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("not_found");
      expect(result.message).toContain("asst_missing");
    }
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);
  });

  test("zadané číslo patří jinému asistentovi – nic se neodpojí", async () => {
    configureStub();
    phones = [{ id: "phone_foreign", assistantId: "asst_foreign", number: "+420111222333" }];

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_mine", phoneNumberId: "phone_foreign" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("invalid");
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);
    expect(phones[0].assistantId).toBe("asst_foreign");
  });

  test("Vapi odpoví, ale stav nezmění – žádné falešné potvrzení", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: "asst_1", number: "+420111222333" }];
    patchMode = "ignored";

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("invalid");
  });

  test("HTTP 500 se vrátí jako chyba, ne jako úspěch", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: "asst_1", number: "+420111222333" }];
    patchMode = "500";

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("http");
      expect(result.status).toBe(500);
      expect(result.uncertain).not.toBe(true);
    }
  });

  test("timeout se označí jako nejistý výsledek", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: "asst_1", number: "+420111222333" }];
    patchMode = "hang";

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.uncertain).toBe(true);
    }
  });

  test("obnovení přiřadí asistenta zpět a ověří čtením", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: null, number: "+420111222333" }];

    const result = await resumeAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(true);
    const patch = requests.find((r) => r.method === "PATCH")!;
    expect(patch.body).toEqual({ assistantId: "asst_1" });
    expect(phones[0].assistantId).toBe("asst_1");
  });

  test("obnovení, které Vapi neprovede, zůstane nepotvrzené", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: null, number: "+420111222333" }];
    patchMode = "ignored";

    const result = await resumeAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(false);
  });

  test("neexistující číslo se vrátí jako not_found", async () => {
    configureStub();
    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_missing" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("not_found");
  });

  test("síťová chyba se neprojeví jako potvrzený stav", async () => {
    configureStub();
    phones = [{ id: "phone_1", assistantId: "asst_1", number: "+420111222333" }];
    setVapiFetch((async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch);

    const result = await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("network");
      expect(result.uncertain).toBe(true);
    }
  });

  test("interní stav zůstává nepotvrzený i po úspěšném doručení jinam", async () => {
    // Doručení jednoho klienta nesmí změnit stav druhého.
    configureStub();
    const first = await createTestClient({ budgetCzk: 0, postBudgetEnabled: true });
    const second = await createTestClient({ budgetCzk: 0, postBudgetEnabled: true });
    phones = [{ id: "phone_1", assistantId: "asst_1", number: "+420111222333" }];

    try {
      await pauseAssistantRemote({ vapiAssistantId: "asst_1", phoneNumberId: "phone_1" });
      const states = await authPool.query<{ count: string }>(
        `SELECT count(*) AS count FROM assistant_remote_state WHERE assistant_id = ANY($1::uuid[])`,
        [[first.assistantId, second.assistantId]],
      );
      // Žádný z těchto klientů nemá outbox záznam – doručení se nedotklo dat.
      expect(Number(states.rows[0].count)).toBe(0);
    } finally {
      await cleanupClient(first.clientId);
      await cleanupClient(second.clientId);
    }
  });
});

/** Malá pomocná kontrola, že stub vůbec vrací to, co testy čekají. */
describe("stub – sebekontrola", () => {
  test("stub vrací seznam čísel a umí 404", async () => {
    configureStub();
    phones = [{ id: `phone_${randomUUID().slice(0, 4)}`, assistantId: "asst_x", number: "+420" }];
    const list = await fetch(`${baseUrl}/phone-number`);
    expect(list.status).toBe(200);
    const missing = await fetch(`${baseUrl}/phone-number/neexistuje`);
    expect(missing.status).toBe(404);
  });
});
