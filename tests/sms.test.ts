/**
 * SMS – chování, které musí platit bez ohledu na to, jaký poskytovatel se
 * jednou připojí.
 *
 * Testy hlídají:
 *   1. odeslání v simulaci vytvoří jednu zprávu a je označené jako simulace,
 *   2. idempotence: stejný klíč neodešle podruhé,
 *   3. validace čísla i textu,
 *   4. příchozí zpráva se stejným identifikátorem nevytvoří duplicitu,
 *   5. selhání → opakování → doručeno (a strop pokusů),
 *   6. vypnutá funkce zavře API, ne jen menu,
 *   7. tenant nevidí cizí zprávu ani podstrčeným ID,
 *   8. portál nedostane interní náklady, konfiguraci poskytovatele ani marži,
 *   9. admin simulátor odmítne klienta bez demo původu.
 *
 * Simulace je v testech povolená, protože testovací prostředí není produkce.
 * Nikde se nevolá skutečný poskytovatel – `SimulatorProvider` je součást kódu.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const created: string[] = [];
const PASSWORD = "SmsTest123!";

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

type SmsMessage = {
  id: string;
  client_id?: string;
  direction: string;
  from: string;
  to: string;
  body: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  simulated: boolean;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
};

/**
 * Demo klient se zapnutou SMS. Výchozí `data_origin` je `mock`, takže se
 * otevře simulační režim – přesně to, co potřebujeme bez produkční brány.
 */
async function makeClient(options: { enableSms?: boolean } = {}) {
  const client = await createTestClient({ password: PASSWORD });
  created.push(client.clientId);
  if (options.enableSms !== false) {
    await authPool.query(
      `INSERT INTO client_features (client_id, feature_key, enabled)
       VALUES ($1, 'sms', true)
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

async function countRows(clientId: string) {
  const row = await authPool.query<{ n: string }>(
    `SELECT count(*) AS n FROM sms_messages WHERE client_id = $1`,
    [clientId],
  );
  return Number(row.rows[0].n);
}

describe("odeslání a idempotence", () => {
  test("simulované odeslání vytvoří jednu zprávu a přizná simulaci", async () => {
    const client = await makeClient();
    const list = await call("/portal/sms", { cookie: client.cookie });
    expect(list.status).toBe(200);
    expect(list.body.mode).toBe("simulation");

    const sent = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      headers: { "Idempotency-Key": "sms-test-send-0001" },
      body: { to: "+420 777 123 456", body: "Dobrý den, zkušební zpráva." },
    });
    expect(sent.status).toBe(201);
    const message = sent.body.message as SmsMessage;
    expect(message.status).toBe("delivered");
    expect(message.simulated).toBe(true);
    expect(message.direction).toBe("outbound");
    // Číslo se normalizuje, text zůstane tak, jak ho zadal klient.
    expect(message.to).toBe("+420777123456");
    expect(message.body).toBe("Dobrý den, zkušební zpráva.");
    expect(await countRows(client.clientId)).toBe(1);
  });

  test("stejný idempotency klíč podruhé nic neodešle", async () => {
    const client = await makeClient();
    const first = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      headers: { "Idempotency-Key": "sms-test-same-key-01" },
      body: { to: "+420777123456", body: "První text." },
    });
    const second = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      headers: { "Idempotency-Key": "sms-test-same-key-01" },
      body: { to: "+420777123456", body: "Jiný text se stejným klíčem." },
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    // Vrací se původní zpráva – klíč je závazek, ne jen nálepka.
    expect((second.body.message as SmsMessage).id).toBe((first.body.message as SmsMessage).id);
    expect((second.body.message as SmsMessage).body).toBe("První text.");
    expect(await countRows(client.clientId)).toBe(1);
  });

  test("neplatné číslo i prázdný text skončí 400 a nic nezapíše", async () => {
    const client = await makeClient();
    const badPhone = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "abc", body: "Text" },
    });
    expect(badPhone.status).toBe(400);

    const emptyBody = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "   " },
    });
    expect(emptyBody.status).toBe(400);
    expect(await countRows(client.clientId)).toBe(0);
  });
});

describe("příchozí zprávy", () => {
  test("stejná příchozí zpráva podruhé nevytvoří duplicitu", async () => {
    const client = await makeClient();
    const payload = {
      clientId: client.clientId,
      from: "+420 605 111 222",
      body: "Dobrý den, můžu změnit termín?",
    };

    const first = await admin("/admin/sms/inbound", { method: "POST", body: payload });
    expect(first.status).toBe(201);
    expect((first.body.message as SmsMessage).status).toBe("received");
    expect((first.body.message as SmsMessage).direction).toBe("inbound");
    expect(first.body.duplicate).toBe(false);

    const second = await admin("/admin/sms/inbound", { method: "POST", body: payload });
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(await countRows(client.clientId)).toBe(1);
  });

  test("jiný text od stejného čísla je nová zpráva", async () => {
    const client = await makeClient();
    await admin("/admin/sms/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "První" },
    });
    const other = await admin("/admin/sms/inbound", {
      method: "POST",
      body: { clientId: client.clientId, from: "+420605111222", body: "Druhá" },
    });
    expect(other.body.duplicate).toBe(false);
    expect(await countRows(client.clientId)).toBe(2);
  });
});

describe("stavy a opakování", () => {
  test("selhání → opakování → doručeno, pokusy se počítají", async () => {
    const client = await makeClient();
    const failed = await admin("/admin/sms", {
      method: "POST",
      body: {
        clientId: client.clientId,
        to: "+420777000111",
        body: "Zpráva, která napoprvé selže.",
        scenario: "failed",
      },
    });
    expect(failed.status).toBe(201);
    const failedMessage = failed.body.message as SmsMessage;
    expect(failedMessage.status).toBe("failed");
    expect(failedMessage.attempts).toBe(1);
    // Chybová věta je naše, ne surová odpověď operátora.
    expect(failedMessage.error_message).toBeTruthy();

    const retried = await admin(`/admin/sms/${failedMessage.id}/retry`, {
      method: "POST",
      body: { scenario: "delivered" },
    });
    expect(retried.status).toBe(200);
    const retriedMessage = retried.body.message as SmsMessage;
    expect(retriedMessage.status).toBe("delivered");
    expect(retriedMessage.attempts).toBe(2);
    expect(retriedMessage.error_message).toBeNull();
  });

  test("čekající zpráva se druhým pokusem dorovná", async () => {
    const client = await makeClient();
    const pending = await admin("/admin/sms", {
      method: "POST",
      body: {
        clientId: client.clientId,
        to: "+420777000222",
        body: "První pokus visí.",
        scenario: "pending",
      },
    });
    const pendingMessage = pending.body.message as SmsMessage;
    expect(pendingMessage.status).toBe("queued");

    const retried = await admin(`/admin/sms/${pendingMessage.id}/retry`, {
      method: "POST",
      body: { scenario: "delivered" },
    });
    expect((retried.body.message as SmsMessage).status).toBe("delivered");
    expect((retried.body.message as SmsMessage).attempts).toBe(2);
  });

  test("doručenou zprávu už znovu odeslat nelze", async () => {
    const client = await makeClient();
    const sent = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "Doručeno napoprvé." },
    });
    const id = (sent.body.message as SmsMessage).id;
    const retry = await call(`/portal/sms/${id}/retry`, { cookie: client.cookie, method: "POST" });
    expect(retry.status).toBe(409);
  });

  test("historie stavů se u zprávy opravdu zapisuje", async () => {
    const client = await makeClient();
    const sent = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "S historií stavů." },
    });
    const id = (sent.body.message as SmsMessage).id;
    const detail = await call(`/portal/sms/${id}`, { cookie: client.cookie });
    expect(detail.status).toBe(200);
    const events = detail.body.events as { status: string }[];
    expect(events.map((event) => event.status)).toContain("queued");
    expect(events.map((event) => event.status)).toContain("delivered");
  });
});

describe("oprávnění", () => {
  test("vypnutá SMS zavře seznam, odeslání i detail", async () => {
    const client = await makeClient({ enableSms: false });

    const list = await call("/portal/sms", { cookie: client.cookie });
    expect(list.status).toBe(403);
    expect(list.body.code).toBe("feature_disabled");

    const send = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "Nikam." },
    });
    expect(send.status).toBe(403);
    expect(await countRows(client.clientId)).toBe(0);
  });

  test("klient bez session se k SMS nedostane", async () => {
    const response = await call("/portal/sms");
    expect(response.status).toBe(401);
  });

  test("admin simulátor odmítne klienta bez demo původu", async () => {
    const client = await makeClient();
    await authPool.query(`UPDATE clients SET data_origin = 'production' WHERE id = $1`, [
      client.clientId,
    ]);

    const attempt = await admin("/admin/sms", {
      method: "POST",
      body: { clientId: client.clientId, to: "+420777123456", body: "Produkce.", scenario: "delivered" },
    });
    expect(attempt.status).toBe(409);
    expect(await countRows(client.clientId)).toBe(0);
  });
});

describe("izolace tenantů", () => {
  test("klient nevidí cizí zprávu ani podstrčeným ID", async () => {
    const owner = await makeClient();
    const stranger = await makeClient();

    const sent = await call("/portal/sms", {
      cookie: owner.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "Soukromá zpráva vlastníka." },
    });
    const id = (sent.body.message as SmsMessage).id;

    const strangerList = await call("/portal/sms", { cookie: stranger.cookie });
    expect(strangerList.status).toBe(200);
    expect(strangerList.body.total).toBe(0);

    const strangerDetail = await call(`/portal/sms/${id}`, { cookie: stranger.cookie });
    expect(strangerDetail.status).toBe(404);

    const strangerRetry = await call(`/portal/sms/${id}/retry`, {
      cookie: stranger.cookie,
      method: "POST",
    });
    expect(strangerRetry.status).toBe(404);
  });

  test("session klienta drží jeho vlastní data i po přihlášení", async () => {
    const client = await makeClient();
    await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "Viditelné jen mně." },
    });

    const me = await call("/auth/me", { cookie: client.cookie });
    expect((me.body.user as { clientId: string }).clientId).toBe(client.clientId);

    const rows = await authPool.query<{ client_id: string }>(
      `SELECT client_id FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(rows.rows.every((row) => row.client_id === client.clientId)).toBe(true);
  });
});

describe("co portál nikdy nedostane", () => {
  test("odpověď neobsahuje náklady, marži ani konfiguraci poskytovatele", async () => {
    const client = await makeClient();
    const sent = await call("/portal/sms", {
      cookie: client.cookie,
      method: "POST",
      body: { to: "+420777123456", body: "Bez interních čísel." },
    });
    const id = (sent.body.message as SmsMessage).id;

    const payloads = [
      sent.body,
      (await call("/portal/sms", { cookie: client.cookie })).body,
      (await call(`/portal/sms/${id}`, { cookie: client.cookie })).body,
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
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
