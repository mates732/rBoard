/**
 * Fáze 2 – produkční připravenost komerčního vynucování:
 *   opakované účtování předplatného (migrace 034), hybridní allowance,
 *   pre-call autorizace (assistant-request), ukončení běžícího hovoru
 *   (live call control), finanční rekonsiliace a bezpečnost.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient, withTenant } from "./helpers";
import { startTestServer, type TestServer } from "./server";
import {
  addBillingMonths,
  computeChargeCents,
  firstBillingDate,
  isoDateOnly,
  pragueToday,
  runDueSubscriptionBilling,
} from "../server/pricing/billing";
import { setVapiFetch, stopActiveCall } from "../server/vapi";

const SECRET = "test-vapi-secret-phase2";
process.env.VAPI_WEBHOOK_SECRET = SECRET;
delete process.env.VAPI_WEBHOOK_TOKEN;
delete process.env.VAPI_API_KEY;
delete process.env.VAPI_PUBLIC_API_KEY;

const PASSWORD = "Phase2Test123!";
const FX_EFFECTIVE = "2020-01-01";
const FX_NOTE = "production-readiness test";
const TODAY = pragueToday();
const TODAY_DAY = Number(TODAY.slice(8, 10));

let app: TestServer;
const clients: string[] = [];
const tariffIds: string[] = [];

beforeAll(async () => {
  app = await startTestServer();
  await authPool.query(
    `INSERT INTO fx_rates (base_currency, quote_currency, rate, source, effective_from, note)
     VALUES ('USD','CZK',25,'test',$1,$2), ('EUR','CZK',25,'test',$1,$2)
     ON CONFLICT (base_currency, quote_currency, effective_from) DO NOTHING`,
    [FX_EFFECTIVE, FX_NOTE],
  );
});

afterEach(async () => {
  setVapiFetch(null);
  delete process.env.VAPI_API_KEY;
  delete process.env.VAPI_PUBLIC_API_KEY;
  while (clients.length) {
    const id = clients.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await cleanupClient(id);
  }
  while (tariffIds.length) {
    const id = tariffIds.pop()!;
    await authPool.query(`DELETE FROM usage_events WHERE tariff_id = $1`, [id]).catch(() => {});
    await authPool.query(`DELETE FROM tariffs WHERE id = $1`, [id]).catch(() => {});
  }
});

afterAll(async () => {
  await authPool.query(`DELETE FROM fx_rates WHERE source = 'test' AND effective_from = $1 AND note = $2`, [
    FX_EFFECTIVE,
    FX_NOTE,
  ]);
  await app.close();
});

/* ------------------------------------------------------------------ */
/* Pomocné                                                             */
/* ------------------------------------------------------------------ */

async function adminFetch(path: string, init: RequestInit = {}) {
  const response = await fetch(`${app.baseUrl}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Cookie: app.cookie, ...(init.headers ?? {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

async function makeClient(options: { login?: boolean } = {}) {
  const client = await createTestClient({ budgetCzk: 0, postBudgetEnabled: false, password: PASSWORD });
  clients.push(client.clientId);
  const { rows } = await authPool.query<{ external_id: string | null; phone_number: string }>(
    `SELECT external_id, phone_number FROM assistants WHERE id = $1`,
    [client.assistantId],
  );
  let cookie = "";
  if (options.login) {
    const response = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: client.email, password: PASSWORD }),
    });
    cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  }
  return { ...client, externalId: rows[0].external_id ?? "", phoneNumber: rows[0].phone_number, cookie };
}

async function secondAssistant(clientId: string, phone?: string) {
  const suffix = randomUUID().slice(0, 8);
  const { rows } = await authPool.query<{ id: string; external_id: string }>(
    `INSERT INTO assistants (client_id, name, provider, external_id, phone_number, status, data_origin)
     VALUES ($1,$2,'vapi',$3,$4,'active','mock') RETURNING id, external_id`,
    [clientId, `Druhý asistent ${suffix}`, `vapi-test2-${suffix}`, phone ?? `+42011122${suffix.replace(/\D/g, "").padEnd(4, "7").slice(0, 4)}`],
  );
  return { id: rows[0].id, externalId: rows[0].external_id };
}

const uniq = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

const voiceLine = (patch: Record<string, unknown> = {}) => ({
  dimension: "voice_minutes",
  unit: "minute",
  includedQuantity: 60,
  overageUnitPrice: 6,
  currency: "CZK",
  ...patch,
});

async function createTariff(input: Record<string, unknown> = {}) {
  const response = await adminFetch("/api/admin/pricing/tariffs", {
    method: "POST",
    body: JSON.stringify({
      code: uniq("p2-tarif"),
      name: "P2 tarif",
      commercialModel: "subscription",
      currency: "CZK",
      status: "active",
      monthlyFee: 990,
      lines: [voiceLine()],
      ...input,
    }),
  });
  expect(response.status).toBe(201);
  tariffIds.push(response.body.tariff.id);
  return response.body.tariff as Record<string, any>;
}

async function createAgreement(clientId: string, tariffId: string, extra: Record<string, unknown> = {}) {
  const response = await adminFetch("/api/admin/pricing/agreements", {
    method: "POST",
    body: JSON.stringify({ clientId, tariffId, effectiveFrom: FX_EFFECTIVE, ...extra }),
  });
  expect(response.status).toBe(201);
  return response.body.agreement as Record<string, any>;
}

function signed(body: string, timestamp = Date.now()) {
  return {
    "x-timestamp": String(timestamp),
    "x-signature": createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex"),
  };
}

async function postCall(options: { clientId: string; externalId: string; minutes: number; costUsd?: number }) {
  const tag = `p2-${options.clientId.slice(0, 8)}-${randomUUID()}`;
  const endedAt = new Date();
  const message: Record<string, unknown> = {
    type: "end-of-call-report",
    timestamp: Date.now(),
    endedReason: "customer-ended-call",
    startedAt: new Date(endedAt.getTime() - options.minutes * 60_000).toISOString(),
    endedAt: endedAt.toISOString(),
    artifact: { transcript: "AI: Dobrý den." },
    call: { id: tag, type: "inboundPhoneCall", status: "ended" },
    assistant: { id: options.externalId },
    customer: { number: "+420777111222" },
  };
  if (options.costUsd !== undefined) message.cost = options.costUsd;
  const body = JSON.stringify({ message });
  const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...signed(body) },
    body,
  });
  return { status: response.status, tag, rawBody: body };
}

const callFor = (client: Awaited<ReturnType<typeof makeClient>>, minutes: number, extra: { costUsd?: number } = {}) =>
  postCall({ clientId: client.clientId, externalId: client.externalId, minutes, ...extra });

async function usageOf(clientId: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT id, quantity, amount_czk, provider_cost_czk, pricing_snapshot, external_id
       FROM usage_events WHERE client_id = $1 ORDER BY created_at, id`,
    [clientId],
  );
  return rows;
}

async function ledgerOf(clientId: string, type?: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT id, type, amount_czk, idempotency_key, metadata FROM financial_ledger
      WHERE client_id = $1 AND ($2::text IS NULL OR type = $2) ORDER BY created_at, id`,
    [clientId, type ?? null],
  );
  return rows;
}

async function balanceOf(clientId: string) {
  const { rows } = await authPool.query<{ credit_balance_czk: string }>(
    `SELECT credit_balance_czk FROM clients WHERE id = $1`,
    [clientId],
  );
  return Number(rows[0].credit_balance_czk);
}

async function assistantState(assistantId: string) {
  const { rows } = await authPool.query<{ status: string; budget_paused: boolean }>(
    `SELECT status, budget_paused FROM assistants WHERE id = $1`,
    [assistantId],
  );
  return rows[0];
}

async function addCredit(clientId: string, amountCzk: number) {
  const response = await adminFetch(`/api/admin/pricing/clients/${clientId}/credit`, {
    method: "POST",
    body: JSON.stringify({ amountCzk, idempotencyKey: `p2-credit-${randomUUID()}` }),
  });
  expect(response.status).toBe(201);
  return response;
}

async function createSubscription(clientId: string, agreementId: string, extra: Record<string, unknown> = {}) {
  const response = await adminFetch("/api/admin/pricing/subscriptions", {
    method: "POST",
    body: JSON.stringify({ clientId, agreementId, ...extra }),
  });
  expect(response.status).toBe(201);
  return response.body.subscription as Record<string, any>;
}

async function chargesOf(subscriptionId: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT * FROM subscription_charges WHERE subscription_id = $1 ORDER BY period_key`,
    [subscriptionId],
  );
  return rows;
}

async function subscriptionRow(id: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT * FROM billing_subscriptions WHERE id = $1`,
    [id],
  );
  return rows[0];
}

function minusDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - days * 86_400_000).toISOString().slice(0, 10);
}

function dayDiff(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

/* ------------------------------------------------------------------ */
/* Čisté kalkulace                                                     */
/* ------------------------------------------------------------------ */

describe("billing – čisté datumové a částkové výpočty", () => {
  test("firstBillingDate a addBillingMonths kotví den a ořezávají krátké měsíce", () => {
    expect(firstBillingDate("2026-01-15", 1, 20)).toBe("2026-01-20");
    expect(firstBillingDate("2026-01-25", 1, 20)).toBe("2026-02-20");
    expect(addBillingMonths("2026-01-31", 1, 31)).toBe("2026-02-28");
    expect(addBillingMonths("2026-02-28", 1, 31)).toBe("2026-03-31");
    expect(addBillingMonths("2026-12-14", 3, 14)).toBe("2027-03-14");
  });

  test("proration: poměrná částka prvního období a při expiraci dohody", () => {
    const first = computeChargeCents({
      feeCents: 31000, periodStart: "2026-01-01", periodEnd: "2026-02-01",
      prorationEnabled: true, actualStart: "2026-01-16",
    });
    expect(first.amountCents).toBe(16000); // 16/31 z 310
    expect(first.proration.applied).toBe(true);

    const expiry = computeChargeCents({
      feeCents: 31000, periodStart: "2026-01-01", periodEnd: "2026-02-01",
      prorationEnabled: true, actualEndInclusive: "2026-01-31",
    });
    expect(expiry.amountCents).toBe(31000); // 31/31 = celé období

    const off = computeChargeCents({
      feeCents: 31000, periodStart: "2026-01-01", periodEnd: "2026-02-01",
      prorationEnabled: false, actualStart: "2026-01-16",
    });
    expect(off.amountCents).toBe(31000);
    expect(off.proration.applied).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Scheduler                                                           */
/* ------------------------------------------------------------------ */

describe("recurring billing – scheduler, idempotence, selhání a retry", () => {
  async function prepaidSetup(fee: number, linePatch: Record<string, unknown> = {}) {
    const client = await makeClient({});
    const tariff = await createTariff({
      commercialModel: "prepaid",
      monthlyFee: fee,
      lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 10, ...linePatch })],
    });
    const agreement = await createAgreement(client.clientId, tariff.id);
    return { client, tariff, agreement };
  }

  test("měsíční splatnost: doúčtuje zmeškaná období, opakovaný běh nic nového (restart-safe)", async () => {
    const { client, agreement } = await prepaidSetup(200);
    await addCredit(client.clientId, 1000);
    const anchor = addBillingMonths(TODAY, -1, TODAY_DAY);
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: anchor });
    expect(String(sub.next_billing_date).slice(0, 10)).toBe(anchor);

    const run = await runDueSubscriptionBilling();
    expect(run.charged).toBe(2);

    const charges = await chargesOf(sub.id);
    expect(charges.map((c) => String(c.period_key).slice(0, 10))).toEqual([anchor, TODAY]);
    expect(charges.every((c) => c.status === "paid" && c.payment_method === "prepaid_credit")).toBe(true);
    expect(charges.every((c) => Number(c.amount_czk) === 200)).toBe(true);
    expect(await balanceOf(client.clientId)).toBe(600);
    expect((await ledgerOf(client.clientId, "subscription_charge"))).toHaveLength(2);
    expect((await ledgerOf(client.clientId, "credit_deduction"))).toHaveLength(2);
    const after = await subscriptionRow(sub.id);
    expect(isoDateOnly(after.next_billing_date)).toBe(addBillingMonths(TODAY, 1, TODAY_DAY));

    // Restart/duplicitní spuštění scheduleru: žádné další účty.
    const again = await runDueSubscriptionBilling();
    expect(again.charged).toBe(0);
    expect(await chargesOf(sub.id)).toHaveLength(2);
    expect(await balanceOf(client.clientId)).toBe(600);
  });

  test("není splatné: budoucí next_billing_date se neúčtuje", async () => {
    const { client, agreement } = await prepaidSetup(200);
    await addCredit(client.clientId, 1000);
    const future = addBillingMonths(TODAY, 1, TODAY_DAY);
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: future });

    await runDueSubscriptionBilling();
    expect(await chargesOf(sub.id)).toHaveLength(0);
    expect(await balanceOf(client.clientId)).toBe(1000);
  });

  test("selhané inkaso: failed bez ledgeru, brána retry, ruční retry po dobití inkasuje jednou", async () => {
    const { client, agreement } = await prepaidSetup(990);
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: TODAY });

    const run = await runDueSubscriptionBilling();
    expect(run.failed).toBe(1);
    let charges = await chargesOf(sub.id);
    expect(charges).toHaveLength(1);
    expect(charges[0].status).toBe("failed");
    expect(charges[0].failure_reason).toBe("insufficient_prepaid_credit");
    expect(charges[0].next_retry_at).not.toBeNull();
    expect(await ledgerOf(client.clientId, "subscription_charge")).toHaveLength(0);
    expect(await balanceOf(client.clientId)).toBe(0);

    // Okamžitý druhý běh nesmí retry urychlit ani zdvojit pokus.
    await runDueSubscriptionBilling();
    charges = await chargesOf(sub.id);
    expect(charges).toHaveLength(1);
    expect(Number(charges[0].attempts)).toBe(1);

    await addCredit(client.clientId, 1000);
    const retry = await adminFetch(`/api/admin/pricing/subscriptions/${sub.id}/retry`, { method: "POST", body: "{}" });
    expect(retry.status).toBe(200);
    charges = await chargesOf(sub.id);
    expect(charges).toHaveLength(1);
    expect(charges[0].status).toBe("paid");
    expect(await balanceOf(client.clientId)).toBe(10);
    expect(await ledgerOf(client.clientId, "subscription_charge")).toHaveLength(1);
    expect(await ledgerOf(client.clientId, "credit_deduction")).toHaveLength(1);
  });

  test("expirace dohody: subscription přejde do expired bez nového účtu", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ commercialModel: "prepaid", monthlyFee: 100 });
    const agreement = await createAgreement(client.clientId, tariff.id, { expiresAt: minusDays(TODAY, 1) });
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: TODAY });

    await runDueSubscriptionBilling();
    expect(String((await subscriptionRow(sub.id)).status)).toBe("expired");
    expect(await chargesOf(sub.id)).toHaveLength(0);
  });

  test("subscription model: předpis je due, nikdy paid – ledger bez stržení kreditu", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ commercialModel: "subscription", monthlyFee: 500 });
    const agreement = await createAgreement(client.clientId, tariff.id);
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: TODAY });
    expect(sub.payment_method).toBe("none");

    const run = await runDueSubscriptionBilling();
    expect(run.due).toBe(1);
    const charges = await chargesOf(sub.id);
    expect(charges[0].status).toBe("due");
    expect(charges[0].ledger_id).not.toBeNull();
    expect(await ledgerOf(client.clientId, "subscription_charge")).toHaveLength(1);
    expect(await ledgerOf(client.clientId, "credit_deduction")).toHaveLength(0);
    expect(await balanceOf(client.clientId)).toBe(0);
  });

  test("manuální run-now účtuje následující období okamžitě a posune plán", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ commercialModel: "subscription", monthlyFee: 300 });
    const agreement = await createAgreement(client.clientId, tariff.id);
    const future = addBillingMonths(TODAY, 1, TODAY_DAY);
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: future });

    const run = await adminFetch(`/api/admin/pricing/subscriptions/${sub.id}/run-now`, { method: "POST", body: "{}" });
    expect(run.status).toBe(200);
    const charges = await chargesOf(sub.id);
    expect(charges).toHaveLength(1);
    expect(String(charges[0].period_key).slice(0, 10)).toBe(future);
    expect(isoDateOnly((await subscriptionRow(sub.id)).next_billing_date)).toBe(addBillingMonths(future, 1, TODAY_DAY));

    const dup = await adminFetch(`/api/admin/pricing/subscriptions/${sub.id}/run-now`, { method: "POST", body: "{}" });
    expect(dup.status).toBe(200);
    expect(await chargesOf(sub.id)).toHaveLength(2); // další období, ne duplicitní téhož
    expect(new Set((await chargesOf(sub.id)).map((c) => c.period_key)).size).toBe(2);
  });

  test("pauza a obnovení: pozastavená období se neúčtují zpětně, plán se posune", async () => {
    const { client, agreement } = await prepaidSetup(100);
    await addCredit(client.clientId, 1000);
    const anchor = addBillingMonths(TODAY, -2, TODAY_DAY);
    const sub = await createSubscription(client.clientId, agreement.id, { startDate: anchor });

    const paused = await adminFetch(`/api/admin/pricing/subscriptions/${sub.id}/pause`, { method: "POST", body: "{}" });
    expect(paused.status).toBe(200);
    await runDueSubscriptionBilling();
    expect(await chargesOf(sub.id)).toHaveLength(0);

    const resumed = await adminFetch(`/api/admin/pricing/subscriptions/${sub.id}/resume`, { method: "POST", body: "{}" });
    expect(resumed.status).toBe(200);
    expect(String(resumed.body.subscription.next_billing_date).slice(0, 10)).toBe(addBillingMonths(TODAY, 1, TODAY_DAY));
    await runDueSubscriptionBilling();
    expect(await chargesOf(sub.id)).toHaveLength(0);
  });

  test("prorace prvního období v prepaidu: poměrná částka do konce cyklu", async () => {
    const { client, agreement } = await prepaidSetup(3000);
    await addCredit(client.clientId, 100000);
    const anchor = minusDays(TODAY, 10);
    const sub = await createSubscription(client.clientId, agreement.id, {
      startDate: anchor,
      billingDay: 1,
      prorationEnabled: true,
    });
    const cycleStart = `${anchor.slice(0, 8)}01`;
    expect(String(sub.next_billing_date).slice(0, 10)).toBe(cycleStart);

    await runDueSubscriptionBilling();
    const charges = await chargesOf(sub.id);
    expect(charges).toHaveLength(1);
    const periodEnd = addBillingMonths(cycleStart, 1, 1);
    const fullDays = dayDiff(cycleStart, periodEnd);
    const actualDays = dayDiff(anchor, periodEnd);
    const expectedCents = Math.floor((300000 * actualDays * 2 + fullDays) / (2 * fullDays));
    expect(Number(charges[0].amount_czk)).toBeCloseTo(expectedCents / 100, 2);
    expect(charges[0].calculation_snapshot.proration.applied).toBe(true);
    expect(charges[0].status).toBe("paid");
  });

  test("duplicitní plán pro dohodu vrací 409", async () => {
    const { client, agreement } = await prepaidSetup(100);
    await createSubscription(client.clientId, agreement.id, { startDate: TODAY });
    const again = await adminFetch("/api/admin/pricing/subscriptions", {
      method: "POST",
      body: JSON.stringify({ clientId: client.clientId, agreementId: agreement.id }),
    });
    expect(again.status).toBe(409);
  });
});

/* ------------------------------------------------------------------ */
/* Regrese fáze 4: komerční cena vs. legacy rozpočet                   */
/* ------------------------------------------------------------------ */

describe("klient s legacy rozpočtem – dohoda má přednost před legacy sazbou", () => {
  test("included hovor se neúčtuje legacy sazbou (původní produkční nález)", async () => {
    const created = await createTestClient({ budgetCzk: 1000, postBudgetEnabled: false, password: PASSWORD });
    clients.push(created.clientId);
    const { rows } = await authPool.query<{ external_id: string }>(
      `SELECT external_id FROM assistants WHERE id = $1`,
      [created.assistantId],
    );
    const client = { ...created, externalId: rows[0].external_id };
    const tariff = await createTariff({
      commercialModel: "prepaid",
      monthlyFee: 200,
      lines: [voiceLine({ includedQuantity: 10, overageUnitPrice: 6 })],
    });
    await createAgreement(created.clientId, tariff.id);
    await addCredit(created.clientId, 500);

    await callFor(client, 8);
    expect(await balanceOf(created.clientId)).toBe(500);
    const usage = await usageOf(created.clientId);
    expect(Number(usage[0].amount_czk)).toBe(0);
    expect(await ledgerOf(created.clientId, "included_usage")).toHaveLength(1);
    expect(await ledgerOf(created.clientId, "overage_charge")).toHaveLength(0);

    await callFor(client, 6);
    expect(await balanceOf(created.clientId)).toBe(476);
    expect(Number((await usageOf(created.clientId))[1].amount_czk)).toBe(24);
    expect(await ledgerOf(created.clientId, "overage_charge")).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* Hybridní allowance                                                  */
/* ------------------------------------------------------------------ */

describe("hybridní allowance – sdílený pool + strop asistenta", () => {
  test("strop asistenta blokuje přesah bez účtování a pozastaví jen tohoto asistenta", async () => {
    const client = await makeClient({});
    const other = await secondAssistant(client.clientId);
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 200 })] });
    const agreement = await createAgreement(client.clientId, tariff.id, {
      allowanceMode: "hybrid",
      hybridAssistantCaps: { voice_minutes: { [client.assistantId!]: 120 } },
    });
    expect(agreement.allowance_mode).toBe("hybrid");

    await callFor(client, 100);
    await callFor(client, 30);

    const rows = await usageOf(client.clientId);
    expect(Number(rows[1].amount_czk)).toBe(0);
    expect(rows[1].pricing_snapshot.hybridAssistantCap).toBe(120);
    expect(rows[1].pricing_snapshot.excessBlockedQuantity).toBe(10);
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(true);
    expect((await assistantState(other.id)).budget_paused).toBe(false);

    // Druhý asistent sdílený pool dál čerpá (měl strop jen první).
    await postCall({ clientId: client.clientId, externalId: other.externalId, minutes: 10 });
    const rows2 = await usageOf(client.clientId);
    expect(Number(rows2[2].amount_czk)).toBe(0);
  });

  test("vyčerpání sdíleného poolu účtuje overage (hybrid chrání jen stropem asistenta)", async () => {
    const client = await makeClient({});
    const other = await secondAssistant(client.clientId);
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 50 })] });
    await createAgreement(client.clientId, tariff.id, {
      allowanceMode: "hybrid",
      hybridAssistantCaps: {
        voice_minutes: { [client.assistantId!]: 120, [other.id]: 120 },
      },
    });

    await callFor(client, 40);
    await postCall({ clientId: client.clientId, externalId: other.externalId, minutes: 30 });

    const rows = await usageOf(client.clientId);
    expect(rows.map((r) => Number(r.amount_czk))).toEqual([0, 120]);
  });

  test("PATCH hybrid stropu nemění historický snapshot události", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 200 })] });
    const agreement = await createAgreement(client.clientId, tariff.id, {
      allowanceMode: "hybrid",
      hybridAssistantCaps: { voice_minutes: { [client.assistantId!]: 120 } },
    });
    await callFor(client, 10);

    const patch = await adminFetch(`/api/admin/pricing/agreements/${agreement.id}/hybrid-caps`, {
      method: "PATCH",
      body: JSON.stringify({ dimension: "voice_minutes", assistantId: client.assistantId, quantity: 10 }),
    });
    expect(patch.status).toBe(200);

    const rows = await usageOf(client.clientId);
    expect(rows[0].pricing_snapshot.hybridAssistantCap).toBe(120);
  });

  test("stropy u dohody shared se ignorují (žádná tichá změna modelu)", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 500 })] });
    await createAgreement(client.clientId, tariff.id, {
      allowanceMode: "shared",
      hybridAssistantCaps: { voice_minutes: { [client.assistantId!]: 5 } },
    });

    await callFor(client, 30);
    const rows = await usageOf(client.clientId);
    expect(rows[0].pricing_snapshot.hybridAssistantCap).toBeNull();
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(false);
  });

  test("reset období: spotřeba z minulého období se do aktuálního nepočítá", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 60 })] });
    await createAgreement(client.clientId, tariff.id);

    await authPool.query(
      `INSERT INTO usage_events (client_id, assistant_id, service, event_type, quantity, unit, occurred_at, external_id, budget_period)
       VALUES ($1,$2,'vapi','call',500,'minute','2020-01-15T10:00:00Z',$3,'2020-01')`,
      [client.clientId, client.assistantId, `old-${randomUUID()}`],
    );

    await callFor(client, 30);
    const rows = await usageOf(client.clientId);
    const current = rows.filter((r: any) => String(r.external_id).includes("p2-"));
    expect(Number(current[0].amount_czk)).toBe(0);
    expect(current[0].pricing_snapshot.commercial.usedSharedBefore).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Pre-call autorizace                                                 */
/* ------------------------------------------------------------------ */

describe("pre-call autorizace (assistant-request)", () => {
  async function assistantRequest(payload: Record<string, unknown>, sign = true) {
    const body = JSON.stringify({ message: { type: "assistant-request", timestamp: Date.now(), ...payload } });
    const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(sign ? signed(body) : { "x-timestamp": String(Date.now()), "x-signature": "bad" }) },
      body,
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, any> };
  }

  test("povolený hovor vrátí assistantId; rozhodnutí je v auditu", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);

    const res = await assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: client.externalId } });
    expect(res.status).toBe(200);
    expect(res.body.assistantId).toBe(client.externalId);

    const { rows } = await authPool.query(
      `SELECT action FROM audit_log WHERE client_id = $1 AND action = 'commercial.call_authorized'`,
      [client.clientId],
    );
    expect(rows).toHaveLength(1);
  });

  test("asistenta lze identifikovat i podle volaného čísla", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);

    await authPool.query(`UPDATE assistants SET phone_number = '+420605000111' WHERE id = $1`, [client.assistantId]);
    const res = await assistantRequest({
      call: { id: `ar-${randomUUID()}` },
      phoneNumber: { number: "+420605000111" },
    });
    expect(res.body.assistantId).toBe(client.externalId);
  });

  test("prepaid bez kreditu: zamítnuto spoken errorem, důvod jen v auditu", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      commercialModel: "prepaid",
      lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 10 })],
    });
    await createAgreement(client.clientId, tariff.id);

    const res = await assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: client.externalId } });
    expect(res.status).toBe(200);
    expect(res.body.error).toBeTruthy();
    expect(res.body.assistantId).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain("0");
    const { rows } = await authPool.query<{ changes: Record<string, any> }>(
      `SELECT changes FROM audit_log WHERE client_id = $1 AND action = 'commercial.call_rejected' ORDER BY created_at DESC LIMIT 1`,
      [client.clientId],
    );
    expect(rows[0].changes.reason).toContain("prepaid");
  });

  test("tvrdý limit dosažen post-call vynucením blokuje i další hovor předem", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ hardLimitEnabled: true, lines: [voiceLine({ hardLimitQuantity: 70 })] });
    await createAgreement(client.clientId, tariff.id);
    await callFor(client, 80);

    const res = await assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: client.externalId } });
    expect(res.body.error).toBeTruthy();
    expect(res.body.assistantId).toBeUndefined();
  });

  test("ručně pozastavený asistent a neznámý asistent se zamítnou", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);
    const suspend = await adminFetch(`/api/admin/pricing/assistants/${client.assistantId}/suspend`, {
      method: "POST",
      body: JSON.stringify({ reason: "test" }),
    });
    expect(suspend.status).toBe(200);

    const suspended = await assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: client.externalId } });
    expect(suspended.body.error).toBeTruthy();
    const unknown = await assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: "vapi-unknown-xyz" } });
    expect(unknown.body.error).toBeTruthy();
  });

  test("nesoulad asistenta a volaného čísla (jiný zákazník) se zamítne", async () => {
    const clientA = await makeClient({});
    const clientB = await makeClient({});
    await authPool.query(`UPDATE assistants SET phone_number = '+420601111111' WHERE id = $1`, [clientA.assistantId]);
    await authPool.query(`UPDATE assistants SET phone_number = '+420602222222' WHERE id = $1`, [clientB.assistantId]);
    const tariff = await createTariff({});
    await createAgreement(clientA.clientId, tariff.id);

    const res = await assistantRequest({
      call: { id: `ar-${randomUUID()}`, assistantId: clientA.externalId },
      phoneNumber: { number: "+420602222222" },
    });
    expect(res.body.error).toBeTruthy();
    const { rows } = await authPool.query<{ changes: Record<string, any> }>(
      `SELECT changes FROM audit_log WHERE client_id = $1 AND action = 'commercial.call_rejected' ORDER BY created_at DESC LIMIT 1`,
      [clientA.clientId],
    );
    expect(rows[0].changes.reason).toBe("assistant_mismatch");
  });

  test("souběžné autorizace jsou všechny povolené a každá auditovaná", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map(() =>
        assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: client.externalId } }),
      ),
    );
    expect(results.every((r) => r.body.assistantId === client.externalId)).toBe(true);
    const { rows } = await authPool.query(
      `SELECT count(*)::int AS count FROM audit_log WHERE client_id = $1 AND action = 'commercial.call_authorized'`,
      [client.clientId],
    );
    expect(rows[0].count).toBe(5);
  });

  test("nepodepsaná assistant-request zpráva projde ověřením podpisu (401)", async () => {
    const res = await assistantRequest({ call: { id: `ar-${randomUUID()}`, assistantId: "x" } }, false);
    expect(res.status).toBe(401);
  });
});

/* ------------------------------------------------------------------ */
/* Ukončení běžícího hovoru                                            */
/* ------------------------------------------------------------------ */

describe("live call control – ukončení běžícího hovoru", () => {
  test("end-call se pošle jen pro in-progress hovor správného asistenta", async () => {
    process.env.VAPI_API_KEY = "test-private-key";
    const seen: Array<{ url: string; method: string; body?: any; auth?: string | null }> = [];
    setVapiFetch((async (input: any, init?: any) => {
      const url = String(input);
      seen.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined, auth: init?.headers?.Authorization ?? null });
      if (url.includes("/call/call-123")) {
        return new Response(
          JSON.stringify({ id: "call-123", status: "in-progress", assistantId: "asst-1", monitor: { controlUrl: "https://control.example/c/1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch);

    const outcome = await stopActiveCall({ callExternalId: "call-123", expectedAssistantExternalId: "asst-1" });
    expect(outcome.ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1].url).toBe("https://control.example/c/1");
    expect(seen[1].body).toEqual({ type: "end-call" });
    // Privátní klíč na control URL nikdy nepatří (bez public klíče bez auth).
    expect(seen[1].auth).toBeNull();
  });

  test("cizí asistent a ukončený hovor se odmítnou bez příkazu", async () => {
    process.env.VAPI_API_KEY = "test-private-key";
    let posts = 0;
    setVapiFetch((async (input: any) => {
      const url = String(input);
      if (url.includes("control.example")) posts += 1;
      const payload = url.includes("call-other")
        ? { id: "call-other", status: "in-progress", assistantId: "asst-other", monitor: { controlUrl: "https://control.example/c" } }
        : { id: "call-ended", status: "ended", assistantId: "asst-1", monitor: { controlUrl: "https://control.example/c" } };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch);

    const mismatch = await stopActiveCall({ callExternalId: "call-other", expectedAssistantExternalId: "asst-1" });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.kind).toBe("assistant_mismatch");
    const ended = await stopActiveCall({ callExternalId: "call-ended", expectedAssistantExternalId: "asst-1" });
    expect(ended.ok).toBe(false);
    if (!ended.ok) expect(ended.kind).toBe("not_active");
    expect(posts).toBe(0);
  });

  test("bez VAPI_API_KEY se nic neprovede; endpoint vrací 503 a audit", async () => {
    const client = await makeClient({});
    const call = await callFor(client, 5);
    const unauthorized = await stopActiveCall({ callExternalId: "call-x" });
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) expect(unauthorized.kind).toBe("not_configured");

    const res = await adminFetch(`/api/admin/pricing/calls/${call.tag}/stop`, {
      method: "POST",
      body: JSON.stringify({ reason: "test stop" }),
    });
    expect(res.status).toBe(503);
    const { rows } = await authPool.query(
      `SELECT count(*)::int AS count FROM audit_log WHERE client_id = $1 AND action = 'pricing.call_stop_requested'`,
      [client.clientId],
    );
    expect(rows[0].count).toBe(1);

    const unknown = await adminFetch(`/api/admin/pricing/calls/does-not-exist/stop`, { method: "POST", body: "{}" });
    expect(unknown.status).toBe(404);
  });
});

/* ------------------------------------------------------------------ */
/* Rekonsiliace                                                        */
/* ------------------------------------------------------------------ */

describe("finanční rekonsiliace nákladů", () => {
  test("odhad vs. skutečnost: variance, počty a řádek s referencí", async () => {
    const client = await makeClient({});
    await callFor(client, 10, { costUsd: 2 }); // odhad 25 Kč, skutečnost 50 Kč

    const res = await adminFetch(`/api/admin/pricing/reconciliation?client_id=${client.clientId}`);
    expect(res.status).toBe(200);
    const totals = res.body.totals as Record<string, any>;
    expect(Number(totals.events)).toBe(1);
    expect(Number(totals.estimated_czk)).toBe(25);
    expect(Number(totals.actual_czk)).toBe(50);
    expect(Number(totals.variance_czk)).toBe(25);
    expect(Number(totals.actual_events)).toBe(1);
    expect(Number(totals.unreconciled)).toBe(0);
    const rows = res.body.records as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("actual");
    expect(Number(rows[0].variance_czk)).toBe(25);
    expect(rows[0].provider).toBe("vapi");
    expect(rows[0].company_name).toBeTruthy();
  });

  test("chybějící skutečnost zůstává odhad a počítá se jako nesrovnaná", async () => {
    const client = await makeClient({});
    await callFor(client, 10);

    const res = await adminFetch(`/api/admin/pricing/reconciliation?client_id=${client.clientId}&status=estimated`);
    const totals = res.body.totals as Record<string, any>;
    expect(Number(totals.unreconciled)).toBe(1);
    expect(Number(totals.actual_czk)).toBe(0);
    expect((res.body.records as any[])[0].actual_czk).toBeNull();
  });

  test("zpožděná skutečnost přes reconcile: tržba se nepřepíše, duplicitní report nevytvoří druhý záznam", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 10 })] });
    await createAgreement(client.clientId, tariff.id);
    await callFor(client, 10); // tržba 100 Kč, odhad 25 Kč, skutečnost zatím chybí

    const { rows: recs } = await authPool.query<{ id: string; usage_event_id: string }>(
      `SELECT pcr.id, pcr.usage_event_id FROM provider_cost_records pcr
         JOIN usage_events u ON u.id = pcr.usage_event_id WHERE u.client_id = $1`,
      [client.clientId],
    );
    expect(recs).toHaveLength(1);

    const first = await adminFetch(`/api/admin/pricing/provider-costs/${recs[0].usage_event_id}/reconcile`, {
      method: "POST",
      body: JSON.stringify({ actualAmount: 2, actualCurrency: "USD", fxRate: 25, reason: "pozdní report" }),
    });
    expect(first.status).toBe(200);
    const second = await adminFetch(`/api/admin/pricing/provider-costs/${recs[0].usage_event_id}/reconcile`, {
      method: "POST",
      body: JSON.stringify({ actualAmount: 2, actualCurrency: "USD", fxRate: 25, reason: "duplicitní report" }),
    });
    expect(second.status).toBe(200);

    const { rows: after } = await authPool.query<Record<string, any>>(
      `SELECT count(*)::int AS count FROM provider_cost_records WHERE usage_event_id = $1`,
      [recs[0].usage_event_id],
    );
    expect(after[0].count).toBe(1);
    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(100); // tržba z rekonsiliace se nemění

    const view = await adminFetch(`/api/admin/pricing/reconciliation?client_id=${client.clientId}`);
    expect(Number((view.body.totals as any).actual_czk)).toBe(50);
  });

  test("filtr provider jiného než vapi vrací prázdné souhrny", async () => {
    const client = await makeClient({});
    await callFor(client, 5, { costUsd: 1 });
    const res = await adminFetch(`/api/admin/pricing/reconciliation?client_id=${client.clientId}&provider=other`);
    expect(Number((res.body.totals as any).events)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Bezpečnost a readiness                                              */
/* ------------------------------------------------------------------ */

describe("bezpečnost fáze 2 a readiness endpoint", () => {
  test("klient se na billing/reconciliation/readiness/stop nedostane (403)", async () => {
    const client = await makeClient({ login: true });
    const headers = { Cookie: client.cookie, "Content-Type": "application/json" };
    for (const [method, path] of [
      ["POST", `/api/admin/pricing/subscriptions`],
      ["GET", `/api/admin/pricing/subscriptions`],
      ["GET", `/api/admin/pricing/reconciliation`],
      ["GET", `/api/admin/pricing/readiness`],
      ["POST", `/api/admin/pricing/calls/x/stop`],
      ["POST", `/api/admin/pricing/subscriptions/x/run-now`],
    ] as const) {
      const res = await fetch(`${app.baseUrl}${path}`, { method, headers, body: method === "POST" ? "{}" : undefined });
      expect(res.status).toBe(403);
    }
  });

  test("RLS: klientská session billing tabulky vůbec nevidí", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    const agreement = await createAgreement(client.clientId, tariff.id);
    await createSubscription(client.clientId, agreement.id, { startDate: TODAY });

    const rows = await withTenant(
      { userId: "00000000-0000-0000-0000-000000000000", role: "client", clientId: client.clientId },
      (q) => q(`SELECT id FROM billing_subscriptions WHERE client_id = $1`, [client.clientId]),
    );
    expect(rows).toHaveLength(0);
  });

  test("readiness hlásí migrace 031–034, billing a rekonsiliaci bez tajných hodnot", async () => {
    const res = await adminFetch("/api/admin/pricing/readiness");
    expect(res.status).toBe(200);
    expect(res.body.migrations.pricingReady).toBe(true);
    expect(res.body.migrations.commercialReady).toBe(true);
    expect(res.body.migrations.billingReady).toBe(true);
    expect(res.body.migrations.tablesPresent).toContain("financial_ledger");
    expect(res.body.migrations.tablesPresent).toContain("billing_subscriptions");
    expect(res.body.paymentGateway.kind).toBe("none");
    expect(res.body.reconciliation.voiceDefaultComponent).toBe(true);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("Bearer");
  });
});
