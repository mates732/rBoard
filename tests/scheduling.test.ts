/**
 * Fáze 2D – Stage 4: workflow C (rezervace termínů) a D (interní CRM handoff).
 *
 * Testy se drží stejných pravidel jako Stage 3: každý test má vlastního klienta,
 * nic nespí a spuštění se vyzvedávají explicitně. Kromě služeb a enginu se
 * ověřuje i HTTP vrstva, protože bezpečnost musí platit na serveru, ne v UI:
 *
 *   1. sloty respektují otevírací dobu, mřížku a minimální předstih,
 *   2. dva souběžné požadavky na jeden slot neskončí dvěma termíny,
 *   3. idempotence drží přes opakovaný požadavek i opakované provedení,
 *   4. přesun zruší původní termín a nový na něj odkáže,
 *   5. handoff má jen povolené přechody a optimistické zamykání,
 *   6. cizí tenant nevidí ani nezmění nic (RLS),
 *   7. simulace nevytváří `usage_events`,
 *   8. portál bez zapnuté funkce dostane 403, ne prázdný seznam,
 *   9. klient nikdy nedostane interní přiřazení ani verzi handoffu.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { withTenant } from "../server/db";
import { FEATURES } from "../server/features";
import {
  cancelAppointment,
  confirmAppointment,
  createAppointment,
  freeSlots,
  isBookableSlot,
  isSlotOnGrid,
  localParts,
  rescheduleAppointment,
  zonedToUtc,
  type AppointmentRow,
  type SlotSettings,
} from "../server/appointments";
import { createHandoff, updateHandoff } from "../server/crm-handoffs";
import { claimDueRuns, executeRun, type ClaimedRun } from "../server/automations/engine";
import { createRun, scanClient } from "../server/automations/triggers";
import { readyWorkflows } from "../server/automations/registry";
import { startTestServer, type TestServer } from "./server";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";
const PASSWORD = "Test1234!";
const created: string[] = [];
const asClient = (clientId: string) => ({
  userId: SYSTEM_USER_ID,
  role: "client" as const,
  clientId,
});

const OPEN_ALL_WEEK: SlotSettings = {
  slot_minutes: 30,
  horizon_days: 14,
  min_lead_minutes: 0,
  hours: {
    "1": [9, 17],
    "2": [9, 17],
    "3": [9, 17],
    "4": [9, 17],
    "5": [9, 17],
    "6": [9, 17],
    "7": [9, 17],
  },
  services: ["Konzultace"],
  notify_channel: "none",
};

/** Místní (pražský) čas zítra. Testy tak nezávisí na tom, kdy běží. */
function pragueTime(daysAhead: number, hour: number, minute = 0): Date {
  const base = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  const parts = localParts(base);
  return zonedToUtc(parts.year, parts.month, parts.day, hour, minute);
}

/** Nejbližší výskyt dne v týdnu (1 = pondělí) v danou hodinu. */
function nextWeekday(weekday: number, hour: number): Date {
  for (let offset = 0; offset <= 7; offset += 1) {
    const base = new Date(Date.now() + offset * 24 * 60 * 60 * 1000);
    const parts = localParts(base);
    if (parts.weekday === weekday) {
      return zonedToUtc(parts.year, parts.month, parts.day, hour, 0);
    }
  }
  throw new Error("Den v týdnu nebyl nalezen.");
}

/** Nejbližší pracovní den v 10:00, aspoň dva dny dopředu. */
function weekdaySlot(): Date {
  for (let offset = 2; offset <= 10; offset += 1) {
    const candidate = pragueTime(offset, 10);
    if (localParts(candidate).weekday <= 5) return candidate;
  }
  throw new Error("Volný pracovní den nebyl nalezen.");
}

async function makeClient(options: { password?: string } = {}) {
  const client = await createTestClient(options);
  created.push(client.clientId);
  return client;
}

async function enableFeatures(clientId: string, keys: string[]) {
  for (const key of keys) {
    await authPool.query(
      `INSERT INTO client_features (client_id, feature_key, enabled)
       VALUES ($1,$2,true)
       ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = true`,
      [clientId, key],
    );
  }
}

async function configure(
  clientId: string,
  key: string,
  settings: Record<string, unknown> = {},
  input: { enabled?: boolean; delay?: number } = {},
) {
  await authPool.query(
    `INSERT INTO client_automations
       (client_id, workflow_key, enabled, delay_seconds, settings, max_attempts, watching_since)
     VALUES ($1,$2,$3,$4,$5,3, now() - interval '1 hour')
     ON CONFLICT (client_id, workflow_key) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       delay_seconds = EXCLUDED.delay_seconds,
       settings = EXCLUDED.settings`,
    [clientId, key, input.enabled ?? true, input.delay ?? 0, JSON.stringify(settings)],
  );
}

async function book(
  clientId: string,
  startsAt: Date,
  input: { key?: string; phone?: string; settings?: SlotSettings } = {},
) {
  return withTenant(asClient(clientId), (q) =>
    createAppointment(q, {
      clientId,
      contactName: "Testovací kontakt",
      contactPhone: input.phone ?? "+420777111222",
      service: "Konzultace",
      startsAt,
      durationMinutes: 30,
      source: "admin",
      idempotencyKey: input.key ?? `test:${randomUUID()}`,
      dataOrigin: "mock",
      actor: "admin",
      settings: input.settings ?? OPEN_ALL_WEEK,
    }),
  );
}

async function counts(clientId: string) {
  const { rows } = await authPool.query<{
    appointments: number;
    events: number;
    handoffs: number;
    usage: number;
    messages: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM appointments WHERE client_id = $1) AS appointments,
       (SELECT count(*)::int FROM appointment_events WHERE client_id = $1) AS events,
       (SELECT count(*)::int FROM crm_handoffs WHERE client_id = $1) AS handoffs,
       (SELECT count(*)::int FROM usage_events WHERE client_id = $1) AS usage,
       (SELECT count(*)::int FROM sms_messages WHERE client_id = $1) AS messages`,
    [clientId],
  );
  return rows[0];
}

async function newRun(
  clientId: string,
  key: string,
  input: { context?: Record<string, unknown>; phone?: string | null; contactName?: string | null } = {},
) {
  return withTenant(asClient(clientId), (q) =>
    createRun(q, {
      clientId,
      workflowKey: key,
      triggerType: "manual",
      dedupeKey: `manual:${randomUUID()}`,
      sourceChannel: "manual",
      sourceId: null,
      phone: input.phone === undefined ? "+420777111222" : input.phone,
      contactName: input.contactName ?? "Jana Testovací",
      context: input.context,
      runAt: new Date(),
      maxAttempts: 3,
    }),
  );
}

/** Vybere jen spuštění daného klienta – claim je globální pro workery. */
async function claimFor(clientId: string): Promise<ClaimedRun[]> {
  const runs = await claimDueRuns(200, new Date(Date.now() + 1000));
  return runs.filter((run) => run.client_id === clientId);
}

async function executeAll(clientId: string) {
  const runs = await claimFor(clientId);
  const outcomes = [];
  for (const run of runs) {
    outcomes.push(await withTenant(asClient(clientId), (q) => executeRun(q, run)));
  }
  return outcomes;
}

beforeAll(async () => {
  await authPool.query("SELECT 1");
});

afterAll(async () => {
  while (created.length) await cleanupClient(created.pop()!);
});

describe("sloty a otevírací doba", () => {
  test("volné sloty respektují den, mřížku i obsazený čas", () => {
    const settings: SlotSettings = {
      ...OPEN_ALL_WEEK,
      horizon_days: 3,
      hours: { "1": [9, 17], "2": null, "3": null, "4": null, "5": null, "6": null, "7": null },
    };
    // Nedělní poledne: pondělí je jediný otevřený den v horizontu.
    const now = nextWeekday(7, 12);
    const slots = freeSlots(settings, { now });
    expect(slots).toHaveLength(16);
    expect(slots.every((slot) => localParts(slot).weekday === 1)).toBe(true);
    expect(localParts(slots[0]).hour).toBe(9);
    expect(localParts(slots[slots.length - 1]).hour).toBe(16);
    expect(localParts(slots[slots.length - 1]).minute).toBe(30);

    const withoutFirst = freeSlots(settings, { now, busy: [slots[0]] });
    expect(withoutFirst).toHaveLength(15);
    expect(withoutFirst.some((slot) => slot.getTime() === slots[0].getTime())).toBe(false);
  });

  test("mřížka odmítne zavřený den, čas mimo mřížku i pozdní rezervaci", () => {
    const slot = pragueTime(2, 10);
    expect(isBookableSlot(OPEN_ALL_WEEK, slot, new Date())).toBe(true);
    expect(isBookableSlot(OPEN_ALL_WEEK, pragueTime(2, 10, 7), new Date())).toBe(false);

    const closedMonday: SlotSettings = { ...OPEN_ALL_WEEK, hours: { ...OPEN_ALL_WEEK.hours, "1": null } };
    const monday = nextWeekday(1, 10);
    expect(isBookableSlot(closedMonday, monday, new Date())).toBe(false);

    const withLead: SlotSettings = { ...OPEN_ALL_WEEK, min_lead_minutes: 48 * 60 };
    expect(isBookableSlot(withLead, pragueTime(1, 10), new Date())).toBe(false);
  });

  test("engine ověří mřížku i u času, který už nastal", () => {
    // Minimální předstih v okamžiku provedení uplynul; mřížka musí platit dál.
    const past = pragueTime(-1, 10);
    expect(isSlotOnGrid(OPEN_ALL_WEEK, past)).toBe(true);
    expect(isBookableSlot(OPEN_ALL_WEEK, past, new Date())).toBe(false);
    expect(isSlotOnGrid(OPEN_ALL_WEEK, pragueTime(-1, 10, 11))).toBe(false);
  });
});

describe("termíny – služba", () => {
  test("založení zapíše termín i historii; stejný klíč nic nezdvojí", async () => {
    const { clientId } = await makeClient();
    const startsAt = weekdaySlot();
    const key = `test:${randomUUID()}`;

    const first = await book(clientId, startsAt, { key });
    expect(first.kind).toBe("created");
    const again = await book(clientId, startsAt, { key });
    expect(again.kind).toBe("duplicate");
    if (first.kind !== "created" || again.kind !== "duplicate") throw new Error("neočekávaný stav");
    expect(again.appointment.id).toBe(first.appointment.id);

    const totals = await counts(clientId);
    expect(totals.appointments).toBe(1);
    expect(totals.events).toBe(1);
    expect(totals.usage).toBe(0);
    expect(first.appointment.status).toBe("requested");
    expect(first.appointment.data_origin).toBe("mock");
  });

  test("druhý termín na stejný čas skončí slot_taken, ne přepsáním", async () => {
    const { clientId } = await makeClient();
    const startsAt = weekdaySlot();
    expect((await book(clientId, startsAt)).kind).toBe("created");
    const conflict = await book(clientId, startsAt);
    expect(conflict.kind).toBe("slot_taken");
    expect((await counts(clientId)).appointments).toBe(1);
  });

  test("souběžné požadavky na jeden slot vytvoří právě jeden termín", async () => {
    const { clientId } = await makeClient();
    const startsAt = weekdaySlot();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => book(clientId, startsAt)),
    );
    expect(results.filter((result) => result.kind === "created")).toHaveLength(1);
    expect(results.filter((result) => result.kind === "slot_taken")).toHaveLength(4);
    expect((await counts(clientId)).appointments).toBe(1);
  });

  test("potvrdit jde jen žádost; zrušený termín už potvrdit nelze", async () => {
    const { clientId } = await makeClient();
    const createdRow = await book(clientId, weekdaySlot());
    if (createdRow.kind !== "created") throw new Error("termín nevznikl");
    const id = createdRow.appointment.id;

    const confirmed = await withTenant(asClient(clientId), (q) =>
      confirmAppointment(q, { clientId, id, actor: "admin" }),
    );
    expect(confirmed?.status).toBe("confirmed");
    const second = await withTenant(asClient(clientId), (q) =>
      confirmAppointment(q, { clientId, id, actor: "admin" }),
    );
    expect(second).toBeNull();

    const cancelled = await withTenant(asClient(clientId), (q) =>
      cancelAppointment(q, { clientId, id, reason: "Klient zrušil", actor: "client" }),
    );
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.cancel_reason).toBe("Klient zrušil");

    const totals = await counts(clientId);
    // requested → confirmed → cancelled, každý přechod má vlastní událost.
    expect(totals.events).toBe(3);
  });

  test("přesun zruší původní termín s důvodem a nový odkáže zpět", async () => {
    const { clientId } = await makeClient();
    const first = await book(clientId, weekdaySlot());
    if (first.kind !== "created") throw new Error("termín nevznikl");
    const original = first.appointment;

    const target = new Date(original.starts_at.getTime() + 2 * 60 * 60 * 1000);
    const moved = await withTenant(asClient(clientId), (q) =>
      rescheduleAppointment(q, {
        clientId,
        id: original.id,
        startsAt: target,
        durationMinutes: 30,
        idempotencyKey: `resched:${randomUUID()}`,
        actor: "admin",
        settings: OPEN_ALL_WEEK,
      }),
    );
    if (moved.kind !== "created") throw new Error(`přesun selhal: ${moved.kind}`);
    expect(moved.appointment.rescheduled_from).toBe(original.id);

    const rows = await withTenant(asClient(clientId), (q) =>
      q<AppointmentRow>(`SELECT * FROM appointments WHERE client_id = $1 ORDER BY created_at`, [clientId]),
    );
    expect(rows).toHaveLength(2);
    const oldRow = rows.find((row) => row.id === original.id)!;
    expect(oldRow.status).toBe("cancelled");
    expect(oldRow.cancel_reason).toBe("rescheduled");

    // Druhý přesun stejného (už zrušeného) termínu nesmí projít.
    const again = await withTenant(asClient(clientId), (q) =>
      rescheduleAppointment(q, {
        clientId,
        id: original.id,
        startsAt: new Date(target.getTime() + 60 * 60 * 1000),
        durationMinutes: 30,
        idempotencyKey: `resched:${randomUUID()}`,
        actor: "admin",
        settings: OPEN_ALL_WEEK,
      }),
    );
    expect(again.kind).toBe("not_found");
    expect((await counts(clientId)).appointments).toBe(2);
  });

  test("neplatný kontakt se odmítne a nic se neuloží", async () => {
    const { clientId } = await makeClient();
    const result = await book(clientId, weekdaySlot(), { phone: "12" });
    expect(result.kind).toBe("invalid");
    expect((await counts(clientId)).appointments).toBe(0);
  });

  test("cizí tenant termín nevidí ani nezmění (RLS)", async () => {
    const owner = await makeClient();
    const stranger = await makeClient();
    const row = await book(owner.clientId, weekdaySlot());
    if (row.kind !== "created") throw new Error("termín nevznikl");

    const visible = await withTenant(asClient(stranger.clientId), (q) =>
      q<{ id: string }>(`SELECT id FROM appointments WHERE client_id = $1`, [owner.clientId]),
    );
    expect(visible).toHaveLength(0);

    const touched = await withTenant(asClient(stranger.clientId), (q) =>
      q<{ id: string }>(
        `UPDATE appointments SET status = 'confirmed' WHERE id = $1 RETURNING id`,
        [row.appointment.id],
      ),
    );
    expect(touched).toHaveLength(0);

    const still = await withTenant(asClient(owner.clientId), (q) =>
      q<{ status: string }>(`SELECT status FROM appointments WHERE id = $1`, [row.appointment.id]),
    );
    expect(still[0].status).toBe("requested");
  });
});

describe("handoffy – služba", () => {
  test("přiřazení při vzniku založí stav assigned a historii", async () => {
    const { clientId } = await makeClient();
    const result = await withTenant(asClient(clientId), (q) =>
      createHandoff(q, {
        clientId,
        contactName: "Jana Testovací",
        contactPhone: "+420777111222",
        summary: "Chce nabídku na příští týden.",
        sourceChannel: "call",
        idempotencyKey: `test:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "system",
        assignedTo: "Recepce",
      }),
    );
    expect(result.kind).toBe("created");
    if (result.kind !== "created") throw new Error("handoff nevznikl");
    expect(result.handoff.status).toBe("assigned");
    expect(result.handoff.version).toBe(0);

    const totals = await counts(clientId);
    expect(totals.handoffs).toBe(1);
    expect(totals.usage).toBe(0);
  });

  test("nepovolený přechod i assigned bez řešitele se odmítne", async () => {
    const { clientId } = await makeClient();
    const createdRow = await withTenant(asClient(clientId), (q) =>
      createHandoff(q, {
        clientId,
        summary: "Testovací požadavek.",
        idempotencyKey: `test:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "admin",
      }),
    );
    if (createdRow.kind !== "created") throw new Error("handoff nevznikl");
    const id = createdRow.handoff.id;

    // assigned vyžaduje konkrétní přiřazení.
    const noAssignee = await withTenant(asClient(clientId), (q) =>
      updateHandoff(q, { clientId, id, status: "assigned", actor: "admin" }),
    );
    expect(noAssignee).toBeNull();

    const closed = await withTenant(asClient(clientId), (q) =>
      updateHandoff(q, { clientId, id, status: "closed", actor: "admin" }),
    );
    expect(closed?.status).toBe("closed");
    expect(closed?.closed_at).not.toBeNull();

    const reopening = await withTenant(asClient(clientId), (q) =>
      updateHandoff(q, { clientId, id, status: "in_progress", actor: "admin" }),
    );
    expect(reopening).toBeNull();
  });

  test("optimistické zamykání nedovolí tiše přepsat přiřazení", async () => {
    const { clientId } = await makeClient();
    const createdRow = await withTenant(asClient(clientId), (q) =>
      createHandoff(q, {
        clientId,
        summary: "Dva lidé otevřou stejný handoff.",
        idempotencyKey: `test:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "admin",
      }),
    );
    if (createdRow.kind !== "created") throw new Error("handoff nevznikl");
    const id = createdRow.handoff.id;
    const seenVersion = createdRow.handoff.version;

    const first = await withTenant(asClient(clientId), (q) =>
      updateHandoff(q, {
        clientId,
        id,
        status: "assigned",
        assignedTo: "Recepce",
        expectedVersion: seenVersion,
        actor: "admin",
      }),
    );
    expect(first?.version).toBe(seenVersion + 1);

    const second = await withTenant(asClient(clientId), (q) =>
      updateHandoff(q, {
        clientId,
        id,
        status: "assigned",
        assignedTo: "Obchod",
        expectedVersion: seenVersion,
        actor: "admin",
      }),
    );
    expect(second).toBeNull();

    const current = await withTenant(asClient(clientId), (q) =>
      q<{ assigned_to: string; version: number }>(
        `SELECT assigned_to, version FROM crm_handoffs WHERE id = $1`,
        [id],
      ),
    );
    expect(current[0]).toEqual({ assigned_to: "Recepce", version: seenVersion + 1 });
  });

  test("cizí tenant handoff nevidí (RLS)", async () => {
    const owner = await makeClient();
    const stranger = await makeClient();
    await withTenant(asClient(owner.clientId), (q) =>
      createHandoff(q, {
        clientId: owner.clientId,
        summary: "Interní souhrn.",
        idempotencyKey: `test:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "admin",
      }),
    );
    const visible = await withTenant(asClient(stranger.clientId), (q) =>
      q<{ id: string }>(`SELECT id FROM crm_handoffs WHERE client_id = $1`, [owner.clientId]),
    );
    expect(visible).toHaveLength(0);
  });
});

describe("engine C – rezervace", () => {
  test("provedení založí právě jeden termín a nic neúčtuje", async () => {
    const { clientId } = await makeClient();
    await enableFeatures(clientId, [FEATURES.appointmentBooking]);
    await configure(clientId, FEATURES.appointmentBooking, OPEN_ALL_WEEK);

    const startsAt = weekdaySlot();
    const run = await newRun(clientId, FEATURES.appointmentBooking, {
      context: { starts_at: startsAt.toISOString(), service: "Konzultace" },
    });
    expect(run.created).toBe(true);

    const outcomes = await executeAll(clientId);
    expect(outcomes).toEqual(["succeeded"]);

    const { rows } = await authPool.query<{ starts_at: Date; status: string; data_origin: string }>(
      `SELECT starts_at, status, data_origin FROM appointments WHERE client_id = $1`,
      [clientId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].starts_at.getTime()).toBe(startsAt.getTime());
    expect(rows[0].status).toBe("requested");
    expect(rows[0].data_origin).toBe("mock");

    const totals = await counts(clientId);
    expect(totals.usage).toBe(0);
    expect(totals.messages).toBe(0);
    expect(totals.events).toBe(1);

    const steps = await authPool.query<{ output_kind: string }>(
      `SELECT output_kind FROM automation_run_steps
        WHERE run_id = (SELECT id FROM automation_runs WHERE client_id = $1 AND workflow_key = $2)
          AND output_kind IS NOT NULL`,
      [clientId, FEATURES.appointmentBooking],
    );
    expect(steps.rows.map((row) => row.output_kind)).toEqual(["appointment"]);
  });

  test("čas mimo mřížku skončí skipped a termín nevznikne", async () => {
    const { clientId } = await makeClient();
    await enableFeatures(clientId, [FEATURES.appointmentBooking]);
    await configure(clientId, FEATURES.appointmentBooking, OPEN_ALL_WEEK);

    const offGrid = new Date(weekdaySlot().getTime() + 7 * 60 * 1000);
    await newRun(clientId, FEATURES.appointmentBooking, {
      context: { starts_at: offGrid.toISOString() },
    });
    const outcomes = await executeAll(clientId);
    expect(outcomes).toEqual(["skipped"]);
    expect((await counts(clientId)).appointments).toBe(0);
  });

  test("notifikace k termínu vznikne jednou, i když se provedení zopakuje", async () => {
    const { clientId } = await makeClient();
    await enableFeatures(clientId, [FEATURES.appointmentBooking, FEATURES.sms]);
    await configure(clientId, FEATURES.appointmentBooking, {
      ...OPEN_ALL_WEEK,
      notify_channel: "sms",
    });

    const startsAt = weekdaySlot();
    const run = await newRun(clientId, FEATURES.appointmentBooking, {
      context: { starts_at: startsAt.toISOString() },
    });
    if (!run.created) throw new Error("spuštění nevzniklo");

    const runs = await claimFor(clientId);
    expect(runs).toHaveLength(1);
    const first = await withTenant(asClient(clientId), (q) => executeRun(q, runs[0]));
    expect(first).toBe("succeeded");

    // Opakované provedení téhož spuštění nesmí vytvořit druhý termín ani SMS.
    const second = await withTenant(asClient(clientId), (q) => executeRun(q, runs[0]));
    expect(second).toBe("succeeded");

    const totals = await counts(clientId);
    expect(totals.appointments).toBe(1);
    expect(totals.messages).toBe(1);
    expect(totals.usage).toBe(0);

    const sms = await authPool.query<{ status: string; body: string }>(
      `SELECT status, body FROM sms_messages WHERE client_id = $1`,
      [clientId],
    );
    // Simulátor potvrzení doručí; důležité je, že zpráva není ve stavu failed.
    expect(sms.rows[0].status).not.toBe("failed");
    expect(sms.rows[0].body).toContain("termín");
  });
});

describe("engine D – interní handoff", () => {
  test("provedení založí jeden handoff s naším souhrnem a bez účtování", async () => {
    const { clientId } = await makeClient();
    await enableFeatures(clientId, [FEATURES.crmHandoffs]);
    await configure(clientId, FEATURES.crmHandoffs, { queue: "Obchod" });

    const run = await newRun(clientId, FEATURES.crmHandoffs, {
      context: { summary: "Klient chce nabídku na rozšíření.", priority: "high" },
    });
    expect(run.created).toBe(true);
    expect(await executeAll(clientId)).toEqual(["succeeded"]);

    const { rows } = await authPool.query<{
      summary: string;
      status: string;
      priority: string;
      assigned_to: string | null;
      source_channel: string | null;
      data_origin: string;
    }>(`SELECT summary, status, priority, assigned_to, source_channel, data_origin
          FROM crm_handoffs WHERE client_id = $1`, [clientId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toBe("Klient chce nabídku na rozšíření.");
    expect(rows[0].status).toBe("assigned");
    expect(rows[0].assigned_to).toBe("Obchod");
    expect(rows[0].priority).toBe("high");
    expect(rows[0].data_origin).toBe("mock");

    const totals = await counts(clientId);
    expect(totals.usage).toBe(0);
    expect(totals.appointments).toBe(0);
  });

  test("bez souhrnu v kontextu vznikne náš text z metadat, ne přepis hovoru", async () => {
    const { clientId } = await makeClient();
    await enableFeatures(clientId, [FEATURES.crmHandoffs]);
    await configure(clientId, FEATURES.crmHandoffs);

    await newRun(clientId, FEATURES.crmHandoffs, {
      phone: "+420777111222",
      contactName: "Petr Volající",
      context: {},
    });
    expect(await executeAll(clientId)).toEqual(["succeeded"]);

    const { rows } = await authPool.query<{ summary: string; idempotency_key: string }>(
      `SELECT summary, idempotency_key FROM crm_handoffs WHERE client_id = $1`,
      [clientId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toContain("Petr Volající");
    expect(rows[0].summary).not.toContain("transcript");
    expect(rows[0].idempotency_key.startsWith("auto:")).toBe(true);
  });

  test("vypnutá funkce znamená skipped, ne tichý handoff", async () => {
    const { clientId } = await makeClient();
    // Konfigurace existuje, ale funkce není zapnutá.
    await configure(clientId, FEATURES.crmHandoffs);
    await newRun(clientId, FEATURES.crmHandoffs, { context: { summary: "Testovací požadavek." } });
    expect(await executeAll(clientId)).toEqual(["skipped"]);
    expect((await counts(clientId)).handoffs).toBe(0);
  });
});

describe("sken potvrzených termínů", () => {
  test("potvrzený termín založí podnět pro handoff, ne pro rezervaci", async () => {
    const { clientId } = await makeClient();
    await enableFeatures(clientId, [FEATURES.crmHandoffs, FEATURES.appointmentBooking]);
    await configure(clientId, FEATURES.crmHandoffs, {}, { delay: 0 });
    await configure(clientId, FEATURES.appointmentBooking, OPEN_ALL_WEEK);

    const booked = await book(clientId, weekdaySlot());
    if (booked.kind !== "created") throw new Error("termín nevznikl");
    const confirmed = await withTenant(asClient(clientId), (q) =>
      confirmAppointment(q, { clientId, id: booked.appointment.id, actor: "admin" }),
    );
    expect(confirmed?.status).toBe("confirmed");

    const summary = await withTenant(asClient(clientId), (q) => scanClient(q, { clientId }));
    expect(summary.created).toBeGreaterThanOrEqual(1);

    const { rows } = await authPool.query<{
      workflow_key: string;
      trigger_type: string;
      source_channel: string;
      source_id: string;
    }>(
      `SELECT workflow_key, trigger_type, source_channel, source_id
         FROM automation_runs WHERE client_id = $1`,
      [clientId],
    );
    const handoffRun = rows.find((row) => row.workflow_key === FEATURES.crmHandoffs);
    expect(handoffRun?.trigger_type).toBe("appointment.confirmed");
    expect(handoffRun?.source_channel).toBe("appointment");
    expect(handoffRun?.source_id).toBe(booked.appointment.id);
    // C je jen ruční: sken pro něj nesmí nic zakládat.
    expect(rows.some((row) => row.workflow_key === FEATURES.appointmentBooking)).toBe(false);

    // Druhý sken stejný termín nezaloží znovu.
    const again = await withTenant(asClient(clientId), (q) => scanClient(q, { clientId }));
    expect(again.created).toBe(0);
  });

  test("registr má otevřené všech pět workflowů", () => {
    expect(readyWorkflows().map((workflow) => workflow.key).sort()).toEqual(
      [
        FEATURES.smsFollowups,
        FEATURES.whatsappFollowups,
        FEATURES.appointmentBooking,
        FEATURES.scheduledCalls,
        FEATURES.crmHandoffs,
      ].sort(),
    );
  });
});

/* ------------------------------- HTTP vrstva ------------------------------ */

let app: TestServer;

beforeAll(async () => {
  app = await startTestServer();
});

afterAll(async () => {
  await app.close();
});

async function loginClient(email: string) {
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (response.status !== 200) throw new Error(`Klientský účet se nepřihlásil (${response.status}).`);
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

function jsonHeaders(cookie: string, extra: Record<string, string> = {}) {
  return { "Content-Type": "application/json", Cookie: cookie, ...extra };
}

describe("HTTP – autorizace a feature gating", () => {
  test("administrátorské endpointy vyžadují session", async () => {
    const response = await fetch(
      `${app.baseUrl}/api/admin/appointments?clientId=${randomUUID()}`,
    );
    expect(response.status).toBe(401);
  });

  test("portál bez zapnuté funkce dostane 403, ne prázdný seznam", async () => {
    const client = await makeClient({ password: PASSWORD });
    const cookie = await loginClient(client.email);

    const slots = await fetch(`${app.baseUrl}/api/portal/appointments/slots`, {
      headers: jsonHeaders(cookie),
    });
    expect(slots.status).toBe(403);

    const handoffs = await fetch(`${app.baseUrl}/api/portal/handoffs`, {
      headers: jsonHeaders(cookie),
    });
    expect(handoffs.status).toBe(403);

    // Klientská session nesmí projít na administrátorskou routu.
    const admin = await fetch(
      `${app.baseUrl}/api/admin/appointments?clientId=${client.clientId}`,
      { headers: jsonHeaders(cookie) },
    );
    expect(admin.status).not.toBe(200);
  });

  test("portál se zapnutou funkcí založí jeden termín i při opakování", async () => {
    const client = await makeClient({ password: PASSWORD });
    const cookie = await loginClient(client.email);
    await enableFeatures(client.clientId, [FEATURES.appointmentBooking]);
    await configure(client.clientId, FEATURES.appointmentBooking, {});

    const slots = await fetch(`${app.baseUrl}/api/portal/appointments/slots`, {
      headers: jsonHeaders(cookie),
    });
    expect(slots.status).toBe(200);
    const payload = (await slots.json()) as { configured: boolean; slots: string[] };
    expect(payload.configured).toBe(true);
    expect(payload.slots.length).toBeGreaterThan(0);

    const startsAt = payload.slots[0];
    const key = `web-${randomUUID()}`;
    const send = () =>
      fetch(`${app.baseUrl}/api/portal/appointments`, {
        method: "POST",
        headers: jsonHeaders(cookie, { "Idempotency-Key": key }),
        body: JSON.stringify({ startsAt, service: "Konzultace" }),
      });

    const first = await send();
    expect(first.status).toBe(201);
    const again = await send();
    expect(again.status).toBe(201);
    const firstBody = (await first.json()) as { appointment: { id: string } };
    const againBody = (await again.json()) as { appointment: { id: string } };
    expect(againBody.appointment.id).toBe(firstBody.appointment.id);

    const { rows } = await authPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM appointments WHERE client_id = $1`,
      [client.clientId],
    );
    expect(rows[0].count).toBe(1);
  });

  test("dvě souběžné žádosti jednoho klienta na stejný slot: jedna uspěje", async () => {
    const client = await makeClient({ password: PASSWORD });
    const cookie = await loginClient(client.email);
    await enableFeatures(client.clientId, [FEATURES.appointmentBooking]);
    await configure(client.clientId, FEATURES.appointmentBooking, OPEN_ALL_WEEK);

    const slotsResponse = await fetch(`${app.baseUrl}/api/portal/appointments/slots`, {
      headers: jsonHeaders(cookie),
    });
    const slots = (await slotsResponse.json()) as { slots: string[] };
    const startsAt = slots.slots[0];

    const post = () =>
      fetch(`${app.baseUrl}/api/portal/appointments`, {
        method: "POST",
        headers: jsonHeaders(cookie, { "Idempotency-Key": `web-${randomUUID()}` }),
        body: JSON.stringify({ startsAt }),
      });

    const results = await Promise.all([post(), post()]);
    const statuses = results.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);

    const { rows } = await authPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM appointments WHERE client_id = $1`,
      [client.clientId],
    );
    expect(rows[0].count).toBe(1);
  });

  test("portál nevidí přiřazení, verzi ani interní historii", async () => {
    const client = await makeClient({ password: PASSWORD });
    const cookie = await loginClient(client.email);
    await enableFeatures(client.clientId, [FEATURES.crmHandoffs]);
    await withTenant(asClient(client.clientId), (q) =>
      createHandoff(q, {
        clientId: client.clientId,
        summary: "Chce zpětnou vazbu k poslední návštěvě.",
        idempotencyKey: `test:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "admin",
        assignedTo: "Interní řešitel",
        priority: "high",
      }),
    );

    const response = await fetch(`${app.baseUrl}/api/portal/handoffs`, {
      headers: jsonHeaders(cookie),
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      handoffs: Record<string, unknown>[];
      simulationOnly: boolean;
    };
    expect(payload.simulationOnly).toBe(true);
    expect(payload.handoffs).toHaveLength(1);
    expect(payload.handoffs[0].summary).toContain("zpětnou vazbu");
    for (const forbidden of ["assignedTo", "version", "contactPhone", "sourceId", "dataOrigin"]) {
      expect(payload.handoffs[0]).not.toHaveProperty(forbidden);
    }
  });
});
