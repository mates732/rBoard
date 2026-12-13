/**
 * Měsíční hranice, časová pásma a opakovaný rollover.
 *
 * Fakturační období se počítá v Europe/Prague, takže událost z 31. 12. 23:30
 * UTC patří do ledna podle pražského času (00:30). Testy ověřují, že se
 * hranice neposouvá a že opakovaný rollover nic nerozbije.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { recordBillableUsage } from "../server/budget";
import { authPool, cleanupClient, createTestClient, ensureAdminUser, withTenant } from "./helpers";
import { currentPeriod, rolloverPeriod } from "../server/budget";
import type { TenantContext } from "../server/db";

let adminCtx: TenantContext;
const clients: string[] = [];

beforeAll(async () => {
  const userId = await ensureAdminUser();
  adminCtx = { userId, role: "admin", clientId: null };
});

afterEach(async () => {
  while (clients.length) {
    await cleanupClient(clients.pop()!);
  }
});

afterAll(async () => {
  // Nic dalšího – sdílený pool zavírá setup.
});

async function client(options: Parameters<typeof createTestClient>[0] = {}) {
  const created = await createTestClient(options);
  clients.push(created.clientId);
  return created;
}

const event = (clientId: string, overrides: Record<string, unknown> = {}) => ({
  clientId,
  service: "vapi" as const,
  eventType: "call",
  quantity: 1,
  unit: "minute",
  occurredAt: new Date().toISOString(),
  externalId: `per-${randomUUID()}`,
  unitPriceCzk: 10,
  costCzk: 4,
  ...overrides,
});

describe("měsíční hranice a časové pásmo", () => {
  test("období se počítá v Europe/Prague, ne v UTC", async () => {
    const { clientId } = await client();
    // 31. 12. 2024 23:30 UTC = 1. 1. 2025 00:30 Prague → leden 2025.
    await recordBillableUsage(adminCtx, event(clientId, { occurredAt: "2024-12-31T23:30:00Z" }));
    // 31. 12. 2024 22:30 UTC = 23:30 Prague → prosinec 2024.
    await recordBillableUsage(adminCtx, event(clientId, { occurredAt: "2024-12-31T22:30:00Z" }));

    const { rows } = await authPool.query<{ budget_period: string }>(
      `SELECT budget_period FROM usage_events WHERE client_id = $1 ORDER BY occurred_at`,
      [clientId],
    );
    expect(rows.map((r) => r.budget_period)).toEqual(["2024-12", "2025-01"]);
  });

  test("letní čas se počítá správně (posun +02:00)", async () => {
    const { clientId } = await client();
    // 30. 6. 2024 22:30 UTC = 1. 7. 2024 00:30 Prague (CEST).
    await recordBillableUsage(adminCtx, event(clientId, { occurredAt: "2024-06-30T22:30:00Z" }));
    const { rows } = await authPool.query<{ budget_period: string }>(
      `SELECT budget_period FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(rows[0].budget_period).toBe("2024-07");
  });

  test("přesně na hranici měsíce rozhoduje pražský půlnoc", async () => {
    const { clientId } = await client();
    // 1. 3. 2024 00:00 Prague = 29. 2. 2024 23:00 UTC.
    await recordBillableUsage(adminCtx, event(clientId, { occurredAt: "2024-02-29T23:00:00Z" }));
    const { rows } = await authPool.query<{ budget_period: string }>(
      `SELECT budget_period FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(rows[0].budget_period).toBe("2024-03");
  });

  test("trigger přepočítá období i při změně occurred_at", async () => {
    const { clientId } = await client();
    const result = await recordBillableUsage(adminCtx, event(clientId, { occurredAt: "2024-05-10T10:00:00Z" }));
    await authPool.query(`UPDATE usage_events SET occurred_at = '2024-07-10T10:00:00Z' WHERE id = $1`, [
      result.eventId,
    ]);
    const { rows } = await authPool.query<{ budget_period: string }>(
      `SELECT budget_period FROM usage_events WHERE id = $1`,
      [result.eventId],
    );
    expect(rows[0].budget_period).toBe("2024-07");
  });

  test("aktuální období odpovídá pražskému měsíci", async () => {
    const { rows } = await authPool.query<{ period: string }>(
      `SELECT to_char(now() AT TIME ZONE 'Europe/Prague', 'YYYY-MM') AS period`,
    );
    const period = await withTenant(adminCtx, (q) => currentPeriod(q));
    expect(period).toBe(rows[0].period);
  });
});

describe("opakovaný rollover", () => {
  test("druhý rollover ve stejném období nic neudělá", async () => {
    const { clientId, assistantId } = await client({ budgetCzk: 10, postBudgetEnabled: false });
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    // Posun do minulého období.
    await authPool.query(
      `UPDATE clients SET budget_period = to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM')
        WHERE id = $1`,
      [clientId],
    );

    const first = await withTenant(adminCtx, (q) => rolloverPeriod(q, clientId));
    expect(first.changed).toBe(true);
    expect(first.resumed).toBe(1);

    const second = await withTenant(adminCtx, (q) => rolloverPeriod(q, clientId));
    expect(second.changed).toBe(false);
    expect(second.resumed).toBe(0);

    // Asistent zůstává aktivní, žádné duplicitní úlohy.
    const assistant = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(assistant.rows[0].status).toBe("active");
    expect(assistant.rows[0].budget_paused).toBe(false);
  });

  test("rollover nemaže historii a nové období začíná od nuly", async () => {
    const { clientId } = await client({ budgetCzk: 100 });
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 4, unitPriceCzk: 10 }));

    await authPool.query(`UPDATE usage_events SET occurred_at = now() - interval '1 month' WHERE client_id = $1`, [
      clientId,
    ]);
    await authPool.query(
      `UPDATE clients SET budget_period = to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM')
        WHERE id = $1`,
      [clientId],
    );

    const fresh = await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    expect(fresh.usedCzk).toBe(10);
    expect(fresh.remainingCzk).toBe(90);

    // Stará událost zůstala.
    const { rows } = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(rows[0].count)).toBe(2);
  });

  test("rollover obnoví jen asistenty pozastavené rozpočtem, ne ručně", async () => {
    const { clientId, assistantId } = await client({ budgetCzk: 10, postBudgetEnabled: false });
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    // Druhý asistent pozastavený ručně administrátorem.
    const manual = await authPool.query<{ id: string }>(
      `INSERT INTO assistants (client_id, name, provider, external_id, phone_number, status, budget_paused, data_origin)
       VALUES ($1,'Ručně pozastavený','vapi',$2,'+420111000111','paused',false,'mock') RETURNING id`,
      [clientId, `manual-${randomUUID()}`],
    );

    await authPool.query(
      `UPDATE clients SET budget_period = to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM')
        WHERE id = $1`,
      [clientId],
    );
    const result = await withTenant(adminCtx, (q) => rolloverPeriod(q, clientId));
    expect(result.resumed).toBe(1);

    const budgetPaused = await authPool.query<{ status: string }>(`SELECT status FROM assistants WHERE id = $1`, [
      assistantId,
    ]);
    expect(budgetPaused.rows[0].status).toBe("active");

    const manualRow = await authPool.query<{ status: string }>(`SELECT status FROM assistants WHERE id = $1`, [
      manual.rows[0].id,
    ]);
    expect(manualRow.rows[0].status).toBe("paused");
  });
});
