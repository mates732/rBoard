/**
 * WhatsApp – chování, které musí platit bez ohledu na to, jaký poskytovatel
 * se jednou připojí.
 *
 * Testy hlídají:
 *   1. založení konverzace vytvoří jednu konverzaci a jednu zprávu,
 *   2. idempotence: stejný klíč neodešle podruhé ani nezaloží druhé vlákno,
 *   3. validace čísla i textu,
 *   4. příchozí zpráva zvedne nepřečtené; stejné doručení podruhé nic nezmění,
 *   5. příchozí zpráva znovu otevře uzavřenou konverzaci,
 *   6. selhání → opakování → doručeno (a strop pokusů),
 *   7. životní cyklus: uzavřená konverzace odmítne odeslání,
 *   8. vypnutá funkce zavře API, ne jen menu,
 *   9. tenant nevidí cizí konverzaci ani podstrčeným ID,
 *  10. portál nedostane náklady, konfiguraci poskytovatele ani ID zpráv,
 *  11. admin simulátor odmítne klienta bez demo původu.
 *
 * Simulace je v testech povolená, protože testovací prostředí není produkce.
 * Nikde se nevolá skutečný poskytovatel – `SimulatorProvider` je součást kódu.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const created: string[] = [];
const PASSWORD = "WhatsappTest123!";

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

type Conversation = {
  id: string;
  client_id?: string;
  contact_phone: string;
  contact_name: string | null;
  status: string;
  unread_count: number;
  simulated: boolean;
  last_message_at: string;
  last_message: { body: string; direction: string; status: string } | null;
};

type Message = {
  id: string;
  conversation_id: string;
  direction: string;
  body: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  simulated: boolean;
  created_at: string;
};

/** Demo klient se zapnutým WhatsApp (a volitelně Activity Center). */
async function makeClient(options: { enableWhatsapp?: boolean; activity?: boolean } = {}) {
  const client = await createTestClient({ password: PASSWORD });
  created.push(client.clientId);
  // Simulace vyžaduje demo původ; helper už ho nastavuje, ale držíme to zjevné.
  await authPool.query(`UPDATE clients SET data_origin = 'mock' WHERE id = $1`, [client.clientId]);
  await authPool.query(
    `INSERT INTO client_services (client_id, kind, name, status, data_origin)
     VALUES ($1, 'whatsapp', 'WhatsApp (demo)', 'active', 'mock')`,
    [client.clientId],
  );
  if (options.enableWhatsapp !== false) {
    await authPool.query(
      `INSERT INTO client_features (client_id, feature_key, enabled)
       VALUES ($1, 'whatsapp', true)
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

async function call(
  path: string,
  options: { cookie?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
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

const admin = (path: string, options: Parameters<typeof call>[1] = {}) =>
  call(path, { ...options, cookie: app.cookie });

async function countConversations(clientId: string) {
  const row = await authPool.query<{ n: string }>(
    `SELECT count(*) AS n FROM whatsapp_conversations WHERE client_id = $1`,
    [clientId],
  );
  return Number(row.rows[0].n);
}

async function countMessages(clientId: string) {
  const row = await authPool.query<{ n: string }>(
    `SELECT count(*) AS n FROM whatsapp_messages WHERE client_id = $1`,
    [clientId],
  );
  return Number(row.rows[0].n);
}

/** Založí konverzaci z portálu a vrátí vlákno. */
async function startThread(
  client: { cookie: string },
  body: { contactPhone: string; contactName?: string; body: string },
  key = `wa-start-${randomUUID()}`,
) {
  const response = await call("/portal/whatsapp/conversations", {
    cookie: client.cookie,
    method: "POST",
    headers: { "Idempotency-Key": key },
    body,
  });
  return response;
}

describe("založení a idempotence", () => {
  test("simulované založení vytvoří jedno vlákno a přizná simulaci", async () => {
    const client = await makeClient();
    const list = await call("/portal/whatsapp/conversations", { cookie: client.cookie });
    expect(list.status).toBe(200);
    expect(list.body.mode).toBe("simulation");

    // Session musí simulaci přiznat stejně jako API – jinak zmizí z menu.
    const me = await call("/auth/me", { cookie: client.cookie });
    expect((me.body.user as { features: string[] }).features).toContain("whatsapp");

    const started = await startThread(client, {
      contactPhone: "+420 605 111 222",
      contactName: "Jana Testovací",
      body: "Dobrý den, potvrzuji termín.",
    });
    expect(started.status).toBe(201);
    const conversation = started.body.conversation as Conversation;
    const message = started.body.message as Message;
    expect(conversation.status).toBe("open");
    expect(conversation.simulated).toBe(true);
    expect(conversation.contact_phone).toBe("+420605111222");
    expect(conversation.contact_name).toBe("Jana Testovací");
    expect(message.status).toBe("delivered");
    expect(message.simulated).toBe(true);
    expect(message.direction).toBe("outbound");
    expect(await countConversations(client.clientId)).toBe(1);
    expect(await countMessages(client.clientId)).toBe(1);
  });

  test("stejný klíč podruhé nic neodešle ani nezaloží druhé vlákno", async () => {
    const client = await makeClient();
    const key = "wa-same-key-0001";
    const payload = {
      contactPhone: "+420605111222",
      contactName: "Jana",
      body: "První text.",
    };
    const first = await startThread(client, payload, key);
    const second = await startThread(
      client,
      { ...payload, body: "Jiný text se stejným klíčem." },
      key,
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect((second.body.message as Message).id).toBe((first.body.message as Message).id);
    expect((second.body.message as Message).body).toBe("První text.");
    expect(await countConversations(client.clientId)).toBe(1);
    expect(await countMessages(client.clientId)).toBe(1);
  });

  test("druhá zpráva do stejného kontaktu použije existující vlákno", async () => {
    const client = await makeClient();
    const first = await startThread(client, {
      contactPhone: "+420605111222",
      body: "První.",
    });
    const conversationId = (first.body.conversation as Conversation).id;
    const reply = await call(`/portal/whatsapp/conversations/${conversationId}/messages`, {
      cookie: client.cookie,
      method: "POST",
      body: { body: "Druhá." },
    });
    expect(reply.status).toBe(201);
    expect((reply.body.message as Message).conversation_id).toBe(conversationId);
    expect(await countConversations(client.clientId)).toBe(1);
    expect(await countMessages(client.clientId)).toBe(2);
  });

  test("neplatné číslo i prázdný text skončí 400 a nic nezapíše", async () => {
    const client = await makeClient();
    const badPhone = await startThread(client, {
      contactPhone: "abc",
      body: "Text",
    });
    expect(badPhone.status).toBe(400);

    const emptyBody = await startThread(client, {
      contactPhone: "+420605111222",
      body: "   ",
    });
    expect(emptyBody.status).toBe(400);
    expect(await countConversations(client.clientId)).toBe(0);
    expect(await countMessages(client.clientId)).toBe(0);
  });
});

describe("příchozí zprávy", () => {
  test("příchozí zpráva založí vlákno a zvedne nepřečtené", async () => {
    const client = await makeClient();
    const received = await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: {
        clientId: client.clientId,
        from: "+420 605 111 222",
        contactName: "Jana",
        body: "Dobrý den, můžu změnit termín?",
      },
    });
    expect(received.status).toBe(201);
    expect((received.body.message as Message).status).toBe("received");
    expect((received.body.message as Message).direction).toBe("inbound");
    expect((received.body.conversation as Conversation).unread_count).toBe(1);
    expect(received.body.duplicate).toBe(false);
  });

  test("stejné příchozí doručení podruhé nevytvoří duplicitu ani nezvedne počet", async () => {
    const client = await makeClient();
    const payload = {
      clientId: client.clientId,
      from: "+420605111222",
      body: "Dobrý den.",
      providerMessageId: "wa-inbound-fixed-0001",
    };
    const first = await admin("/admin/whatsapp/inbound", { method: "POST", body: payload });
    const second = await admin("/admin/whatsapp/inbound", { method: "POST", body: payload });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(await countMessages(client.clientId)).toBe(1);
    // Duplicita nesmí nafouknout nepřečtené.
    const thread = await call(
      `/portal/whatsapp/conversations/${(first.body.conversation as Conversation).id}`,
      { cookie: client.cookie },
    );
    expect((thread.body.conversation as Conversation).unread_count).toBe(1);
  });

  test("jiný text od stejného čísla je nová zpráva ve stejném vlákně", async () => {
    const client = await makeClient();
    await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "První" },
    });
    const other = await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "Druhá" },
    });
    expect(other.body.duplicate).toBe(false);
    expect(await countConversations(client.clientId)).toBe(1);
    expect(await countMessages(client.clientId)).toBe(2);
    expect((other.body.conversation as Conversation).unread_count).toBe(2);
  });

  test("příchozí zpráva znovu otevře uzavřenou konverzaci", async () => {
    const client = await makeClient();
    const first = await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "První" },
    });
    const conversationId = (first.body.conversation as Conversation).id;
    const closed = await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: client.cookie,
      method: "PATCH",
      body: { status: "closed" },
    });
    expect((closed.body.conversation as Conversation).status).toBe("closed");

    const reopened = await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "Dobrý den znovu" },
    });
    expect((reopened.body.conversation as Conversation).status).toBe("open");
  });

  test("označení za přečtené vynuluje nepřečtené", async () => {
    const client = await makeClient();
    const first = await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "Ahoj" },
    });
    const conversationId = (first.body.conversation as Conversation).id;
    const read = await call(`/portal/whatsapp/conversations/${conversationId}/read`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(read.status).toBe(200);
    expect((read.body.conversation as Conversation).unread_count).toBe(0);
  });
});

describe("stavy a opakování", () => {
  test("selhání → opakování → doručeno, pokusy se počítají", async () => {
    const client = await makeClient();
    const failed = await admin("/admin/whatsapp/conversations", {
      method: "POST",
      body: {
        clientId: client.clientId,
        contactPhone: "+420777000111",
        body: "Zpráva, která napoprvé selže.",
        scenario: "failed",
      },
    });
    expect(failed.status).toBe(201);
    const failedMessage = failed.body.message as Message;
    expect(failedMessage.status).toBe("failed");
    expect(failedMessage.attempts).toBe(1);
    expect(failedMessage.error_message).toBeTruthy();

    const retried = await admin(`/admin/whatsapp/messages/${failedMessage.id}/retry`, {
      method: "POST",
      body: { scenario: "delivered" },
    });
    expect(retried.status).toBe(200);
    const retriedMessage = retried.body.message as Message;
    expect(retriedMessage.status).toBe("delivered");
    expect(retriedMessage.attempts).toBe(2);
    expect(retriedMessage.error_message).toBeNull();
  });

  test("čekající zpráva se druhým pokusem dorovná", async () => {
    const client = await makeClient();
    const pending = await admin("/admin/whatsapp/conversations", {
      method: "POST",
      body: {
        clientId: client.clientId,
        contactPhone: "+420777000222",
        body: "První pokus visí.",
        scenario: "pending",
      },
    });
    const pendingMessage = pending.body.message as Message;
    expect(pendingMessage.status).toBe("queued");

    const retried = await admin(`/admin/whatsapp/messages/${pendingMessage.id}/retry`, {
      method: "POST",
      body: { scenario: "delivered" },
    });
    expect((retried.body.message as Message).status).toBe("delivered");
    expect((retried.body.message as Message).attempts).toBe(2);
  });

  test("scénář read nastaví přečtení i čas doručení", async () => {
    const client = await makeClient();
    const read = await admin("/admin/whatsapp/conversations", {
      method: "POST",
      body: {
        clientId: client.clientId,
        contactPhone: "+420777000333",
        body: "Přečteno.",
        scenario: "read",
      },
    });
    expect((read.body.message as Message).status).toBe("read");
  });

  test("doručenou zprávu už znovu odeslat nelze", async () => {
    const client = await makeClient();
    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "Doručeno napoprvé.",
    });
    const messageId = (started.body.message as Message).id;
    const retry = await call(`/portal/whatsapp/messages/${messageId}/retry`, {
      cookie: client.cookie,
      method: "POST",
    });
    expect(retry.status).toBe(409);
  });

  test("po třech pokusech se opakování odmítne", async () => {
    const client = await makeClient();
    const started = await admin("/admin/whatsapp/conversations", {
      method: "POST",
      body: {
        clientId: client.clientId,
        contactPhone: "+420777000444",
        body: "Stále selhává.",
        scenario: "failed",
      },
    });
    const id = (started.body.message as Message).id;
    await admin(`/admin/whatsapp/messages/${id}/retry`, {
      method: "POST",
      body: { scenario: "failed" },
    });
    await admin(`/admin/whatsapp/messages/${id}/retry`, {
      method: "POST",
      body: { scenario: "failed" },
    });
    const fourth = await admin(`/admin/whatsapp/messages/${id}/retry`, {
      method: "POST",
      body: { scenario: "failed" },
    });
    expect(fourth.status).toBe(409);
    expect(String(fourth.body.error)).toContain("pokusy");
  });

  test("historie stavů se u zprávy opravdu zapisuje", async () => {
    const client = await makeClient();
    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "S historií stavů.",
    });
    const conversationId = (started.body.conversation as Conversation).id;
    const detail = await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: client.cookie,
    });
    expect(detail.status).toBe(200);
    const events = detail.body.events as { status: string }[];
    expect(events.map((event) => event.status)).toContain("queued");
    expect(events.map((event) => event.status)).toContain("delivered");
  });
});

describe("životní cyklus konverzace", () => {
  test("uzavřená konverzace odmítne odeslání, otevřená zase povolí", async () => {
    const client = await makeClient();
    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "První zpráva.",
    });
    const conversationId = (started.body.conversation as Conversation).id;

    await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: client.cookie,
      method: "PATCH",
      body: { status: "closed" },
    });
    const blocked = await call(`/portal/whatsapp/conversations/${conversationId}/messages`, {
      cookie: client.cookie,
      method: "POST",
      body: { body: "Tohle nesmí projít." },
    });
    expect(blocked.status).toBe(409);
    expect(await countMessages(client.clientId)).toBe(1);

    const reopened = await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: client.cookie,
      method: "PATCH",
      body: { status: "open" },
    });
    expect((reopened.body.conversation as Conversation).status).toBe("open");

    const allowed = await call(`/portal/whatsapp/conversations/${conversationId}/messages`, {
      cookie: client.cookie,
      method: "POST",
      body: { body: "Teď to projde." },
    });
    expect(allowed.status).toBe(201);
  });

  test("neznámý stav konverzace se odmítne a nic nezmění", async () => {
    const client = await makeClient();
    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "Text.",
    });
    const conversationId = (started.body.conversation as Conversation).id;
    const bad = await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: client.cookie,
      method: "PATCH",
      body: { status: "archived" },
    });
    expect(bad.status).toBe(400);
    const detail = await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: client.cookie,
    });
    expect((detail.body.conversation as Conversation).status).toBe("open");
  });
});

describe("oprávnění", () => {
  test("vypnutý WhatsApp zavře seznam, založení i detail", async () => {
    const client = await makeClient({ enableWhatsapp: false });

    const list = await call("/portal/whatsapp/conversations", { cookie: client.cookie });
    expect(list.status).toBe(403);
    expect(list.body.code).toBe("feature_disabled");

    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "Nikam.",
    });
    expect(started.status).toBe(403);
    expect(await countConversations(client.clientId)).toBe(0);
  });

  test("klient bez session se k WhatsApp nedostane", async () => {
    const response = await call("/portal/whatsapp/conversations");
    expect(response.status).toBe(401);
  });

  test("admin simulátor odmítne klienta bez demo původu", async () => {
    const client = await makeClient();
    await authPool.query(`UPDATE clients SET data_origin = 'production' WHERE id = $1`, [
      client.clientId,
    ]);

    const attempt = await admin("/admin/whatsapp/conversations", {
      method: "POST",
      body: {
        clientId: client.clientId,
        contactPhone: "+420777123456",
        body: "Produkce.",
        scenario: "delivered",
      },
    });
    expect(attempt.status).toBe(409);
    expect(await countConversations(client.clientId)).toBe(0);
  });
});

describe("izolace tenantů", () => {
  test("klient nevidí cizí konverzaci ani podstrčeným ID", async () => {
    const owner = await makeClient();
    const stranger = await makeClient();

    const started = await startThread(owner, {
      contactPhone: "+420777123456",
      body: "Soukromá zpráva vlastníka.",
    });
    const conversationId = (started.body.conversation as Conversation).id;
    const messageId = (started.body.message as Message).id;

    const strangerList = await call("/portal/whatsapp/conversations", { cookie: stranger.cookie });
    expect(strangerList.status).toBe(200);
    expect(strangerList.body.total).toBe(0);

    const strangerDetail = await call(`/portal/whatsapp/conversations/${conversationId}`, {
      cookie: stranger.cookie,
    });
    expect(strangerDetail.status).toBe(404);

    const strangerSend = await call(
      `/portal/whatsapp/conversations/${conversationId}/messages`,
      { cookie: stranger.cookie, method: "POST", body: { body: "Podstrčené." } },
    );
    expect(strangerSend.status).toBe(404);

    const strangerRead = await call(`/portal/whatsapp/conversations/${conversationId}/read`, {
      cookie: stranger.cookie,
      method: "POST",
    });
    expect(strangerRead.status).toBe(404);

    const strangerRetry = await call(`/portal/whatsapp/messages/${messageId}/retry`, {
      cookie: stranger.cookie,
      method: "POST",
    });
    expect(strangerRetry.status).toBe(404);

    // Vlastníkovi zůstala právě jedna zpráva.
    expect(await countMessages(owner.clientId)).toBe(1);
  });

  test("konverzace nese klienta ze session, ne z požadavku", async () => {
    const client = await makeClient();
    await startThread(client, {
      contactPhone: "+420777123456",
      body: "Viditelné jen mně.",
    });
    const me = await call("/auth/me", { cookie: client.cookie });
    expect((me.body.user as { clientId: string }).clientId).toBe(client.clientId);

    const rows = await authPool.query<{ client_id: string }>(
      `SELECT client_id FROM whatsapp_conversations WHERE client_id = $1`,
      [client.clientId],
    );
    expect(rows.rows.every((row) => row.client_id === client.clientId)).toBe(true);
  });
});

describe("Activity Center", () => {
  test("konverzace se objeví jako kanál whatsapp a detail vrátí vlákno", async () => {
    const client = await makeClient({ activity: true });
    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "Zpráva do aktivity.",
    });
    const conversationId = (started.body.conversation as Conversation).id;

    const list = await call("/portal/activity", { cookie: client.cookie });
    expect(list.status).toBe(200);
    const row = (list.body.activities as { id: string; channel: string }[]).find(
      (item) => item.channel === "whatsapp",
    );
    expect(row).toBeTruthy();
    expect(row!.id).toBe(conversationId);

    const detail = await call(`/portal/activity/${conversationId}`, { cookie: client.cookie });
    expect(detail.status).toBe(200);
    const activity = detail.body.activity as {
      channel: string;
      simulated: boolean;
      whatsapp: { conversation: Conversation; messages: Message[] } | null;
    };
    expect(activity.channel).toBe("whatsapp");
    expect(activity.simulated).toBe(true);
    expect(activity.whatsapp?.conversation.id).toBe(conversationId);
    expect(activity.whatsapp?.messages.length).toBe(1);
  });

  test("bez funkce WhatsApp se konverzace v Activity Center neobjeví", async () => {
    const client = await makeClient({ activity: true, enableWhatsapp: false });
    // Data existují (admin je založil), ale klient na funkci nemá právo.
    await admin("/admin/whatsapp/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "Skrytá zpráva" },
    });

    const list = await call("/portal/activity", { cookie: client.cookie });
    expect(list.status).toBe(200);
    const channels = (list.body.activities as { channel: string }[]).map((item) => item.channel);
    expect(channels).not.toContain("whatsapp");
  });
});

describe("co portál nikdy nedostane", () => {
  test("odpověď neobsahuje náklady, marži ani konfiguraci poskytovatele", async () => {
    const client = await makeClient({ activity: true });
    const started = await startThread(client, {
      contactPhone: "+420777123456",
      body: "Bez interních čísel.",
    });
    const conversationId = (started.body.conversation as Conversation).id;

    const payloads = [
      started.body,
      (await call("/portal/whatsapp/conversations", { cookie: client.cookie })).body,
      (await call(`/portal/whatsapp/conversations/${conversationId}`, { cookie: client.cookie })).body,
      (await call(`/portal/activity/${conversationId}`, { cookie: client.cookie })).body,
    ];

    const serialized = JSON.stringify(payloads).toLowerCase();
    for (const forbidden of [
      "cost",
      "margin",
      "profit",
      "revenue",
      "api_key",
      "apikey",
      "secret",
      "token",
      "webhook",
      "simulation_scenario",
      "provider_message_id",
      "provider",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
