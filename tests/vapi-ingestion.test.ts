/**
 * Vapi → Activity Center: pipeline, bezpečnost a oprávnění.
 *
 * Payloady v testech vycházejí z dokumentace Vapi (server-url/events,
 * server-url/end-of-call-report) – obálka `{ message: … }`, pole
 * `startedAt`/`endedAt`/`endedReason`, `artifact.transcript`,
 * `artifact.messages`, `artifact.recordingUrl`, `artifact.presignedMonoUrl`,
 * `artifact.presignedUrlsExpiresAt`, `call.id`, `call.type`, `customer.number`,
 * `assistant.id`. Nic není vymyšlené nad rámec dokumentace.
 *
 * Co testy hlídají:
 *   1. podpis/token a odmítnutí neověřeného požadavku,
 *   2. idempotence (stejná událost dvakrát = jeden hovor),
 *   3. pozdní přepis a nahrávka doplní existující záznam,
 *   4. neznámý asistent se uloží jako ignored a nic nezapíše,
 *   5. cizí hovor nejde přečíst ani stáhnout,
 *   6. přepis a nahrávka mají samostatná oprávnění,
 *   7. presigned URL se nikam neukládá.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";
import { ingestVapiMessage, looksSigned, scrubPayload } from "../server/vapi-ingest";
import { outcomeFromEndedReason } from "../server/vapi-ingest";

const SECRET = "test-vapi-secret";
process.env.VAPI_WEBHOOK_SECRET = SECRET;
delete process.env.VAPI_WEBHOOK_TOKEN;

let app: TestServer;
const created: string[] = [];
const PASSWORD = "VapiTest123!";

beforeAll(async () => {
  app = await startTestServer();
});

afterEach(async () => {
  while (created.length) {
    const id = created.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await authPool.query(`DELETE FROM webhook_deliveries WHERE call_external_id LIKE $1`, [`vt-${id.slice(0, 8)}%`]);
    await cleanupClient(id);
  }
});

afterAll(async () => {
  await app.close();
});

async function makeClient(options: { calls?: number } = {}) {
  const client = await createTestClient({ ...options, password: PASSWORD });
  created.push(client.clientId);
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: client.email, password: PASSWORD }),
  });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { ...client, cookie };
}

/** Podepíše tělo stejně jako Vapi: HMAC-SHA256 nad `{timestamp}.{body}`. */
function signed(body: string, timestamp = Date.now(), secret = SECRET) {
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return { "x-timestamp": String(timestamp), "x-signature": signature };
}

async function post(event: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(event);
  const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...signed(body), ...headers },
    body,
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

async function enable(clientId: string, keys: string[]) {
  for (const key of keys) {
    const response = await fetch(`${app.baseUrl}/api/admin/clients/${clientId}/features/${key}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: app.cookie },
      body: JSON.stringify({ enabled: true }),
    });
    if (response.status !== 200) throw new Error(`zapnutí ${key} selhalo (${response.status})`);
  }
}

/** End-of-call-report podle dokumentace, s krátkým, čitelným obsahem. */
function endOfCall(options: {
  callId: string;
  assistantId: string;
  startedAt?: string;
  endedAt?: string;
  endedReason?: string;
  type?: string;
  caller?: string;
  transcript?: string | null;
  messages?: unknown[] | null;
  recordingUrl?: string | null;
  presigned?: string | null;
  summary?: string | null;
  timestamp?: number;
}) {
  const artifact: Record<string, unknown> = {};
  if (options.transcript !== null) artifact.transcript = options.transcript ?? "AI: Dobrý den.\nUser: Dobrý den, chci objednat.";
  if (options.messages !== null) {
    artifact.messages = options.messages ?? [
      { role: "bot", message: "Dobrý den.", secondsFromStart: 0.4 },
      { role: "user", message: "Chci objednat.", secondsFromStart: 3.1 },
    ];
  }
  if (options.recordingUrl !== null) artifact.recordingUrl = options.recordingUrl ?? "https://storage.vapi.test/private/rec.mp3";
  if (options.presigned !== null) {
    artifact.presignedMonoUrl = options.presigned ?? "https://storage.vapi.test/presigned/rec.mp3?token=abc";
    artifact.presignedUrlsExpiresAt = "2026-12-07T23:00:00.000Z";
  }

  return {
    message: {
      type: "end-of-call-report",
      timestamp: options.timestamp ?? Date.now(),
      endedReason: options.endedReason ?? "assistant-ended-call",
      startedAt: options.startedAt ?? "2026-12-07T10:00:00.000Z",
      endedAt: options.endedAt ?? "2026-12-07T10:02:05.000Z",
      artifact,
      analysis: { summary: options.summary ?? "Zákazník se objednal." },
      call: { id: options.callId, type: options.type ?? "inboundPhoneCall", status: "ended" },
      assistant: { id: options.assistantId },
      customer: { number: options.caller ?? "+420777111222" },
    },
  };
}

async function callsOf(clientId: string) {
  const { rows } = await authPool.query<Record<string, unknown>>(
    `SELECT id, caller_number, recipient_number, direction, started_at, ended_at,
            duration_seconds, outcome, call_status, summary, transcript,
            transcript_messages, recording_ref, data_origin
       FROM calls WHERE client_id = $1 ORDER BY started_at`,
    [clientId],
  );
  return rows;
}

/* ------------------------------ autentizace -------------------------------- */

describe("autentizace webhooku", () => {
  test("bez podpisu je 401 a nic se nezapíše", async () => {
    const client = await makeClient();
    const event = endOfCall({ callId: `vt-${randomUUID()}`, assistantId: "vapi-test-" });
    const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
    expect(response.status).toBe(401);
    expect(await callsOf(client.clientId)).toHaveLength(0);
  });

  test("špatný podpis je 401", async () => {
    const event = endOfCall({ callId: `vt-${randomUUID()}`, assistantId: "x" });
    const body = JSON.stringify(event);
    const result = await post(event, signed(body, Date.now(), "jiné-tajemství"));
    expect(result.status).toBe(401);
  });

  test("starý podpis je odmítnut (replay)", async () => {
    const event = endOfCall({ callId: `vt-${randomUUID()}`, assistantId: "x" });
    const body = JSON.stringify(event);
    // Mimo toleranci 5 minut.
    const result = await post(event, signed(body, Date.now() - 10 * 60 * 1000));
    expect(result.status).toBe(401);
  });

  test("neplatné tělo je 400, ale ověřené", async () => {
    const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signed("{}") },
      body: "{}",
    });
    expect(response.status).toBe(400);
  });
});

/* ------------------------------- zpracování -------------------------------- */

describe("zpracování hovoru", () => {
  test("end-of-call-report vytvoří hovor se všemi daty", async () => {
    const client = await makeClient();
    const callId = `vt-${randomUUID()}`;
    const result = await post(
      endOfCall({ callId, assistantId: `vapi-test-${client.email.split("@")[0]}`.replace("vapi-test-", `vapi-test-`) }),
    );
    // Asistent v testovacím klientovi má external_id `vapi-test-<suffix>`.
    const assistantExternalId = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;
    const second = await post(endOfCall({ callId: `vt-${randomUUID()}`, assistantId: assistantExternalId }));

    expect(second.status).toBe(200);
    expect(second.body.status).toBe("processed");

    const calls = await callsOf(client.clientId);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.caller_number).toBe("+420777111222");
    expect(call.direction).toBe("inbound");
    expect(call.duration_seconds).toBe(125);
    expect(call.outcome).toBe("answered");
    expect(call.summary).toBe("Zákazník se objednal.");
    expect(String(call.transcript)).toContain("Dobrý den");
    expect(Array.isArray(call.transcript_messages)).toBe(true);
    expect(call.data_origin).toBe("production");
    // Neznámý asistent v prvním požadavku nesmí založit hovor.
    expect(result.status).toBe(200);
  });

  test("opakované doručení nevytvoří duplicitu", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;

    // Stejné `timestamp` = stejné doručení (Vapi retry zachovává timestamp).
    const event = endOfCall({ callId: `vt-${randomUUID()}`, assistantId: external, timestamp: 1_800_000_000_000 });
    const first = await post(event);
    const second = await post(event);

    expect(first.body.status).toBe("processed");
    expect(second.body.status).toBe("ignored");
    expect(await callsOf(client.clientId)).toHaveLength(1);
  });

  test("souběžné doručení stejné události vytvoří jeden hovor", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;

    const event = endOfCall({ callId: `vt-${randomUUID()}`, assistantId: external, timestamp: 1_900_000_000_000 });
    const results = await Promise.all([post(event), post(event), post(event)]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await callsOf(client.clientId)).toHaveLength(1);
  });

  test("neznámý asistent je ignorován a nic nezapíše", async () => {
    const client = await makeClient();
    const result = await post(endOfCall({ callId: `vt-${randomUUID()}`, assistantId: `neexistuje-${randomUUID()}` }));
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("ignored");
    expect(await callsOf(client.clientId)).toHaveLength(0);
  });

  test("status-update bez konce založí průběžný záznam a nevyžaduje výsledek", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;

    const result = await post({
      message: {
        type: "status-update",
        status: "in-progress",
        timestamp: Date.now(),
        startedAt: "2026-12-07T11:00:00.000Z",
        call: { id: `vt-${randomUUID()}`, type: "outboundPhoneCall" },
        assistant: { id: external },
        customer: { number: "+420111222333" },
      },
    });
    expect(result.body.status).toBe("processed");

    const calls = await callsOf(client.clientId);
    expect(calls).toHaveLength(1);
    expect(calls[0].direction).toBe("outbound");
    expect(calls[0].call_status).toBe("in-progress");
    // Výsledek ještě neznáme – nesmíme ho vymyslet.
    expect(calls[0].outcome).toBeNull();
  });

  test("pozdní přepis doplní existující hovor", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;
    const callId = `vt-${randomUUID()}`;

    // Nejdřív dorazí konec bez přepisu.
    await post(endOfCall({ callId, assistantId: external, transcript: null, messages: null }));
    expect((await callsOf(client.clientId))[0].transcript).toBeNull();

    // Později přepis jako samostatná zpráva `transcript`.
    const late = await post({
      message: {
        type: "transcript",
        timestamp: Date.now() + 1000,
        artifact: { transcript: "AI: Pozdní přepis.", messages: [{ role: "bot", message: "Pozdní přepis." }] },
        call: { id: callId, type: "inboundPhoneCall" },
        assistant: { id: external },
      },
    });
    expect(late.body.status).toBe("processed");

    const call = (await callsOf(client.clientId))[0];
    expect(call.transcript).toBe("AI: Pozdní přepis.");
    expect(call.transcript_messages).not.toBeNull();
  });

  test("pozdní nahrávka doplní existující hovor", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;
    const callId = `vt-${randomUUID()}`;

    await post(endOfCall({ callId, assistantId: external, recordingUrl: null, presigned: null }));
    expect((await callsOf(client.clientId))[0].recording_ref).toBeNull();

    await post(
      endOfCall({
        callId,
        assistantId: external,
        timestamp: Date.now() + 5000,
        transcript: null,
        messages: null,
      }),
    );

    const call = (await callsOf(client.clientId))[0];
    expect(call.recording_ref).toBe("https://storage.vapi.test/private/rec.mp3");
    // Nahrávka dorazila, ale hovor zůstal jeden.
    expect(await callsOf(client.clientId)).toHaveLength(1);
  });

  test("presigned URL se nikdy neuloží", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;

    await post(endOfCall({ callId: `vt-${randomUUID()}`, assistantId: external }));

    const { rows } = await authPool.query<{ payload: string }>(
      `SELECT payload::text FROM webhook_deliveries WHERE call_external_id LIKE 'vt-%' ORDER BY received_at DESC LIMIT 1`,
    );
    expect(rows[0].payload).not.toContain("presigned/rec.mp3");
    expect(rows[0].payload).not.toContain("token=abc");
    expect(rows[0].payload).toContain("[redacted]");

    const call = (await callsOf(client.clientId))[0];
    expect(JSON.stringify(call)).not.toContain("presigned");
  });

  test("délka a čas se počítají z ISO časů v UTC", async () => {
    const client = await makeClient();
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;

    await post(
      endOfCall({
        callId: `vt-${randomUUID()}`,
        assistantId: external,
        startedAt: "2026-12-07T09:15:00.000Z",
        endedAt: "2026-12-07T09:16:30.500Z",
      }),
    );

    const call = (await callsOf(client.clientId))[0];
    // 90,5 s → 91 s (zaokrouhleno na celé sekundy).
    expect(call.duration_seconds).toBe(91);
    expect(new Date(String(call.started_at)).toISOString()).toBe("2026-12-07T09:15:00.000Z");
  });
});

/* ------------------------------- oprávnění --------------------------------- */

describe("přepis a nahrávka v portálu", () => {
  async function seeded(keys: string[]) {
    const client = await makeClient();
    await enable(client.clientId, ["activity_center", ...keys]);
    const external = (
      await authPool.query<{ external_id: string }>(`SELECT external_id FROM assistants WHERE client_id = $1`, [
        client.clientId,
      ])
    ).rows[0].external_id;
    const callId = `vt-${randomUUID()}`;
    await post(endOfCall({ callId, assistantId: external }));

    const list = await fetch(`${app.baseUrl}/api/portal/activity`, { headers: { Cookie: client.cookie } });
    const body = (await list.json()) as { activities: { id: string }[] };
    return { client, callId, id: body.activities[0].id };
  }

  test("bez oprávnění se přepis nevrací a recordingUrl je null", async () => {
    const { client, id } = await seeded([]);
    const response = await fetch(`${app.baseUrl}/api/portal/activity/${id}`, { headers: { Cookie: client.cookie } });
    const raw = await response.text();
    const activity = (JSON.parse(raw) as { activity: Record<string, unknown> }).activity;
    expect(activity.transcript).toBeNull();
    expect(activity.recordingUrl).toBeNull();
    expect(raw).not.toContain("Dobrý den, chci objednat");
  });

  test("s oprávněním přepisu se vrací text i strukturované zprávy", async () => {
    const { client, id } = await seeded(["call_transcripts"]);
    const response = await fetch(`${app.baseUrl}/api/portal/activity/${id}`, { headers: { Cookie: client.cookie } });
    const activity = ((await response.json()) as { activity: Record<string, unknown> }).activity;
    expect(String(activity.transcript)).toContain("Dobrý den");
  });

  test("s oprávněním nahrávky se vrací proxy odkaz, ne URL poskytovatele", async () => {
    const { client, id } = await seeded(["call_recordings"]);
    const response = await fetch(`${app.baseUrl}/api/portal/activity/${id}`, { headers: { Cookie: client.cookie } });
    const raw = await response.text();
    const activity = (JSON.parse(raw) as { activity: Record<string, unknown> }).activity;

    expect(activity.recordingUrl).toBe(`/api/portal/activity/${id}/recording`);
    // Původní adresa ani presigned odkaz nesmí prosáknout.
    expect(raw).not.toContain("storage.vapi.test");
    expect(raw).not.toContain("presigned");
  });

  test("cizí hovor nejde přečíst ani stáhnout", async () => {
    const a = await seeded(["call_transcripts", "call_recordings"]);
    const b = await makeClient();

    for (const path of [`/api/portal/activity/${a.id}`, `/api/portal/activity/${a.id}/recording`]) {
      const response = await fetch(`${app.baseUrl}${path}`, { headers: { Cookie: b.cookie } });
      expect(response.status).toBe(403);
    }
  });

  test("bez oprávnění nahrávky je proxy 404, i když nahrávka existuje", async () => {
    const { client, id } = await seeded([]);
    const response = await fetch(`${app.baseUrl}/api/portal/activity/${id}/recording`, {
      headers: { Cookie: client.cookie },
    });
    expect(response.status).toBe(404);
  });

  test("při vypnuté Activity Center je proxy i detail 403", async () => {
    const { client, id } = await seeded(["call_recordings"]);
    await fetch(`${app.baseUrl}/api/admin/clients/${client.clientId}/features/activity_center`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: app.cookie },
      body: JSON.stringify({ enabled: false }),
    });

    for (const path of [`/api/portal/activity/${id}`, `/api/portal/activity/${id}/recording`]) {
      const response = await fetch(`${app.baseUrl}${path}`, { headers: { Cookie: client.cookie } });
      expect(response.status).toBe(403);
    }
  });

  test("nepřihlášený na proxy nemá přístup", async () => {
    const { id } = await seeded(["call_recordings"]);
    const response = await fetch(`${app.baseUrl}/api/portal/activity/${id}/recording`);
    expect(response.status).toBe(401);
  });
});

/* -------------------------- čisté funkce a evidence ------------------------ */

describe("mapování výsledku a evidence", () => {
  test("endedReason se mapuje na číselník, neznámý bez konverzace je missed", () => {
    expect(outcomeFromEndedReason("assistant-ended-call", true)).toBe("answered");
    expect(outcomeFromEndedReason("customer-did-not-answer", false)).toBe("missed");
    expect(outcomeFromEndedReason("customer-busy", false)).toBe("missed");
    expect(outcomeFromEndedReason("assistant-forwarded-call", true)).toBe("transferred");
    expect(outcomeFromEndedReason("voicemail", false)).toBe("voicemail");
    expect(outcomeFromEndedReason(null, false)).toBe("missed");
  });

  test("scrubPayload odstraní presigned URL a ponechá ostatní pole", () => {
    const scrubbed = scrubPayload({
      type: "end-of-call-report",
      artifact: {
        transcript: "text",
        recordingUrl: "https://x/rec.mp3",
        presignedMonoUrl: "https://x/p.mp3",
        presignedUrlsExpiresAt: "2026-01-01T00:00:00Z",
        messages: [],
      },
    });
    const artifact = scrubbed.artifact as Record<string, unknown>;
    expect(artifact.transcript).toBe("text");
    expect(artifact.recordingUrl).toBe("[redacted]");
    expect(artifact.presignedMonoUrl).toBe("[redacted]");
  });

  test("podepsaná URL se pozná a neuloží se jako reference", () => {
    // Regrese: presigned odkaz v query stringu nesmí skončit v `recording_ref`,
    // jinak by v záloze zůstal trvalý credential.
    expect(looksSigned("https://s3.example.cz/rec.mp3?X-Amz-Signature=abc&Expires=123")).toBe(true);
    expect(looksSigned("https://s3.example.cz/rec.mp3?token=abc")).toBe(true);
    expect(looksSigned("https://storage.vapi.ai/recording/abc.mp3")).toBe(false);
    // Podobný text v cestě, ne v query, není podpis.
    expect(looksSigned("https://storage.vapi.ai/token/abc.mp3")).toBe(false);
  });

  test("neznámý typ zprávy se uloží jako ignored", async () => {
    const outcome = await ingestVapiMessage({ type: "tool-calls", call: { id: `vt-${randomUUID()}` } });
    expect(outcome.status).toBe("ignored");
  });
});

/* ------------------------- zúčtování hovoru -------------------------- */

async function assistantExternalIdOf(clientId: string): Promise<string> {
  const { rows } = await authPool.query<{ external_id: string }>(
    `SELECT external_id FROM assistants WHERE client_id = $1 LIMIT 1`,
    [clientId],
  );
  return rows[0].external_id;
}

async function usageOf(clientId: string) {
  const { rows } = await authPool.query<Record<string, unknown>>(
    `SELECT external_id, service, event_type, quantity, unit, amount_czk
       FROM usage_events WHERE client_id = $1 ORDER BY occurred_at`,
    [clientId],
  );
  return rows;
}

describe("zúčtování end-of-call do rozpočtu", () => {
  test("end-of-call zapíše usage v minutách (sazba klienta)", async () => {
    const client = await makeClient();
    const callId = `vt-${randomUUID()}`;
    const result = await post(
      endOfCall({ callId, assistantId: await assistantExternalIdOf(client.clientId) }),
    );
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("processed");
    const usage = await usageOf(client.clientId);
    expect(usage).toHaveLength(1);
    expect(usage[0].external_id).toBe(`vapi:call:${callId}`);
    expect(usage[0].service).toBe("vapi");
    // Výchozí tvar má 125 s hovoru; množství se ukládá zaokrouhlené na 3 místa.
    expect(Number(usage[0].quantity)).toBeCloseTo(125 / 60, 2);
    expect(Number(usage[0].amount_czk)).toBeGreaterThan(0);
  });

  test("duplicitní end-of-call nezapíše usage ani hovor podruhé", async () => {
    const client = await makeClient();
    const callId = `vt-${randomUUID()}`;
    const event = endOfCall({ callId, assistantId: await assistantExternalIdOf(client.clientId) });
    expect((await post(event)).status).toBe(200);
    expect((await post(event)).status).toBe(200);
    expect(await usageOf(client.clientId)).toHaveLength(1);
    expect(await callsOf(client.clientId)).toHaveLength(1);
  });

  test("neukončený status-update usage nezapíše", async () => {
    const client = await makeClient();
    const callId = `vt-${randomUUID()}`;
    const result = await post({
      message: {
        type: "status-update",
        status: "in-progress",
        timestamp: Date.now(),
        call: { id: callId, type: "inboundPhoneCall", status: "in-progress" },
        assistant: { id: await assistantExternalIdOf(client.clientId) },
      },
    });
    expect(result.status).toBe(200);
    expect(await usageOf(client.clientId)).toHaveLength(0);
  });

  test("neplatná tolerance v env nespadne na NaN – replay okno drží default", async () => {
    const { webhookAuthConfig } = await import("../server/vapi-webhook");
    const parsed = (v?: string) =>
      webhookAuthConfig({ VAPI_WEBHOOK_TOLERANCE_MS: v } as NodeJS.ProcessEnv).toleranceMs;
    expect(parsed("abc")).toBe(5 * 60 * 1000);
    expect(parsed("0")).toBe(5 * 60 * 1000);
    expect(parsed("-10")).toBe(5 * 60 * 1000);
    expect(parsed("900000")).toBe(900000);
  });
});
