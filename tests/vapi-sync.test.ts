/**
 * Vapi outbox – naplánování, retry a rozlišení interního vs. potvrzeného stavu.
 *
 * Důležité: testy NIKDY nevolají skutečné Vapi API. Ověřují, že bez klíče
 * systém správně hlásí `not_configured` a nikdy netvrdí, že je asistent
 * pozastavený u poskytovatele. Skutečné volání vyžaduje VAPI_API_KEY.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { recordBillableUsage } from "../server/budget";
import { requestRemotePause, requestRemoteResume, syncAssistant, syncDueRemote } from "../server/assistant-sync";
import { authPool, cleanupClient, createTestClient, ensureAdminUser, withTenant } from "./helpers";
import type { TenantContext } from "../server/db";

let adminCtx: TenantContext;
let clientId: string | null = null;
let assistantId: string | null = null;

beforeEach(async () => {
  const userId = await ensureAdminUser();
  adminCtx = { userId, role: "admin", clientId: null };
  // Klíč v testech nikdy nesmí existovat – jinak by testy volaly reálné Vapi.
  delete process.env.VAPI_API_KEY;
});

afterEach(async () => {
  if (clientId) {
    await authPool.query(`DELETE FROM jobs WHERE payload->'assistantIds' ? $1`, [assistantId ?? ""]);
    await cleanupClient(clientId);
    clientId = null;
    assistantId = null;
  }
});

const event = (id: string, overrides: Record<string, unknown> = {}) => ({
  clientId: id,
  service: "vapi" as const,
  eventType: "call",
  quantity: 1,
  unit: "minute",
  occurredAt: new Date().toISOString(),
  externalId: `vapi-${randomUUID()}`,
  unitPriceCzk: 10,
  costCzk: 4,
  ...overrides,
});

describe("Vapi outbox", () => {
  test("pozastavení rozpočtem vytvoří outbox záznam i úlohu", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    const state = await authPool.query<{
      desired_status: string;
      applied_status: string;
      detached_assistant_id: string;
    }>(`SELECT desired_status, applied_status, detached_assistant_id FROM assistant_remote_state WHERE assistant_id = $1`, [
      assistantId,
    ]);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].desired_status).toBe("paused");
    // Klíčové: interní stav se nesmí vydávat za potvrzený.
    expect(state.rows[0].applied_status).toBe("active");
    expect(state.rows[0].detached_assistant_id).toStartWith("vapi-test-");

    const jobs = await authPool.query<{ kind: string; status: string; payload: { assistantIds: string[] } }>(
      `SELECT kind, status, payload FROM jobs WHERE kind = 'vapi.sync_assistant' AND payload->'assistantIds' ? $1`,
      [assistantId],
    );
    expect(jobs.rows.length).toBeGreaterThanOrEqual(1);
    expect(jobs.rows[0].status).toBe("pending");
    expect(jobs.rows[0].payload.assistantIds).toContain(assistantId!);

    // Interní stav asistenta a potvrzený vzdálený stav jsou oddělené sloupce:
    // asistent je v rBoardu pozastavený, ale u Vapi zatím nepotvrzeně aktivní.
    const view = await authPool.query<{ status: string; desired_status: string; applied_status: string; sync_status: string }>(
      `SELECT status, desired_status, applied_status, sync_status FROM assistant_remote_status WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(view.rows[0].status).toBe("paused");
    expect(view.rows[0].desired_status).toBe("paused");
    expect(view.rows[0].applied_status).toBe("active");
    expect(view.rows[0].sync_status).toBe("pending");
  });

  test("bez VAPI_API_KEY se stav neoznačí jako potvrzený a zapíše se chyba", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    const result = await syncAssistant(assistantId!);
    expect(result.status).toBe("not_configured");

    const state = await authPool.query<{ applied_status: string; last_error: string }>(
      `SELECT applied_status, last_error FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    // applied_status zůstává 'active' – asistent u Vapi stále může zvonit.
    expect(state.rows[0].applied_status).toBe("active");
    expect(state.rows[0].last_error).toContain("VAPI_API_KEY");
  });

  test("opakované volání je idempotentní a neposílá další úlohy", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    const jobsBefore = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs WHERE payload->'assistantIds' ? $1`,
      [assistantId],
    );

    // Další pokus o pozastavení (např. další událost) nesmí přidat novou úlohu.
    await withTenant(adminCtx, async (q) => {
      const pending = await requestRemotePause(q, clientId!);
      expect(pending).toHaveLength(0);
    });

    const jobsAfter = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs WHERE payload->'assistantIds' ? $1`,
      [assistantId],
    );
    expect(jobsAfter.rows[0].count).toBe(jobsBefore.rows[0].count);

    // Stav se nemění – pořád čeká na potvrzení.
    const state = await authPool.query<{ desired_status: string; applied_status: string }>(
      `SELECT desired_status, applied_status FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(state.rows[0].desired_status).toBe("paused");
    expect(state.rows[0].applied_status).toBe("active");
  });

  test("syncDueRemote vrátí jen záznamy, které jsou na řadě", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    // Posuneme další pokus do budoucnosti – nesmí se zpracovat.
    await authPool.query(
      `UPDATE assistant_remote_state SET next_attempt_at = now() + interval '1 hour' WHERE assistant_id = $1`,
      [assistantId],
    );
    const skipped = await syncDueRemote(50);
    expect(skipped.some((r) => r.assistantId === assistantId)).toBe(false);

    // Po návratu času se zpracuje.
    await authPool.query(`UPDATE assistant_remote_state SET next_attempt_at = now() WHERE assistant_id = $1`, [
      assistantId,
    ]);
    const due = await syncDueRemote(50);
    expect(due.some((r) => r.assistantId === assistantId)).toBe(true);
  });

  test("obnovení po novém období změní požadavek a naplánuje úlohu", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    // Rollover: posun období a další událost.
    await authPool.query(`UPDATE usage_events SET occurred_at = now() - interval '1 month' WHERE client_id = $1`, [clientId]);
    await authPool.query(
      `UPDATE clients SET budget_period = to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM') WHERE id = $1`,
      [clientId],
    );

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 2 }));

    const state = await authPool.query<{ desired_status: string; applied_status: string }>(
      `SELECT desired_status, applied_status FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(state.rows[0].desired_status).toBe("active");
    // V tomto testu se pauza nikdy nedoručila (chybí klíč), takže potvrzený
    // stav zůstává 'active' – systém si nesmí vymyslet, že bylo něco odpojeno.
    expect(state.rows[0].applied_status).toBe("active");

    const jobs = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs WHERE kind = 'vapi.sync_assistant' AND payload->>'reason' = 'budget_resumed'`,
    );
    expect(Number(jobs.rows[0].count)).toBeGreaterThanOrEqual(1);
  });

  /**
   * Regrese: dřív rollover obnovil asistenta jen v databázi a do Vapi se
   * neposlal požadavek, takže asistent zůstal odpojený od čísla navždy.
   */
  test("regrese: obnovení po novém měsíci naplánuje doručení do Vapi", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    const paused = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(paused.rows[0].budget_paused).toBe(true);

    // Přechod do nového období.
    await authPool.query(`UPDATE usage_events SET occurred_at = now() - interval '1 month' WHERE client_id = $1`, [
      clientId,
    ]);
    await authPool.query(
      `UPDATE clients SET budget_period = to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM') WHERE id = $1`,
      [clientId],
    );

    const jobsBefore = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs WHERE kind = 'vapi.sync_assistant' AND payload->>'reason' = 'budget_resumed'`,
    );

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 2 }));

    const jobsAfter = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs WHERE kind = 'vapi.sync_assistant' AND payload->>'reason' = 'budget_resumed'`,
    );
    expect(Number(jobsAfter.rows[0].count)).toBe(Number(jobsBefore.rows[0].count) + 1);

    // A outbox čeká na doručení – interní stav 'active' není důkaz.
    const state = await authPool.query<{ desired_status: string; applied_status: string; attempts: number }>(
      `SELECT desired_status, applied_status, attempts FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(state.rows[0].desired_status).toBe("active");
    expect(state.rows[0].attempts).toBe(0);

    const resumed = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(resumed.rows[0].budget_paused).toBe(false);
    expect(resumed.rows[0].status).toBe("active");
  });

  test("requestRemoteResume nic neudělá, když asistent není pozastavený", async () => {
    const created = await createTestClient({ budgetCzk: 0, postBudgetEnabled: true });
    clientId = created.clientId;
    assistantId = created.assistantId;

    const resumed = await withTenant(adminCtx, (q) => requestRemoteResume(q, clientId!));
    expect(resumed).toHaveLength(0);
  });

  test("chybný stav se retryuje s odkladem a nikdy se neoznačí jako hotový", async () => {
    const created = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    clientId = created.clientId;
    assistantId = created.assistantId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    // Simulace selhání dodávky: ručně nastavíme stav, jako by API vrátilo chybu.
    await authPool.query(
      `UPDATE assistant_remote_state
          SET attempts = 1, last_error = 'Vapi vrátil 500', next_attempt_at = now() + interval '120 seconds'
        WHERE assistant_id = $1`,
      [assistantId],
    );
    const result = await syncAssistant(assistantId!);
    expect(result.status).toBe("not_configured");
    // applied_status se nesmí změnit, dokud API nepotvrdí.
    const state = await authPool.query<{ applied_status: string }>(
      `SELECT applied_status FROM assistant_remote_state WHERE assistant_id = $1`,
      [assistantId],
    );
    expect(state.rows[0].applied_status).toBe("active");
  });

  test("různí klienti mají oddělený outbox", async () => {
    const first = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    const second = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });

    try {
      await recordBillableUsage(adminCtx, event(first.clientId, { quantity: 1, unitPriceCzk: 10 }));
      await recordBillableUsage(adminCtx, event(second.clientId, { quantity: 1, unitPriceCzk: 10 }));

      const rows = await authPool.query<{ assistant_id: string }>(
        `SELECT assistant_id FROM assistant_remote_state WHERE assistant_id = ANY($1::uuid[])`,
        [[first.assistantId, second.assistantId]],
      );
      expect(rows.rows).toHaveLength(2);
    } finally {
      await cleanupClient(first.clientId);
      await cleanupClient(second.clientId);
    }
  });
});
