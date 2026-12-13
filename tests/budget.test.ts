/**
 * Rozpočtová logika – post-budget ON/OFF, vyčerpání, duplicity, souběh,
 * výpočty a měsíční obnova.
 *
 * Testy volají skutečný `recordBillableUsage` proti izolované databázi,
 * takže ověřují SQL, zámky i triggery – ne mock.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { recordBillableUsage, budgetProfile, currentPeriod, setBudget } from "../server/budget";
import { authPool, cleanupClient, createTestClient, ensureAdminUser } from "./helpers";
import type { TenantContext } from "../server/db";

let adminCtx: TenantContext;
let currentClient: string | null = null;

beforeEach(async () => {
  const userId = await ensureAdminUser();
  adminCtx = { userId, role: "admin", clientId: null };
});

afterEach(async () => {
  if (currentClient) {
    await cleanupClient(currentClient);
    currentClient = null;
  }
});

const event = (clientId: string, overrides: Partial<Parameters<typeof recordBillableUsage>[1]> = {}) => ({
  clientId,
  service: "vapi" as const,
  eventType: "call",
  quantity: 1,
  unit: "minute",
  occurredAt: new Date().toISOString(),
  externalId: `test-${randomUUID()}`,
  unitPriceCzk: 10,
  costCzk: 4,
  ...overrides,
});

describe("post-budget OFF", () => {
  test("spotřeba se započítá do rozpočtu a asistent se pozastaví při vyčerpání", async () => {
    const { clientId, assistantId } = await createTestClient({ budgetCzk: 100, postBudgetEnabled: false });
    currentClient = clientId;

    // 6 minut × 10 Kč = 60 Kč z rozpočtu 100 Kč.
    const first = await recordBillableUsage(adminCtx, event(clientId, { quantity: 6, unitPriceCzk: 10 }));
    expect(first.action).toBe("allowed");
    expect(first.budgetAmount).toBe(60);
    expect(first.postBudgetAmount).toBe(0);
    expect(first.usedCzk).toBe(60);
    expect(first.remainingCzk).toBe(40);
    expect(first.paused).toBe(false);

    // Asistent po první události běží dál.
    const running = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(running.rows[0].status).toBe("active");
    expect(running.rows[0].budget_paused).toBe(false);

    // 4 minuty × 10 Kč = 40 Kč → přesně na hranici rozpočtu.
    const second = await recordBillableUsage(adminCtx, event(clientId, { quantity: 4, unitPriceCzk: 10 }));
    expect(second.action).toBe("allowed");
    expect(second.usedCzk).toBe(100);
    expect(second.remainingCzk).toBe(0);
    expect(second.paused).toBe(true);

    // Rozpočet vyčerpán → asistent pozastaven, ale jen interně (Vapi bez klíče).
    const paused = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(paused.rows[0].status).toBe("paused");
    expect(paused.rows[0].budget_paused).toBe(true);
  });

  test("další událost po vyčerpání se odmítne a nezapíše", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 50, postBudgetEnabled: false });
    currentClient = clientId;

    const used = await recordBillableUsage(adminCtx, event(clientId, { quantity: 5, unitPriceCzk: 10 }));
    expect(used.action).toBe("allowed");
    expect(used.usedCzk).toBe(50);

    const blocked = await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    expect(blocked.action).toBe("over_budget_blocked");
    expect(blocked.budgetAmount).toBe(0);
    expect(blocked.postBudgetAmount).toBe(0);

    // V DB zůstala jediná událost – odmítnutá se neuložila.
    const remaining = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(remaining.rows[0].count)).toBe(1);

    // A do auditu se zapsal důvod odmítnutí.
    const audit = await authPool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [clientId],
    );
    expect(audit.rows[0].action).toBe("budget.exhausted_blocked");
  });

  test("přetečení události přes rozpočet se do rozpočtu započte jen zbytkem", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 100, postBudgetEnabled: false });
    currentClient = clientId;

    // 15 minut × 10 Kč = 150 Kč, ale zbývá jen 100 Kč → 100 do rozpočtu, 50 se neúčtuje.
    const result = await recordBillableUsage(adminCtx, event(clientId, { quantity: 15, unitPriceCzk: 10 }));
    expect(result.action).toBe("allowed");
    expect(result.budgetAmount).toBe(100);
    expect(result.postBudgetAmount).toBe(0);
    expect(result.usedCzk).toBe(100);
    expect(result.paused).toBe(true);

    // Metadata musí přebytek zdokumentovat, i když se neúčtuje.
    const { rows } = await authPool.query<{ metadata: { budget?: { over_quantity?: number; absorbed_czk?: number } } }>(
      `SELECT metadata FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(rows[0].metadata.budget?.over_quantity).toBe(5);
    expect(rows[0].metadata.budget?.absorbed_czk).toBe(50);
  });
});

describe("post-budget ON", () => {
  test("rozpočet se vyčerpá a další spotřeba jde zvlášť podle sazebníku", async () => {
    const { clientId, assistantId } = await createTestClient({ budgetCzk: 100, postBudgetEnabled: true });
    currentClient = clientId;

    // Sazby ze sazebníku: vapi 6.5 Kč/min.
    const first = await recordBillableUsage(adminCtx, event(clientId, { quantity: 10, unitPriceCzk: 10 }));
    expect(first.action).toBe("allowed");
    expect(first.usedCzk).toBe(100);
    expect(first.postBudgetAmount).toBe(0);
    // Při ON se asistent nepozastavuje.
    expect(first.paused).toBe(false);

    const second = await recordBillableUsage(adminCtx, event(clientId, { quantity: 4, unitPriceCzk: 10 }));
    expect(second.action).toBe("allowed");
    // Celé nad rozpočet, sazbou 6.5 Kč/min → 26 Kč.
    expect(second.budgetAmount).toBe(0);
    expect(second.postBudgetAmount).toBe(26);
    expect(second.usedCzk).toBe(100);

    const assistant = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(assistant.rows[0].status).toBe("active");
    expect(assistant.rows[0].budget_paused).toBe(false);

    // Profil musí obě části ukazovat odděleně.
    const profile = await (await import("../server/db")).withTenant(adminCtx, (q) => budgetProfile(q, clientId));
    expect(profile?.usedCzk).toBe(100);
    expect(profile?.postBudgetCzk).toBe(26);
    expect(profile?.remainingCzk).toBe(0);
    expect(profile?.percent).toBe(100);
  });

  test("událost přes hranici se rozdělí na část v rozpočtu a část nad rozpočet", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 100, postBudgetEnabled: true });
    currentClient = clientId;

    // 8 min × 10 Kč = 80 Kč do rozpočtu. Zbývá 20 Kč = 2 minuty.
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 8, unitPriceCzk: 10 }));

    // 6 minut × 10 Kč = 60 Kč, z toho 2 min (20 Kč) do rozpočtu, 4 min (4 × 6.5 = 26 Kč) nad.
    const split = await recordBillableUsage(adminCtx, event(clientId, { quantity: 6, unitPriceCzk: 10 }));
    expect(split.action).toBe("allowed");
    expect(split.budgetAmount).toBe(20);
    expect(split.postBudgetAmount).toBe(26);
    expect(split.usedCzk).toBe(100);
    expect(split.postBudgetEnabled).toBe(true);
  });

  test("sazba se bere z budget_rates, takže změna sazebníku se projeví", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 10, postBudgetEnabled: true });
    currentClient = clientId;

    const original = await authPool.query<{ rate_czk: string }>(
      `SELECT rate_czk FROM budget_rates WHERE service = 'vapi'`,
    );
    await authPool.query(`UPDATE budget_rates SET rate_czk = 12.0000 WHERE service = 'vapi'`);
    try {
      await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
      const over = await recordBillableUsage(adminCtx, event(clientId, { quantity: 2, unitPriceCzk: 10 }));
      // 2 min × 12 Kč = 24 Kč, nikoliv 13 Kč (co by dalo hardcoded 6.5).
      expect(over.postBudgetAmount).toBe(24);
    } finally {
      await authPool.query(`UPDATE budget_rates SET rate_czk = $1 WHERE service = 'vapi'`, [original.rows[0].rate_czk]);
    }
  });
});

describe("duplicitní události", () => {
  test("stejné external_id se nezapočítá dvakrát", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 100, postBudgetEnabled: false });
    currentClient = clientId;

    const externalId = `dup-${randomUUID()}`;
    const first = await recordBillableUsage(adminCtx, event(clientId, { externalId, quantity: 3, unitPriceCzk: 10 }));
    expect(first.action).toBe("allowed");
    expect(first.budgetAmount).toBe(30);

    const second = await recordBillableUsage(adminCtx, event(clientId, { externalId, quantity: 3, unitPriceCzk: 10 }));
    expect(second.action).toBe("duplicate");
    expect(second.budgetAmount).toBe(0);
    expect(second.postBudgetAmount).toBe(0);
    // Použitá částka musí zůstat 30 Kč, ne 60 Kč.
    expect(second.usedCzk).toBe(30);

    const { rows } = await authPool.query<{ count: string; sum: string }>(
      `SELECT count(*) AS count, coalesce(sum(budget_amount_czk),0) AS sum FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(rows[0].count)).toBe(1);
    expect(Number(rows[0].sum)).toBe(30);
  });

  test("souběžné duplicity skončí jednou událostí", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 1000 });
    currentClient = clientId;
    const externalId = `race-dup-${randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        recordBillableUsage(adminCtx, event(clientId, { externalId, quantity: 1, unitPriceCzk: 10 })),
      ),
    );
    const allowed = results.filter((r) => r.action === "allowed");
    const duplicates = results.filter((r) => r.action === "duplicate");
    expect(allowed).toHaveLength(1);
    expect(duplicates).toHaveLength(5);

    const { rows } = await authPool.query<{ count: string }>(
      `SELECT count(*) AS count FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(rows[0].count)).toBe(1);
  });
});

describe("souběžné události", () => {
  test("paralelní události nepřekročí rozpočet", async () => {
    // Rozpočet 100 Kč, cena 10 Kč/min → vejde se právě 10 minut.
    const { clientId } = await createTestClient({ budgetCzk: 100, postBudgetEnabled: false });
    currentClient = clientId;

    // 12 paralelních požadavků po 1 minutě. Součet by byl 120 Kč.
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 })),
      ),
    );

    const allowed = results.filter((r) => r.action === "allowed");
    const blocked = results.filter((r) => r.action === "over_budget_blocked");
    expect(allowed).toHaveLength(10);
    expect(blocked).toHaveLength(2);

    const { rows } = await authPool.query<{ sum: string }>(
      `SELECT coalesce(sum(budget_amount_czk),0) AS sum FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    // Nikdy víc než rozpočet.
    expect(Number(rows[0].sum)).toBe(100);
  });

  test("paralelní události s post-budget ON nepřekročí rozpočet v jeho části", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 60, postBudgetEnabled: true });
    currentClient = clientId;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 })),
      ),
    );

    // Všechny projdou (ON), ale část krytá rozpočtem nesmí přesáhnout 60 Kč.
    expect(results.every((r) => r.action === "allowed")).toBe(true);
    const { rows } = await authPool.query<{ budget: string; post: string }>(
      `SELECT coalesce(sum(budget_amount_czk),0) AS budget, coalesce(sum(post_budget_amount_czk),0) AS post
         FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(rows[0].budget)).toBe(60);
    expect(Number(rows[0].post)).toBeGreaterThan(0);
  });
});

describe("měsíční období", () => {
  test("nové období obnoví rozpočet i pozastaveného asistenta", async () => {
    const { clientId, assistantId } = await createTestClient({ budgetCzk: 10, postBudgetEnabled: false });
    currentClient = clientId;

    // Vyčerpá rozpočet → asistent pozastaven.
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));
    const paused = await authPool.query<{ budget_paused: boolean }>(
      `SELECT budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(paused.rows[0].budget_paused).toBe(true);

    // Simulace reálného přechodu měsíce: stará událost se přesune do minulého
    // období (trigger přepočítá budget_period z occurred_at) a klientův marker
    // zůstane na starém měsíci, takže nová událost spustí rollover.
    await authPool.query(
      `UPDATE usage_events
          SET occurred_at = (now() AT TIME ZONE 'Europe/Prague') - interval '1 month'
        WHERE client_id = $1`,
      [clientId],
    );
    await authPool.query(
      `UPDATE clients SET budget_period = to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month', 'YYYY-MM')
        WHERE id = $1`,
      [clientId],
    );

    // Nová událost v novém období: rozpočet je znovu k dispozici a asistent obnoven.
    const fresh = await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 5 }));
    expect(fresh.action).toBe("allowed");
    expect(fresh.usedCzk).toBe(5); // jen nová událost, stará zůstala v minulém období

    const resumed = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(resumed.rows[0].budget_paused).toBe(false);
    expect(resumed.rows[0].status).toBe("active");
  });

  test("historická spotřeba zůstane po změně období zachovaná", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 1000 });
    currentClient = clientId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 3, unitPriceCzk: 10 }));
    const before = await authPool.query<{ count: string; sum: string }>(
      `SELECT count(*) AS count, coalesce(sum(budget_amount_czk),0) AS sum FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(before.rows[0].count)).toBe(1);

    // Posun do minulého období nic nesmaže, jen se změní příslušnost k období.
    await authPool.query(
      `UPDATE usage_events SET occurred_at = (now() AT TIME ZONE 'Europe/Prague') - interval '1 month'
        WHERE client_id = $1`,
      [clientId],
    );
    await recordBillableUsage(adminCtx, event(clientId, { quantity: 1, unitPriceCzk: 10 }));

    const after = await authPool.query<{ count: string; sum: string }>(
      `SELECT count(*) AS count, coalesce(sum(budget_amount_czk),0) AS sum FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(Number(after.rows[0].count)).toBe(2);
    expect(Number(after.rows[0].sum)).toBe(40);

    // Souhrn i historie po měsících zůstávají čitelné.
    const profile = await (await import("../server/db")).withTenant(adminCtx, (q) => budgetProfile(q, clientId));
    expect(profile?.usedCzk).toBe(10);
    const history = await authPool.query<{ period: string; budget: string }>(
      `SELECT budget_period AS period, coalesce(sum(budget_amount_czk),0) AS budget
         FROM usage_events WHERE client_id = $1 GROUP BY budget_period ORDER BY budget_period`,
      [clientId],
    );
    expect(history.rows.length).toBe(2);
    expect(Number(history.rows[0].budget)).toBe(30);
    expect(Number(history.rows[1].budget)).toBe(10);
  });

  test("budget_period se nastaví triggerem i mimo API", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 0 });
    currentClient = clientId;
    await authPool.query(
      `INSERT INTO usage_events (client_id, service, event_type, quantity, unit, occurred_at, external_id, unit_price_czk, amount_czk)
       VALUES ($1,'sms','sent',1,'message','2024-03-15T10:00:00Z',$2,2,2)`,
      [clientId, `trg-${randomUUID()}`],
    );
    const { rows } = await authPool.query<{ budget_period: string }>(
      `SELECT budget_period FROM usage_events WHERE client_id = $1`,
      [clientId],
    );
    expect(rows[0].budget_period).toBe("2024-03");
  });
});

describe("nastavení rozpočtu", () => {
  test("vypnutí post-budgetu při vyčerpaném rozpočtu hned pozastaví asistenta", async () => {
    const { clientId, assistantId } = await createTestClient({ budgetCzk: 50, postBudgetEnabled: true });
    currentClient = clientId;

    await recordBillableUsage(adminCtx, event(clientId, { quantity: 5, unitPriceCzk: 10 }));
    const before = await authPool.query<{ status: string }>(`SELECT status FROM assistants WHERE id = $1`, [assistantId]);
    expect(before.rows[0].status).toBe("active");

    const result = await setBudget(adminCtx, clientId, { postBudgetEnabled: false });
    expect(result?.paused).toHaveLength(1);

    const after = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [assistantId],
    );
    expect(after.rows[0].status).toBe("paused");
    expect(after.rows[0].budget_paused).toBe(true);
  });

  test("rozpočet 0 znamená bez limitu a nic se neblokuje", async () => {
    const { clientId } = await createTestClient({ budgetCzk: 0, postBudgetEnabled: false });
    currentClient = clientId;

    const result = await recordBillableUsage(adminCtx, event(clientId, { quantity: 100, unitPriceCzk: 50 }));
    expect(result.action).toBe("allowed");
    expect(result.budgetAmount).toBe(5000);
    expect(result.remainingCzk).toBe(0);
    const profile = await (await import("../server/db")).withTenant(adminCtx, (q) => budgetProfile(q, clientId));
    expect(profile?.unlimited).toBe(true);
    expect(profile?.percent).toBe(0);
  });

  test("neznámý klient se odmítne bez zápisu", async () => {
    const result = await recordBillableUsage(adminCtx, event(randomUUID()));
    expect(result.action).toBe("client_missing");
  });
});
