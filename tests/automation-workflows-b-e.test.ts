/**
 * Fáze 2D – Stage 3: workflow B (WhatsApp) a E (naplánovaný odchozí hovor).
 *
 * Testy jsou záměrně samostatné: každý klient je nový, žádný test nespí a
 * žádný se nespoléhá na globální frontu. Spuštění se vyzvedávají vlastním
 * `claimFor()` a provedou se explicitně, takže paralelní soubory nemohou
 * ovlivnit výsledek.
 *
 * Co hlídáme:
 *   1. simulace vytvoří právě jednu zprávu / jeden požadavek na hovor,
 *   2. opakovaný podnět ani opakovaný scan nevytvoří druhý,
 *   3. vypnutá funkce nebo kanál znamená `skipped`, ne tichý úspěch,
 *   4. chybějící konfigurace znamená `skipped`,
 *   5. retry se zastaví na `max_attempts`,
 *   6. zrušené ani budoucí spuštění se neprovede,
 *   7. cizí klient nic nevidí,
 *   8. Activity Center má jeden záznam na jednu logickou zprávu / hovor,
 *   9. simulace nevytvoří `usage_events` a nikam nevolá.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { withTenant } from "../server/db";
import { FEATURES } from "../server/features";
import { readyWorkflows } from "../server/automations/registry";
import { createRun, scanClient } from "../server/automations/triggers";
import {
  claimDueRuns,
  executeRun,
  handleFailure,
  cancelRun,
  type ClaimedRun,
} from "../server/automations/engine";
import { getRun } from "../server/automations/automations";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";
const created: string[] = [];
const asClient = (clientId: string) => ({
  userId: SYSTEM_USER_ID,
  role: "client" as const,
  clientId,
});

/**
 * Klient se zapnutou simulací obou kanálů i obou workflowů.
 *
 * Zapínáme i funkce kanálů: `whatsappAccess` a `outboundCallsAccess` se ptají
 * na `whatsapp`, respektive `outbound_calls`. Samotné workflow by nestačilo.
 */
async function makeClient() {
  const client = await createTestClient({});
  created.push(client.clientId);
  await authPool.query(
    `INSERT INTO client_features (client_id, feature_key, enabled)
     VALUES ($1,$2,true), ($1,$3,true), ($1,$4,true), ($1,$5,true)
     ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = true`,
    [
      client.clientId,
      FEATURES.whatsapp,
      FEATURES.outboundCalls,
      FEATURES.whatsappFollowups,
      FEATURES.scheduledCalls,
    ],
  );
  return client;
}

async function configure(
  clientId: string,
  key: string,
  input: { enabled?: boolean; delay?: number; template?: string | null } = {},
) {
  await authPool.query(
    `INSERT INTO client_automations
       (client_id, workflow_key, enabled, delay_seconds, template, max_attempts, watching_since)
     VALUES ($1,$2,$3,$4,$5,3,now() - interval '1 hour')
     ON CONFLICT (client_id, workflow_key) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       delay_seconds = EXCLUDED.delay_seconds,
       template = EXCLUDED.template`,
    [clientId, key, input.enabled ?? true, input.delay ?? 0, input.template ?? null],
  );
}

async function disableFeature(clientId: string, key: string) {
  await authPool.query(
    `UPDATE client_features SET enabled = false WHERE client_id = $1 AND feature_key = $2`,
    [clientId, key],
  );
}

/** Provedený hovor, který je pro workflow B zdrojem podnětu. */
async function insertCompletedCall(clientId: string, caller = "+420777111222") {
  const row = await authPool.query<{ id: string }>(
    `INSERT INTO calls (client_id, external_id, caller_number, direction, started_at,
                        duration_seconds, outcome, data_origin)
     VALUES ($1,$2,$3,'inbound', now() - interval '2 minutes', 42, 'answered', 'mock')
     RETURNING id`,
    [clientId, `call-b-${randomUUID()}`, caller],
  );
  return row.rows[0].id;
}

async function newRun(
  clientId: string,
  key: string,
  input: {
    dedupe?: string;
    phone?: string | null;
    contactName?: string | null;
    sourceCallId?: string | null;
    runAt?: Date;
    context?: Record<string, unknown>;
  } = {},
) {
  return withTenant(asClient(clientId), (q) =>
    createRun(q, {
      clientId,
      workflowKey: key,
      triggerType: input.sourceCallId ? "call.completed" : "manual",
      dedupeKey: input.dedupe ?? `manual:${randomUUID()}`,
      sourceChannel: input.sourceCallId ? "call" : "manual",
      sourceId: input.sourceCallId ?? null,
      phone: input.phone === undefined ? "+420777111222" : input.phone,
      contactName: input.contactName ?? null,
      context: input.context,
      runAt: input.runAt ?? new Date(),
      maxAttempts: 3,
    }),
  );
}

/**
 * Vybere jen spuštění daného klienta. `claimDueRuns` je globální (vybírá
 * práci pro workery), takže v celé sadě může vrátit i cizí řádky – testy je
 * nesmí provádět ani z nich dělat závěr.
 */
async function claimFor(clientId: string, now = new Date(Date.now() + 1000)): Promise<ClaimedRun[]> {
  const runs = await claimDueRuns(200, now);
  return runs.filter((run) => run.client_id === clientId);
}

async function runOne(clientId: string, now?: Date) {
  const runs = await claimFor(clientId, now);
  const outcomes = [];
  for (const run of runs) {
    outcomes.push(await withTenant(asClient(clientId), (q) => executeRun(q, run)));
  }
  return outcomes;
}

async function counts(clientId: string) {
  const row = await authPool.query<{
    messages: number;
    conversations: number;
    outbound: number;
    usage: number;
    runs: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM whatsapp_messages WHERE client_id = $1) AS messages,
       (SELECT count(*)::int FROM whatsapp_conversations WHERE client_id = $1) AS conversations,
       (SELECT count(*)::int FROM outbound_calls WHERE client_id = $1) AS outbound,
       (SELECT count(*)::int FROM usage_events WHERE client_id = $1) AS usage,
       (SELECT count(*)::int FROM automation_runs WHERE client_id = $1) AS runs`,
    [clientId],
  );
  return row.rows[0];
}

beforeAll(async () => {
  await authPool.query("SELECT 1");
});

afterAll(async () => {
  while (created.length) await cleanupClient(created.pop()!);
});

describe("registr Stage 3", () => {
  test("připravené workflow jsou po Stage 4 všechny", () => {
    expect(readyWorkflows().map((wf) => wf.key).sort()).toEqual(
      [
        FEATURES.smsFollowups,
        FEATURES.whatsappFollowups,
        FEATURES.appointmentBooking,
        FEATURES.scheduledCalls,
        FEATURES.crmHandoffs,
      ].sort(),
    );
  });

  test("workflow E má výchozí účel a nevyžaduje šablonu", async () => {
    const workflow = readyWorkflows().find((wf) => wf.key === FEATURES.scheduledCalls)!;
    expect(workflow.action).toBe("outbound_call");
    expect(workflow.requiresTemplate).toBe(false);
    expect(workflow.defaultPurpose).toBeTruthy();
  });
});

describe("workflow B – WhatsApp", () => {
  test("provedení vytvoří jednu zprávu, jedno vlákno a jeden záznam v Activity", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, {
      template: "Dobrý den {jmeno}, ozýváme se k hovoru.",
    });
    const callId = await insertCompletedCall(client.clientId);

    const result = await newRun(client.clientId, FEATURES.whatsappFollowups, {
      sourceCallId: callId,
      contactName: "Jana",
      context: { call_id: callId, started_at: new Date().toISOString() },
    });
    expect(result.created).toBe(true);

    const outcomes = await runOne(client.clientId);
    expect(outcomes).toEqual(["succeeded"]);

    const row = await counts(client.clientId);
    expect(row.messages).toBe(1);
    expect(row.conversations).toBe(1);
    expect(row.outbound).toBe(0);
    expect(row.usage).toBe(0);

    const message = await authPool.query<{
      body: string;
      provider: string;
      data_origin: string;
      status: string;
      idempotency_key: string;
      conversation_id: string;
    }>(`SELECT body, provider, data_origin, status, idempotency_key, conversation_id
          FROM whatsapp_messages WHERE client_id = $1`, [client.clientId]);
    expect(message.rows[0].body).toBe("Dobrý den Jana, ozýváme se k hovoru.");
    // Simulátor je pojmenovaný a data jsou ukázková. Nic nenasvědčuje provozu.
    expect(message.rows[0].provider).toBe("simulator");
    expect(message.rows[0].data_origin).toBe("mock");
    expect(message.rows[0].status).not.toBe("failed");
    expect(message.rows[0].idempotency_key).toMatch(/^auto:.*:wa$/);

    // Activity Center vidí vlákno právě jednou – zpráva není samostatná řádka.
    const activity = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM client_activity
        WHERE client_id = $1 AND channel = 'whatsapp' AND id = $2`,
      [client.clientId, message.rows[0].conversation_id],
    );
    expect(activity.rows[0].n).toBe(1);
  });

  test("scan založí jedno spuštění na proběhlý hovor a podruhé nic", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den {jmeno}." });
    await insertCompletedCall(client.clientId);

    const first = await withTenant(asClient(client.clientId), (q) =>
      scanClient(q, { clientId: client.clientId }),
    );
    expect(first.created).toBe(1);

    const second = await withTenant(asClient(client.clientId), (q) =>
      scanClient(q, { clientId: client.clientId }),
    );
    expect(second.created).toBe(0);

    const row = await counts(client.clientId);
    expect(row.runs).toBe(1);
  });

  test("ruční podnět dvakrát na stejný hovor nevytvoří druhé spuštění", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    const callId = await insertCompletedCall(client.clientId);

    const first = await newRun(client.clientId, FEATURES.whatsappFollowups, {
      sourceCallId: callId,
      dedupe: `call:${callId}`,
    });
    const second = await newRun(client.clientId, FEATURES.whatsappFollowups, {
      sourceCallId: callId,
      dedupe: `call:${callId}`,
    });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);

    await runOne(client.clientId);
    const row = await counts(client.clientId);
    expect(row.runs).toBe(1);
    expect(row.messages).toBe(1);
  });

  test("opakované provedení stejného spuštění nevytvoří druhou zprávu", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    const callId = await insertCompletedCall(client.clientId);
    const result = await newRun(client.clientId, FEATURES.whatsappFollowups, {
      sourceCallId: callId,
    });

    const [claimed] = await claimFor(client.clientId);
    const first = await withTenant(asClient(client.clientId), (q) => executeRun(q, claimed));
    expect(first).toBe("succeeded");

    // Simulace „worker spadl po odeslání“: stejné spuštění se vyzvedne znovu.
    await authPool.query(
      `UPDATE automation_runs SET status = 'running', finished_at = NULL WHERE id = $1`,
      [result.created ? result.id : ""],
    );
    const replay = await withTenant(asClient(client.clientId), (q) => executeRun(q, claimed));
    expect(replay).toBe("succeeded");

    const row = await counts(client.clientId);
    expect(row.messages).toBe(1);
    expect(row.conversations).toBe(1);

    const steps = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM automation_run_steps
        WHERE client_id = $1 AND output_id IS NOT NULL`,
      [client.clientId],
    );
    expect(steps.rows[0].n).toBe(1);
  });

  test("vypnutá funkce WhatsApp znamená skipped a žádnou zprávu", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    await disableFeature(client.clientId, FEATURES.whatsapp);
    await newRun(client.clientId, FEATURES.whatsappFollowups);

    expect(await runOne(client.clientId)).toEqual(["skipped"]);

    const run = await authPool.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].reason).toBe("channel_unavailable");
    const row = await counts(client.clientId);
    expect(row.messages).toBe(0);
  });

  test("vypnuté workflow znamená skipped", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, {
      enabled: false,
      template: "Dobrý den.",
    });
    await newRun(client.clientId, FEATURES.whatsappFollowups);

    expect(await runOne(client.clientId)).toEqual(["skipped"]);
    const run = await authPool.query<{ reason: string }>(
      `SELECT reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].reason).toBe("workflow_disabled");
  });

  test("bez konfigurace se nic neodešle", async () => {
    const client = await makeClient();
    await newRun(client.clientId, FEATURES.whatsappFollowups);

    expect(await runOne(client.clientId)).toEqual(["skipped"]);
    const row = await counts(client.clientId);
    expect(row.messages).toBe(0);
  });

  test("chybějící číslo kontaktu znamená skipped, ne pád", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    await newRun(client.clientId, FEATURES.whatsappFollowups, { phone: null });

    expect(await runOne(client.clientId)).toEqual(["skipped"]);
    const run = await authPool.query<{ reason: string }>(
      `SELECT reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].reason).toBe("missing_recipient");
  });

  test("simulace nezasáhne provozní vlákno", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    await authPool.query(
      `INSERT INTO whatsapp_conversations
         (client_id, contact_phone, contact_name, business_phone, status, data_origin)
       VALUES ($1,'+420777111222','Provozní kontakt','+420111222333','open','production')`,
      [client.clientId],
    );
    await newRun(client.clientId, FEATURES.whatsappFollowups);

    expect(await runOne(client.clientId)).toEqual(["skipped"]);
    const run = await authPool.query<{ reason: string }>(
      `SELECT reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].reason).toBe("conversation_not_simulated");
    const row = await counts(client.clientId);
    expect(row.messages).toBe(0);
  });

  test("během provedení se nikam nevolá přes síť", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    await newRun(client.clientId, FEATURES.whatsappFollowups);

    const original = globalThis.fetch;
    let called = 0;
    globalThis.fetch = (async () => {
      called += 1;
      throw new Error("Test nesmí volat síť.");
    }) as unknown as typeof fetch;
    try {
      expect(await runOne(client.clientId)).toEqual(["succeeded"]);
    } finally {
      globalThis.fetch = original;
    }
    expect(called).toBe(0);
  });
});

describe("workflow E – naplánovaný odchozí hovor", () => {
  test("provedení vytvoří jeden simulační požadavek na hovor", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });
    const result = await newRun(client.clientId, FEATURES.scheduledCalls, {
      context: { purpose: "Připomínka schůzky" },
    });
    expect(result.created).toBe(true);

    expect(await runOne(client.clientId)).toEqual(["succeeded"]);

    const calls = await authPool.query<{
      id: string;
      status: string;
      recipient_phone: string;
      purpose: string;
      provider: string;
      data_origin: string;
      idempotency_key: string;
      scheduled_for: Date | null;
    }>(`SELECT id, status, recipient_phone, purpose, provider, data_origin,
               idempotency_key, scheduled_for
          FROM outbound_calls WHERE client_id = $1`, [client.clientId]);
    expect(calls.rows).toHaveLength(1);
    expect(calls.rows[0].recipient_phone).toBe("+420777111222");
    expect(calls.rows[0].purpose).toBe("Připomínka schůzky");
    expect(calls.rows[0].provider).toBe("simulator");
    expect(calls.rows[0].data_origin).toBe("mock");
    expect(calls.rows[0].idempotency_key).toMatch(/^auto:.*:outbound$/);
    // Termín drží spuštění automatu; požadavek sám je zařazený do fronty.
    expect(calls.rows[0].status).toBe("queued");

    // Jeden záznam v Activity Center, ne dva (požadavek + průběh).
    const activity = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM client_activity
        WHERE client_id = $1 AND channel = 'outbound' AND id = $2`,
      [client.clientId, calls.rows[0].id],
    );
    expect(activity.rows[0].n).toBe(1);

    const row = await counts(client.clientId);
    expect(row.usage).toBe(0);
  });

  test("opakované provedení ani nový podnět nevytvoří druhý hovor", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });
    const result = await newRun(client.clientId, FEATURES.scheduledCalls);
    const runId = result.created ? result.id : "";

    const [claimed] = await claimFor(client.clientId);
    expect(await withTenant(asClient(client.clientId), (q) => executeRun(q, claimed))).toBe(
      "succeeded",
    );

    await authPool.query(
      `UPDATE automation_runs SET status = 'running', finished_at = NULL WHERE id = $1`,
      [runId],
    );
    expect(await withTenant(asClient(client.clientId), (q) => executeRun(q, claimed))).toBe(
      "succeeded",
    );

    const row = await counts(client.clientId);
    expect(row.outbound).toBe(1);

    const steps = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM automation_run_steps
        WHERE client_id = $1 AND output_id IS NOT NULL`,
      [client.clientId],
    );
    expect(steps.rows[0].n).toBe(1);
  });

  test("budoucí spuštění se nevyzvedne, dokud nenastane termín", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });
    const runAt = new Date(Date.now() + 30 * 60_000);
    await newRun(client.clientId, FEATURES.scheduledCalls, { runAt });

    // Claim s „teď“ nesmí vzít budoucnost.
    const tooEarly = await claimFor(client.clientId, new Date());
    expect(tooEarly).toHaveLength(0);

    // Claim po termínu ano – a hovor má `scheduled_for` v budoucnosti.
    // Claim po termínu ano. Hovor se pak zařadí do fronty, protože termín už
    // nastal – plánování zůstává na spuštění, ne na druhé vrstvě.
    const due = await claimFor(client.clientId, new Date(runAt.getTime() + 1000));
    expect(due).toHaveLength(1);
  });

  test("zrušené spuštění se neprovede a nevznikne hovor", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });
    const runAt = new Date(Date.now() + 60 * 60_000);
    const result = await newRun(client.clientId, FEATURES.scheduledCalls, { runAt });
    const runId = result.created ? result.id : "";

    const cancelled = await withTenant(asClient(client.clientId), (q) =>
      cancelRun(q, runId, "Test zrušení."),
    );
    expect(cancelled).not.toBeNull();

    expect(await claimFor(client.clientId, new Date(runAt.getTime() + 1000))).toHaveLength(0);
    const row = await counts(client.clientId);
    expect(row.outbound).toBe(0);

    const steps = await authPool.query<{ kind: string }>(
      `SELECT kind FROM automation_run_steps WHERE run_id = $1`,
      [runId],
    );
    expect(steps.rows.map((step) => step.kind)).toContain("cancel");
  });

  test("vypnutý kanál odchozích hovorů znamená skipped", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });
    await disableFeature(client.clientId, FEATURES.outboundCalls);
    await newRun(client.clientId, FEATURES.scheduledCalls);

    expect(await runOne(client.clientId)).toEqual(["skipped"]);
    const run = await authPool.query<{ reason: string }>(
      `SELECT reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].reason).toBe("channel_unavailable");
    expect((await counts(client.clientId)).outbound).toBe(0);
  });

  test("asistent, který patří jinému klientovi, znamená skipped", async () => {
    const client = await makeClient();
    const other = await makeClient();
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });

    // Konfigurace API cizího asistenta odmítne; kdyby se sem dostal zápisem
    // mimo API, engine ho při provedení nesmí použít.
    await authPool.query(
      `UPDATE client_automations SET assistant_id = $2
        WHERE client_id = $1 AND workflow_key = $3`,
      [client.clientId, other.assistantId, FEATURES.scheduledCalls],
    );
    await newRun(client.clientId, FEATURES.scheduledCalls);

    expect(await runOne(client.clientId)).toEqual(["skipped"]);
    const run = await authPool.query<{ reason: string }>(
      `SELECT reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].reason).toBe("assistant_missing");
    expect((await counts(client.clientId)).outbound).toBe(0);
  });
});

describe("společné chování enginu", () => {
  test("retry se zastaví po max_attempts a označí spuštění jako failed", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    const result = await newRun(client.clientId, FEATURES.whatsappFollowups);
    const runId = result.created ? result.id : "";

    const claimed = await claimFor(client.clientId);
    expect(claimed).toHaveLength(1);
    const run = claimed[0];

    // První dva pokusy se vracejí do fronty s rostoucím odkladem.
    const first = await withTenant(asClient(client.clientId), (q) =>
      handleFailure(q, { ...run, attempts: 1 }, new Error("dočasná chyba")),
    );
    expect(first).toBe("retried");

    const afterRetry = await authPool.query<{ status: string; run_at: Date }>(
      `SELECT status, run_at FROM automation_runs WHERE id = $1`,
      [runId],
    );
    expect(afterRetry.rows[0].status).toBe("scheduled");
    expect(afterRetry.rows[0].run_at.getTime()).toBeGreaterThan(Date.now());

    // Třetí pokus je poslední – běh skončí `failed`, ne dalším retry.
    await authPool.query(
      `UPDATE automation_runs SET status = 'running', attempts = 3 WHERE id = $1`,
      [runId],
    );
    const last = await withTenant(asClient(client.clientId), (q) =>
      handleFailure(q, { ...run, attempts: 3 }, new Error("dočasná chyba")),
    );
    expect(last).toBe("failed");

    const finished = await authPool.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM automation_runs WHERE id = $1`,
      [runId],
    );
    expect(finished.rows[0].status).toBe("failed");
    expect(finished.rows[0].reason).toBe("attempts_exhausted");
  });

  test("tenant vidí jen svá spuštění a svá vlákna", async () => {
    const a = await makeClient();
    const b = await makeClient();
    await configure(a.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    const result = await newRun(a.clientId, FEATURES.whatsappFollowups);
    const runId = result.created ? result.id : "";

    await runOne(a.clientId);

    const foreign = await withTenant(asClient(b.clientId), (q) =>
      getRun(q, b.clientId, runId),
    );
    expect(foreign).toBeNull();

    const own = await withTenant(asClient(a.clientId), (q) => getRun(q, a.clientId, runId));
    expect(own?.run.status).toBe("succeeded");

    // I zprávy a vlákna zůstávají u klienta A.
    const bCounts = await counts(b.clientId);
    expect(bCounts.messages).toBe(0);
    expect(bCounts.conversations).toBe(0);
  });

  test("simulované výstupy nikdy nevytvoří usage_events", async () => {
    const client = await makeClient();
    await configure(client.clientId, FEATURES.whatsappFollowups, { template: "Dobrý den." });
    await configure(client.clientId, FEATURES.scheduledCalls, { delay: 0 });

    await newRun(client.clientId, FEATURES.whatsappFollowups);
    await newRun(client.clientId, FEATURES.scheduledCalls, {
      context: { purpose: "Kontrolní hovor" },
    });
    expect(await runOne(client.clientId)).toEqual(["succeeded", "succeeded"]);

    const row = await counts(client.clientId);
    expect(row.messages).toBe(1);
    expect(row.outbound).toBe(1);
    expect(row.usage).toBe(0);
  });
});
