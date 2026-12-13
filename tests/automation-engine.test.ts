/**
 * Fáze 2D – Stage 2: engine a workflow A.
 *
 * Testy hlídají to, co by se v automatizaci mohlo tiše rozjet:
 *   1. registry zná pět workflowů a jen A je v této etapě spustitelné,
 *   2. šablona nahradí jen známé placeholdery, nikdy nespustí kód,
 *   3. podnět založí jedno spuštění; stejný hovor podruhé ne,
 *   4. provedení vytvoří právě jednu SMS a právě jeden řádek v Activity,
 *   5. opakované provedení stejného spuštění nevytvoří druhou zprávu,
 *   6. vypnutá funkce nebo konfigurace znamená `skipped`, ne falešné `succeeded`,
 *   7. simulace nevytvoří žádné `usage_events` ani pohyb rozpočtu,
 *   8. zrušit jde jen naplánované, opakovat jen selhané.
 *
 * Testy nikdy nespí a nikdy nevolají síť: čas se předává parametrem a SMS
 * poskytovatel je deterministický simulátor.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { withTenant } from "../server/db";
import { FEATURES } from "../server/features";
import { WORKFLOWS, readyWorkflows, renderTemplate, workflowFor } from "../server/automations/registry";
import { createRun, scanClient } from "../server/automations/triggers";
import {
  cancelRun,
  claimDueRuns,
  executeRun,
  retryRun,
  runNow,
  type ClaimedRun,
} from "../server/automations/engine";
import { getRun } from "../server/automations/automations";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";
const created: string[] = [];

/** Klient s asistentem a zapnutou simulací SMS. */
async function makeClient() {
  const client = await createTestClient({});
  created.push(client.clientId);
  // Simulace SMS potřebuje i zapnutou funkci kanálu. Bez ní engine správně
  // skončí `skipped` s důvodem `channel_unavailable`, i když je workflow
  // nakonfigurované.
  await authPool.query(
    `INSERT INTO client_features (client_id, feature_key, enabled)
     VALUES ($1, $2, true), ($1, $3, true)
     ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = true`,
    [client.clientId, FEATURES.smsFollowups, FEATURES.sms],
  );
  return client;
}

async function configure(
  clientId: string,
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
    [
      clientId,
      FEATURES.smsFollowups,
      input.enabled ?? true,
      input.delay ?? 0,
      input.template === undefined ? "Dobrý den {jmeno}, ozýváme se k hovoru." : input.template,
    ],
  );
}

/** Nedovolaný hovor s časem v minulosti, aby ho scan viděl. */
async function insertMissedCall(clientId: string, callerNumber = "+420777111222") {
  const row = await authPool.query<{ id: string }>(
    `INSERT INTO calls (client_id, external_id, caller_number, direction, started_at,
                        duration_seconds, outcome, data_origin)
     VALUES ($1,$2,$3,'inbound', now() - interval '2 minutes', 0, 'missed', 'mock')
     RETURNING id`,
    [clientId, `call-auto-${randomUUID()}`, callerNumber],
  );
  return row.rows[0].id;
}

const asClient = (clientId: string) => ({ userId: SYSTEM_USER_ID, role: "client" as const, clientId });

/** Vytáhne naplánované spuštění a vrátí ho ve tvaru, jaký dostane engine. */
async function claimOne(clientId: string): Promise<ClaimedRun> {
  const runs = await claimDueRuns(10, new Date(Date.now() + 1000));
  const run = runs.find((row) => row.client_id === clientId);
  if (!run) throw new Error("Spuštění nebylo vyzvednuto.");
  return run;
}

/**
 * Provede všechna právě vyzvednutá spuštění. Testy nesmí spoléhat na to, že
 * globální `drainAutomations` vybere zrovna jejich řádek – v celé sadě mohou
 * v frontě čekat i spuštění z jiných souborů.
 */
async function drainAll(): Promise<number> {
  let total = 0;
  for (let round = 0; round < 5; round += 1) {
    const runs = await claimDueRuns(50, new Date(Date.now() + 1000));
    if (runs.length === 0) break;
    for (const run of runs) {
      await withTenant(asClient(run.client_id), (q) => executeRun(q, run));
    }
    total += runs.length;
  }
  return total;
}

beforeAll(async () => {
  await authPool.query("SELECT 1");
});

afterAll(async () => {
  while (created.length) await cleanupClient(created.pop()!);
});

describe("registry workflowů", () => {
  test("zná pět workflowů a připravené jsou všechny", () => {
    expect(WORKFLOWS.map((wf) => wf.key).sort()).toEqual(
      [
        FEATURES.smsFollowups,
        FEATURES.whatsappFollowups,
        FEATURES.appointmentBooking,
        FEATURES.scheduledCalls,
        FEATURES.crmHandoffs,
      ].sort(),
    );
    // Stage 4 doplnila C a D; hotových je všech pět, pořád jen v simulaci.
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

  test("workflow A obsluhuje nedovolaný i nezvednutý odchozí hovor", () => {
    const workflow = workflowFor(FEATURES.smsFollowups)!;
    expect(workflow.triggerTypes).toEqual(["call.missed", "outbound.no_answer"]);
    expect(workflow.action).toBe("sms");
    expect(workflow.requiresTemplate).toBe(true);
  });

  test("šablona nahradí jen známé placeholdery a nespustí kód", () => {
    const text = renderTemplate("Dobrý den {jmeno}, firma {firma}, {neznámé} {jmeno}", {
      contactName: "Jano",
      companyName: "Test s.r.o.",
    });
    expect(text).toBe("Dobrý den Jano, firma Test s.r.o., Jano");
  });

  test("chybějící jméno nezanechá osiřelou čárku", () => {
    expect(renderTemplate("Dobrý den {jmeno} , ozvěte se.", {})).toBe("Dobrý den, ozvěte se.");
  });
});

describe("zakládání spuštění", () => {
  test("jeden hovor = jedno spuštění, i když sken proběhne dvakrát", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    const callId = await insertMissedCall(client.clientId);

    const rows = await withTenant(asClient(client.clientId), async (q) => {
      const first = await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(),
        maxAttempts: 3,
      });
      const second = await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(),
        maxAttempts: 3,
      });
      return { first, second };
    });

    expect(rows.first.created).toBe(true);
    expect(rows.second.created).toBe(false);
    // Druhý pokus narazí dřív na pravidlo jednoho follow-upu než na unikátní
    // klíč; obojí znamená totéž – nic nového nevzniklo.
    expect(rows.second.created === false && rows.second.reason).toBe("followup_exists");

    const runs = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(runs.rows[0].n).toBe(1);
  });

  test("jeden follow-up na interakci: jiné follow-up workflow se nezaloží", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    const callId = await insertMissedCall(client.clientId);

    const result = await withTenant(asClient(client.clientId), async (q) => {
      await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(),
        maxAttempts: 3,
      });
      // WhatsApp by měl být zablokovaný už existujícím SMS follow-upem.
      return createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.whatsappFollowups,
        triggerType: "call.completed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(),
        maxAttempts: 3,
      });
    });
    expect(result.created).toBe(false);
    expect(result.created === false && result.reason).toBe("followup_exists");
  });

  test("scan respektuje watching_since a nezaloží follow-up na starý hovor", async () => {
    const client = await makeClient();
    // watching_since = teď, hovor je starší → scan nic nenajde.
    await authPool.query(
      `INSERT INTO client_automations (client_id, workflow_key, enabled, delay_seconds, template)
       VALUES ($1,$2,true,0,'Dobrý den.')`,
      [client.clientId, FEATURES.smsFollowups],
    );
    await insertMissedCall(client.clientId);
    const result = await withTenant(asClient(client.clientId), (q) =>
      scanClient(q, { clientId: client.clientId }),
    );
    expect(result.created).toBe(0);
    const runs = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(runs.rows[0].n).toBe(0);
  });

  test("scan založí spuštění pro nový nedovolaný hovor", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    await insertMissedCall(client.clientId);
    const result = await withTenant(asClient(client.clientId), (q) =>
      scanClient(q, { clientId: client.clientId }),
    );
    expect(result.created).toBe(1);
    // Druhý scan nesmí přidat druhé spuštění.
    const again = await withTenant(asClient(client.clientId), (q) =>
      scanClient(q, { clientId: client.clientId }),
    );
    expect(again.created).toBe(0);
  });
});

describe("provedení workflow A", () => {
  test("vytvoří jednu SMS, jeden krok s výstupem a jeden řádek v Activity", async () => {
    const client = await makeClient();
    await configure(client.clientId, { template: "Dobrý den {jmeno}, ozýváme se." });
    const callId = await insertMissedCall(client.clientId);

    await withTenant(asClient(client.clientId), (q) =>
      createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: "Jana",
        context: { call_id: callId, started_at: new Date().toISOString() },
        runAt: new Date(),
        maxAttempts: 3,
      }),
    );

    const drained = await drainAll();
    expect(drained).toBeGreaterThanOrEqual(1);

    const runs = await authPool.query<{ id: string; status: string; attempts: number }>(
      `SELECT id, status, attempts FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0].status).toBe("succeeded");
    expect(runs.rows[0].attempts).toBe(1);

    // Jedna zpráva s klíčem odvozeným z ID spuštění.
    const messages = await authPool.query<{ id: string; body: string; data_origin: string }>(
      `SELECT id, body, data_origin FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows).toHaveLength(1);
    expect(messages.rows[0].body).toBe("Dobrý den Jana, ozýváme se.");
    expect(messages.rows[0].data_origin).toBe("mock");

    // Právě jeden krok nese výstup a odkazuje na tuto zprávu.
    const steps = await authPool.query<{ kind: string; output_kind: string | null; output_id: string | null }>(
      `SELECT kind, output_kind, output_id FROM automation_run_steps
        WHERE client_id = $1 ORDER BY seq`,
      [client.clientId],
    );
    const outputs = steps.rows.filter((step) => step.output_id);
    expect(outputs).toHaveLength(1);
    expect(outputs[0].output_kind).toBe("sms");
    expect(outputs[0].output_id).toBe(messages.rows[0].id);
    expect(steps.rows.map((step) => step.kind)).toEqual([
      "trigger",
      "schedule",
      "condition",
      "action",
      "result",
    ]);

    // Activity Center vidí zprávu právě jednou.
    const activity = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM client_activity
        WHERE client_id = $1 AND channel = 'sms' AND id = $2`,
      [client.clientId, messages.rows[0].id],
    );
    expect(activity.rows[0].n).toBe(1);
  });

  test("simulace nevytvoří usage_events ani nepohne rozpočtem", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    await insertMissedCall(client.clientId);

    await withTenant(asClient(client.clientId), async (q) => {
      await scanClient(q, { clientId: client.clientId });
    });
    await drainAll();

    const usage = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM usage_events WHERE client_id = $1`,
      [client.clientId],
    );
    expect(usage.rows[0].n).toBe(0);

    const messages = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows[0].n).toBe(1);
  });

  test("opakované provedení stejného spuštění nevytvoří druhou zprávu", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    const callId = await insertMissedCall(client.clientId);

    const runId = await withTenant(asClient(client.clientId), async (q) => {
      const run = await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(),
        maxAttempts: 3,
      });
      return run.created ? run.id : "";
    });
    expect(runId).toBeTruthy();

    const claimed = await claimOne(client.clientId);
    const first = await withTenant(asClient(client.clientId), (q) => executeRun(q, claimed));
    expect(first).toBe("succeeded");

    // Simulace „proces spadl po odeslání a vyzvedl stejné spuštění znovu“:
    // ID spuštění zůstává, takže idempotency klíč je stejný a druhá zpráva
    // nesmí vzniknout.
    await authPool.query(
      `UPDATE automation_runs SET status = 'running', finished_at = NULL WHERE id = $1`,
      [runId],
    );
    const second = await withTenant(asClient(client.clientId), (q) => executeRun(q, claimed));
    expect(second).toBe("succeeded");

    const messages = await authPool.query<{ n: number; key: string }>(
      `SELECT count(*)::int AS n, min(idempotency_key) AS key
         FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows[0].n).toBe(1);
    expect(messages.rows[0].key).toBe(`auto:${runId}:sms`);

    // Krok s výstupem zůstává jeden – unikátní index nedovolí druhý.
    const outputs = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM automation_run_steps
        WHERE run_id = $1 AND output_id IS NOT NULL`,
      [runId],
    );
    expect(outputs.rows[0].n).toBe(1);
  });

  test("vypnutá funkce znamená skipped, ne odeslání", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    await authPool.query(
      `UPDATE client_features SET enabled = false WHERE client_id = $1 AND feature_key = $2`,
      [client.clientId, FEATURES.smsFollowups],
    );
    await insertMissedCall(client.clientId);
    await withTenant(asClient(client.clientId), (q) => scanClient(q, { clientId: client.clientId }));
    await drainAll();

    const run = await authPool.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].status).toBe("skipped");
    expect(run.rows[0].reason).toBe("feature_disabled");

    const messages = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows[0].n).toBe(0);
  });

  test("vypnutá konfigurace znamená skipped", async () => {
    const client = await makeClient();
    await configure(client.clientId, { enabled: false });
    await insertMissedCall(client.clientId);
    await withTenant(asClient(client.clientId), (q) => scanClient(q, { clientId: client.clientId }));

    // Scan vypnutou konfiguraci nebere, takže spuštění založíme ručně –
    // přesně to dělá admin „Spustit hned“ u staršího spuštění.
    const callId = (await authPool.query<{ id: string }>(
      `SELECT id FROM calls WHERE client_id = $1 LIMIT 1`,
      [client.clientId],
    )).rows[0].id;
    await withTenant(asClient(client.clientId), (q) =>
      createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(),
        maxAttempts: 3,
      }),
    );
    await drainAll();

    const run = await authPool.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].status).toBe("skipped");
    expect(run.rows[0].reason).toBe("workflow_disabled");
  });

  test("vypnutý SMS kanál znamená skipped s jasným důvodem", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    await authPool.query(
      `UPDATE client_features SET enabled = false WHERE client_id = $1 AND feature_key = $2`,
      [client.clientId, FEATURES.sms],
    );
    await insertMissedCall(client.clientId);
    await withTenant(asClient(client.clientId), (q) => scanClient(q, { clientId: client.clientId }));
    await drainAll();

    const run = await authPool.query<{ status: string; reason: string }>(
      `SELECT status, reason FROM automation_runs WHERE client_id = $1`,
      [client.clientId],
    );
    expect(run.rows[0].status).toBe("skipped");
    expect(run.rows[0].reason).toBe("channel_unavailable");

    const messages = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows[0].n).toBe(0);
  });

  test("bez vlastní šablony se použije výchozí text workflow", async () => {
    const client = await makeClient();
    // API zapnutí bez šablony odmítne; řádek bez šablony může vzniknout jen
    // mimo API. Engine se v tu chvíli chová předvídatelně a použije výchozí
    // text, místo aby tiše neposlal nic.
    await configure(client.clientId, { template: null });
    await insertMissedCall(client.clientId);
    await withTenant(asClient(client.clientId), (q) => scanClient(q, { clientId: client.clientId }));
    await drainAll();

    const messages = await authPool.query<{ body: string }>(
      `SELECT body FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows).toHaveLength(1);
    expect(messages.rows[0].body).toBe(workflowFor(FEATURES.smsFollowups)!.defaultTemplate!);
  });

});

describe("přechody spuštění", () => {
  test("zrušit jde jen naplánované spuštění", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    const callId = await insertMissedCall(client.clientId);
    const runId = await withTenant(asClient(client.clientId), async (q) => {
      const run = await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(Date.now() + 60_000),
        maxAttempts: 3,
      });
      return run.created ? run.id : "";
    });

    const cancelled = await withTenant(asClient(client.clientId), (q) => cancelRun(q, runId, "test"));
    expect(cancelled).not.toBeNull();

    const again = await withTenant(asClient(client.clientId), (q) => cancelRun(q, runId, "test"));
    expect(again).toBeNull();

    const steps = await authPool.query<{ kind: string }>(
      `SELECT kind FROM automation_run_steps WHERE run_id = $1 ORDER BY seq`,
      [runId],
    );
    expect(steps.rows.map((row) => row.kind)).toContain("cancel");

    // Zrušené spuštění se už nevyzvedne.
    await drainAll();
    const messages = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sms_messages WHERE client_id = $1`,
      [client.clientId],
    );
    expect(messages.rows[0].n).toBe(0);
  });

  test("spustit hned posune naplánované spuštění na teď", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    const callId = await insertMissedCall(client.clientId);
    const runId = await withTenant(asClient(client.clientId), async (q) => {
      const run = await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(Date.now() + 3_600_000),
        maxAttempts: 3,
      });
      return run.created ? run.id : "";
    });

    const moved = await withTenant(asClient(client.clientId), (q) => runNow(q, runId));
    expect(moved).toBe(true);

    const drained = await drainAll();
    expect(drained).toBeGreaterThanOrEqual(1);

    const detail = await withTenant(asClient(client.clientId), (q) => getRun(q, client.clientId, runId));
    expect(detail?.run.status).toBe("succeeded");
  });

  test("opakovat jde jen selhané spuštění", async () => {
    const client = await makeClient();
    await configure(client.clientId);
    const callId = await insertMissedCall(client.clientId);
    const runId = await withTenant(asClient(client.clientId), async (q) => {
      const run = await createRun(q, {
        clientId: client.clientId,
        workflowKey: FEATURES.smsFollowups,
        triggerType: "call.missed",
        dedupeKey: `call:${callId}`,
        sourceChannel: "call",
        sourceId: callId,
        phone: "+420777111222",
        contactName: null,
        runAt: new Date(Date.now() + 60_000),
        maxAttempts: 3,
      });
      return run.created ? run.id : "";
    });

    // Naplánované spuštění opakovat nelze.
    const tooEarly = await withTenant(asClient(client.clientId), (q) => retryRun(q, runId));
    expect(tooEarly).toBeNull();

    await authPool.query(
      `UPDATE automation_runs SET status = 'failed', attempts = 3, last_error = 'test' WHERE id = $1`,
      [runId],
    );
    const retried = await withTenant(asClient(client.clientId), (q) => retryRun(q, runId));
    expect(retried).not.toBeNull();

    const row = await authPool.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM automation_runs WHERE id = $1`,
      [runId],
    );
    expect(row.rows[0].status).toBe("scheduled");
    expect(row.rows[0].attempts).toBe(0);
  });
});
