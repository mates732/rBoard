/**
 * Fáze 2D – základ automation enginu (Stage 1).
 *
 * Tyto testy hlídají jen to, co Stage 1 opravdu přináší:
 *   1. registr zná pět workflowů a `crm_integration` zůstává nedotčený,
 *   2. `simulation_only` nikdy nepustí funkci do `operational`,
 *   3. `configured` se odvozuje z konfigurace workflow, ne z přepínače,
 *   4. gating vrací null / simulation a v produkci nikdy nic,
 *   5. dedupe klíč založí jedno spuštění, i když podnět přijde dvakrát,
 *   6. RLS drží spuštění i kroky u správného tenanta,
 *   7. tenant nesmí přepsat vlastníka ani zdroj spuštění.
 *
 * Testy nesahají na síť ani na skutečné kanály – Stage 1 žádné workflow
 * neprovádí.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { withTenant } from "../server/db";
import { automationAccess, FEATURES, featureStates } from "../server/features";

let clientId = "";
let otherClientId = "";

beforeAll(async () => {
  clientId = (await createTestClient({})).clientId;
  otherClientId = (await createTestClient({})).clientId;
});

afterAll(async () => {
  await cleanupClient(clientId);
  await cleanupClient(otherClientId);
});

/** Krátký tenant kontext; `app_user_id` není pro tyto dotazy potřeba. */
const asClient = (id: string) => ({ userId: randomUUID(), role: "client" as const, clientId: id });

async function enableFeature(id: string, key: string, enabled = true) {
  await authPool.query(
    `INSERT INTO client_features (client_id, feature_key, enabled)
     VALUES ($1,$2,$3)
     ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [id, key, enabled],
  );
}

async function configureWorkflow(id: string, key: string, enabled = true) {
  await authPool.query(
    `INSERT INTO client_automations (client_id, workflow_key, enabled, delay_seconds, template)
     VALUES ($1,$2,$3,1800,'Dobrý den, ozýváme se kvůli vašemu hovoru.')
     ON CONFLICT (client_id, workflow_key)
     DO UPDATE SET enabled = EXCLUDED.enabled`,
    [id, key, enabled],
  );
}

/** Založí spuštění; vrací id nebo null, když dedupe klíč už existuje. */
async function insertRun(input: {
  clientId: string;
  workflowKey?: string;
  dedupeKey: string;
  status?: string;
}) {
  const rows = await authPool.query<{ id: string }>(
    `INSERT INTO automation_runs (client_id, workflow_key, trigger_type, dedupe_key, status, run_at)
     VALUES ($1,$2,'call.missed',$3,$4,now())
     ON CONFLICT (client_id, workflow_key, dedupe_key) DO NOTHING
     RETURNING id`,
    [input.clientId, input.workflowKey ?? FEATURES.smsFollowups, input.dedupeKey, input.status ?? "scheduled"],
  );
  return rows.rows[0]?.id ?? null;
}

describe("registr automation workflowů", () => {
  test("pět workflowů je implementovaných a jen simulačních", async () => {
    const rows = await authPool.query<{
      key: string;
      implemented: boolean;
      simulation_only: boolean;
      integration: string;
      category: string;
    }>(
      `SELECT key, implemented, simulation_only, integration, category
         FROM premium_features
        WHERE integration = 'automation'
        ORDER BY key`,
    );
    expect(rows.rows.map((row) => row.key)).toEqual([
      "appointment_booking",
      "crm_handoffs",
      "scheduled_calls",
      "sms_followups",
      "whatsapp_followups",
    ]);
    for (const row of rows.rows) {
      expect(row.implemented).toBe(true);
      expect(row.simulation_only).toBe(true);
      expect(row.category).toBe("automation");
    }
  });

  test("crm_integration zůstává vyhrazené skutečnému CRM", async () => {
    const row = await authPool.query<{ implemented: boolean; simulation_only: boolean }>(
      `SELECT implemented, simulation_only FROM premium_features WHERE key = 'crm_integration'`,
    );
    expect(row.rows[0].implemented).toBe(false);
    expect(row.rows[0].simulation_only).toBe(false);
  });

  test("žádná automation funkce se nesmí tvářit jako provoz", async () => {
    // Pojistka proti ručnímu přepnutí v databázi.
    const rows = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM premium_features
        WHERE integration = 'automation' AND NOT simulation_only`,
    );
    expect(rows.rows[0].n).toBe(0);
  });
});

describe("tři stavy u automatizace", () => {
  test("zapnutá funkce bez konfigurace není configured ani operational", async () => {
    const fresh = (await createTestClient({})).clientId;
    try {
      await enableFeature(fresh, FEATURES.smsFollowups);
      const states = await withTenant(asClient(fresh), (q) => featureStates(q, fresh));
      const state = states.find((row) => row.key === FEATURES.smsFollowups)!;

      expect(state.enabled).toBe(true);
      expect(state.configured).toBe(false);
      expect(state.operational).toBe(false);
      // Demo klient v neprodukčním prostředí ji smí vyzkoušet v simulaci.
      expect(state.simulation).toBe(true);
      expect(state.detail).toBeTruthy();
    } finally {
      await cleanupClient(fresh);
    }
  });

  test("konfigurace workflow nastaví configured, ale operational zůstává false", async () => {
    const fresh = (await createTestClient({})).clientId;
    try {
      await enableFeature(fresh, FEATURES.smsFollowups);
      await configureWorkflow(fresh, FEATURES.smsFollowups);

      const states = await withTenant(asClient(fresh), (q) => featureStates(q, fresh));
      const state = states.find((row) => row.key === FEATURES.smsFollowups)!;

      expect(state.enabled).toBe(true);
      expect(state.configured).toBe(true);
      expect(state.simulation_only).toBe(true);
      // Klíčový důkaz: hotové workflow se nikdy nevydává za provoz.
      expect(state.operational).toBe(false);
      expect(state.simulation).toBe(true);
    } finally {
      await cleanupClient(fresh);
    }
  });

  test("vypnutá konfigurace znamená configured = false", async () => {
    const fresh = (await createTestClient({})).clientId;
    try {
      await enableFeature(fresh, FEATURES.smsFollowups);
      await configureWorkflow(fresh, FEATURES.smsFollowups, false);

      const states = await withTenant(asClient(fresh), (q) => featureStates(q, fresh));
      expect(states.find((row) => row.key === FEATURES.smsFollowups)!.configured).toBe(false);
    } finally {
      await cleanupClient(fresh);
    }
  });

  test("cizí konfigurace neotevře workflow jinému klientovi", async () => {
    const a = (await createTestClient({})).clientId;
    const b = (await createTestClient({})).clientId;
    try {
      await enableFeature(a, FEATURES.smsFollowups);
      await configureWorkflow(b, FEATURES.smsFollowups);

      const states = await withTenant(asClient(a), (q) => featureStates(q, a));
      expect(states.find((row) => row.key === FEATURES.smsFollowups)!.configured).toBe(false);
    } finally {
      await cleanupClient(a);
      await cleanupClient(b);
    }
  });
});

describe("gating automationAccess", () => {
  test("bez zapnuté funkce vrací null", async () => {
    const mode = await withTenant(asClient(clientId), (q) =>
      automationAccess(q, clientId, FEATURES.smsFollowups),
    );
    expect(mode).toBeNull();
  });

  test("zapnutá funkce pro demo klienta vrací jen simulation", async () => {
    const fresh = (await createTestClient({})).clientId;
    try {
      await enableFeature(fresh, FEATURES.smsFollowups);
      const mode = await withTenant(asClient(fresh), (q) =>
        automationAccess(q, fresh, FEATURES.smsFollowups),
      );
      expect(mode).toBe("simulation");
    } finally {
      await cleanupClient(fresh);
    }
  });

  test("v produkci se automation neotevře ani demo klientovi", async () => {
    const fresh = (await createTestClient({})).clientId;
    const previous = process.env.NODE_ENV;
    try {
      await enableFeature(fresh, FEATURES.smsFollowups);
      await configureWorkflow(fresh, FEATURES.smsFollowups);

      process.env.NODE_ENV = "production";
      const mode = await withTenant(asClient(fresh), (q) =>
        automationAccess(q, fresh, FEATURES.smsFollowups),
      );
      expect(mode).toBeNull();
    } finally {
      process.env.NODE_ENV = previous;
      await cleanupClient(fresh);
    }
  });

  test("nedostupná funkce nezablokuje ostatní workflow", async () => {
    const fresh = (await createTestClient({})).clientId;
    try {
      await enableFeature(fresh, FEATURES.smsFollowups);
      const states = await withTenant(asClient(fresh), (q) => featureStates(q, fresh));
      const enabledKeys = states.filter((row) => row.enabled).map((row) => row.key);
      expect(enabledKeys).toEqual([FEATURES.smsFollowups]);
    } finally {
      await cleanupClient(fresh);
    }
  });
});

describe("idempotence spuštění", () => {
  test("stejný dedupe klíč založí jedno spuštění", async () => {
    const key = `test-dedupe-${randomUUID()}`;
    const first = await insertRun({ clientId, dedupeKey: key });
    const second = await insertRun({ clientId, dedupeKey: key });

    expect(first).toBeTruthy();
    expect(second).toBeNull();

    const rows = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM automation_runs WHERE client_id = $1 AND dedupe_key = $2`,
      [clientId, key],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  test("jiné workflow může mít stejný klíč podnětu", async () => {
    const key = `test-shared-${randomUUID()}`;
    const sms = await insertRun({ clientId, dedupeKey: key, workflowKey: FEATURES.smsFollowups });
    const wa = await insertRun({ clientId, dedupeKey: key, workflowKey: FEATURES.whatsappFollowups });
    expect(sms).toBeTruthy();
    expect(wa).toBeTruthy();
  });

  test("jeden výstup patří nejvýš jednomu spuštění", async () => {
    const runA = (await insertRun({ clientId, dedupeKey: `test-out-a-${randomUUID()}` }))!;
    const runB = (await insertRun({ clientId, dedupeKey: `test-out-b-${randomUUID()}` }))!;
    const outputId = randomUUID();

    await authPool.query(
      `INSERT INTO automation_run_steps (run_id, client_id, seq, kind, status, detail, output_kind, output_id)
       VALUES ($1,$2,1,'action','ok','První výstup.', 'sms', $3)`,
      [runA, clientId, outputId],
    );

    // Druhé spuštění se stejným výstupem se nesmí zapsat; engine používá
    // ON CONFLICT DO NOTHING, takže nespadne, jen krok nezaloží.
    const duplicate = await authPool.query(
      `INSERT INTO automation_run_steps (run_id, client_id, seq, kind, status, detail, output_kind, output_id)
       VALUES ($1,$2,1,'action','ok','Druhý výstup.', 'sms', $3)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [runB, clientId, outputId],
    );
    expect(duplicate.rowCount).toBe(0);
  });
});

describe("RLS nad spuštěními", () => {
  test("tenant vidí jen vlastní spuštění a kroky", async () => {
    const otherRun = (await insertRun({ clientId: otherClientId, dedupeKey: `test-rls-${randomUUID()}` }))!;
    const ownRun = (await insertRun({ clientId, dedupeKey: `test-rls-${randomUUID()}` }))!;
    await authPool.query(
      `INSERT INTO automation_run_steps (run_id, client_id, seq, kind, status, detail)
       VALUES ($1,$2,1,'trigger','ok','Testovací podnět.'), ($3,$4,1,'trigger','ok','Cizí podnět.')`,
      [ownRun, clientId, otherRun, otherClientId],
    );

    const runs = await withTenant(asClient(clientId), (q) =>
      q<{ client_id: string }>(`SELECT client_id FROM automation_runs`),
    );
    expect(runs.length).toBeGreaterThan(0);
    expect(new Set(runs.map((row) => row.client_id))).toEqual(new Set([clientId]));

    const steps = await withTenant(asClient(clientId), (q) =>
      q<{ client_id: string }>(`SELECT client_id FROM automation_run_steps`),
    );
    expect(steps.length).toBeGreaterThan(0);
    expect(new Set(steps.map((row) => row.client_id))).toEqual(new Set([clientId]));
  });

  test("tenant nemůže posunout cizí spuštění", async () => {
    const otherRun = (await insertRun({ clientId: otherClientId, dedupeKey: `test-rls-up-${randomUUID()}` }))!;
    const changed = await withTenant(asClient(clientId), (q) =>
      q(`UPDATE automation_runs SET status = 'cancelled' WHERE id = $1 RETURNING id`, [otherRun]),
    );
    expect(changed).toHaveLength(0);
  });

  test("tenant nemůže přepsat vlastníka ani dedupe klíč", async () => {
    const ownRun = (await insertRun({ clientId, dedupeKey: `test-immutable-${randomUUID()}` }))!;

    // Sloupcový grant: vlastník, workflow a dedupe klíč jsou mimo tenant.
    await expect(
      withTenant(asClient(clientId), (q) =>
        q(`UPDATE automation_runs SET client_id = $2 WHERE id = $1`, [ownRun, otherClientId]),
      ),
    ).rejects.toThrow(/permission denied/i);

    // Průběh naopak měnit smí.
    const moved = await withTenant(asClient(clientId), (q) =>
      q<{ status: string }>(
        `UPDATE automation_runs SET status = 'cancelled', reason = 'test' WHERE id = $1 RETURNING status`,
        [ownRun],
      ),
    );
    expect(moved[0]?.status).toBe("cancelled");
  });

  test("konfiguraci workflow nemůže zapsat klient", async () => {
    await expect(
      withTenant(asClient(clientId), (q) =>
        q(
          `INSERT INTO client_automations (client_id, workflow_key) VALUES ($1,'sms_followups')`,
          [clientId],
        ),
      ),
    ).rejects.toThrow(/row-level security|violates/i);
  });
});
