/**
 * Komerční vynucování (migrace 032) – limity, prepaid kredit, ledger,
 * pozastavení/reativace, sdílené a per-asistent allowance.
 *
 * Scénáře:
 *   subscription pod/nad limitem, overage vypnuté, chybějící cena,
 *   tvrdý limit, výdajový strop, FX overage;
 *   prepaid životní cyklus, idempotence kreditů, práh pozastavení,
 *   auto-recharge, subscription-charge;
 *   shared / per_assistant / hybrid allowance, limity asistentů,
 *   souběžné hovory, duplicitní webhook;
 *   refund/debit úpravy, legacy credit endpoint, výchozí odhad 0,10 USD/min;
 *   bezpečnost portálu, RLS ledgeru, prahy varování.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient, withTenant } from "./helpers";
import { startTestServer, type TestServer } from "./server";

const SECRET = "test-vapi-secret-commercial";
process.env.VAPI_WEBHOOK_SECRET = SECRET;
delete process.env.VAPI_WEBHOOK_TOKEN;

const PASSWORD = "CommercialTest123!";
const FX_EFFECTIVE = "2020-01-01";
const FX_NOTE = "commercial-enforcement test";

let app: TestServer;
const clients: string[] = [];
const tariffIds: string[] = [];
const componentIds: string[] = [];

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
  while (clients.length) {
    const id = clients.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await authPool.query(`DELETE FROM webhook_deliveries WHERE call_external_id LIKE $1`, [`ce-${id.slice(0, 8)}%`]);
    await cleanupClient(id);
  }
  while (tariffIds.length) {
    const id = tariffIds.pop()!;
    await authPool.query(`DELETE FROM usage_events WHERE tariff_id = $1`, [id]).catch(() => {});
    await authPool.query(`DELETE FROM tariffs WHERE id = $1`, [id]).catch(() => {});
  }
  while (componentIds.length) {
    await authPool.query(`DELETE FROM cost_components WHERE id = $1`, [componentIds.pop()!]).catch(() => {});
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
  const { rows } = await authPool.query<{ external_id: string | null }>(
    `SELECT external_id FROM assistants WHERE id = $1`,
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
  return { ...client, externalId: rows[0].external_id ?? "", cookie };
}

async function secondAssistant(clientId: string) {
  const suffix = randomUUID().slice(0, 8);
  const { rows } = await authPool.query<{ id: string; external_id: string }>(
    `INSERT INTO assistants (client_id, name, provider, external_id, phone_number, status, data_origin)
     VALUES ($1,$2,'vapi',$3,'+420111222444','active','mock') RETURNING id, external_id`,
    [clientId, `Druhý asistent ${suffix}`, `vapi-test2-${suffix}`],
  );
  return { id: rows[0].id, externalId: rows[0].external_id };
}

function uniq(prefix: string) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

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
      code: uniq("ce-tarif"),
      name: "CE tarif",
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

async function postCall(options: {
  clientId: string;
  externalId: string;
  minutes: number;
  costUsd?: number;
  endedAt?: Date;
}) {
  const tag = `ce-${options.clientId.slice(0, 8)}-${randomUUID()}`;
  const endedAt = options.endedAt ?? new Date();
  const startedAt = new Date(endedAt.getTime() - options.minutes * 60_000);
  const message: Record<string, unknown> = {
    type: "end-of-call-report",
    timestamp: Date.now(),
    endedReason: "customer-ended-call",
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    artifact: { transcript: "AI: Dobrý den.\nUser: Dobrý den." },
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
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown>, tag, rawBody: body };
}

const callFor = (client: Awaited<ReturnType<typeof makeClient>>, minutes: number, extra: Partial<Parameters<typeof postCall>[0]> = {}) =>
  postCall({ clientId: client.clientId, externalId: client.externalId, minutes, ...extra });

async function usageOf(clientId: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT id, quantity, amount_czk, provider_cost_czk, tariff_id, agreement_id, pricing_snapshot, external_id
       FROM usage_events WHERE client_id = $1 ORDER BY created_at, id`,
    [clientId],
  );
  return rows;
}

async function ledgerOf(clientId: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT id, type, amount_czk, usage_event_id, idempotency_key, metadata
       FROM financial_ledger WHERE client_id = $1 ORDER BY created_at, id`,
    [clientId],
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

async function limitState(clientId: string, assistantId = "00000000-0000-0000-0000-000000000000") {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT state, percent, reason FROM usage_limit_states
      WHERE client_id = $1 AND assistant_id = $2 AND dimension = 'voice_minutes'
      ORDER BY updated_at DESC LIMIT 1`,
    [clientId, assistantId],
  );
  return rows[0] ?? null;
}

async function addCredit(clientId: string, amountCzk: number, idempotencyKey?: string) {
  return adminFetch(`/api/admin/pricing/clients/${clientId}/credit`, {
    method: "POST",
    body: JSON.stringify({ amountCzk, idempotencyKey: idempotencyKey ?? `ce-credit-${randomUUID()}` }),
  });
}

/* ------------------------------------------------------------------ */
/* Subscription: limity a blokování                                   */
/* ------------------------------------------------------------------ */

describe("subscription – limity, overage a tvrdé stropy", () => {
  test("pod limitem: included_usage v ledgeru, stav ACTIVE, bez pauzy", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);

    expect((await callFor(client, 30)).status).toBe(200);

    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(0);
    const ledger = await ledgerOf(client.clientId);
    expect(ledger.map((l) => l.type)).toContain("included_usage");
    expect((await limitState(client.clientId))?.state).toBe("ACTIVE");
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(false);
  });

  test("přechod included → overage; ledger součtu odpovídá usage", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);

    await callFor(client, 60);
    await callFor(client, 10);

    const rows = await usageOf(client.clientId);
    expect(rows.map((r) => Number(r.amount_czk))).toEqual([0, 60]);
    const ledger = await ledgerOf(client.clientId);
    const overage = ledger.filter((l) => l.type === "overage_charge");
    expect(overage).toHaveLength(1);
    expect(Number(overage[0].amount_czk)).toBe(60);
    const usageSum = rows.reduce((s, r) => s + Number(r.amount_czk), 0);
    const ledgerSum = ledger.filter((l) => l.type === "overage_charge").reduce((s, l) => s + Number(l.amount_czk), 0);
    expect(ledgerSum).toBe(usageSum);
  });

  test("overage vypnuté: nad included se neúčtuje, asistent se pozastaví", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      overageEnabled: false,
      lines: [voiceLine({ includedQuantity: 10 })],
    });
    await createAgreement(client.clientId, tariff.id);

    await callFor(client, 10);
    await callFor(client, 5);

    const rows = await usageOf(client.clientId);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => Number(r.amount_czk))).toEqual([0, 0]);
    expect(rows[1].pricing_snapshot.blockReason).toBe("overage_disabled");
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(true);
    const state = await limitState(client.clientId);
    expect(state.state).toBe("SUSPENDED");
    expect(String(state.reason)).toContain("included_allowance_exhausted_overage_disabled");
  });

  test("chybějící cena overage: blokováno jako chybějící cena, nikdy legacy sazba", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 0 })],
    });
    await createAgreement(client.clientId, tariff.id);

    await callFor(client, 10);

    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(0);
    expect(rows[0].pricing_snapshot.missingPrice).toBe(true);
    expect(rows[0].pricing_snapshot.blockReason).toBe("missing_overage_price");
    const state = await limitState(client.clientId);
    expect(state.state).toBe("SUSPENDED");
    expect(String(state.reason)).toContain("missing_overage_price");
  });

  test("tvrdý limit: přesah nad hard limit se neúčtuje ani jako overage", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      hardLimitEnabled: true,
      lines: [voiceLine({ hardLimitQuantity: 70 })],
    });
    await createAgreement(client.clientId, tariff.id);

    await callFor(client, 80);
    await callFor(client, 10);

    const rows = await usageOf(client.clientId);
    // 80 min: účtováno jen 70 (60 included + 10 overage), 10 zablokováno.
    expect(Number(rows[0].amount_czk)).toBe(60);
    expect(rows[0].pricing_snapshot.billableQuantity).toBe(10);
    expect(rows[0].pricing_snapshot.excessBlockedQuantity).toBe(10);
    // Další hovor je celý nad tvrdým limitem: 0 Kč, nic nepřeúčtováno.
    expect(Number(rows[1].amount_czk)).toBe(0);
    expect(rows[1].pricing_snapshot.billableQuantity).toBe(0);
    expect(rows[1].pricing_snapshot.excessBlockedQuantity).toBe(10);
  });

  test("výdajový strop dohody ořízne částku a pozastaví klienta", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 0 })] });
    await createAgreement(client.clientId, tariff.id, { spendingLimitCzk: 100 });

    await callFor(client, 30);

    const rows = await usageOf(client.clientId);
    // 30 × 6 = 180 Kč → strop 100 Kč.
    expect(Number(rows[0].amount_czk)).toBe(100);
    expect(rows[0].pricing_snapshot.cappedBySpending).toBe(true);
    const state = await limitState(client.clientId);
    expect(state.state).toBe("SUSPENDED");
    expect(String(state.reason)).toContain("spending_limit_reached");
  });

  test("overage v USD se přepočte kurzem k datu události", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 1, currency: "USD" })],
    });
    await createAgreement(client.clientId, tariff.id);

    await callFor(client, 10);

    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(250);
    expect(rows[0].pricing_snapshot.overageCurrency).toBe("USD");
    expect(rows[0].pricing_snapshot.unitPriceCzkCents).toBe(2500);
  });

  test("chybějící FX kurz pro overage: missingPrice místo tichého odhadu", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 1, currency: "USD" })],
    });
    await createAgreement(client.clientId, tariff.id, { effectiveFrom: "2019-01-01" });

    await callFor(client, 10, { endedAt: new Date("2019-12-15T10:00:00Z") });

    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(0);
    expect(rows[0].pricing_snapshot.missingPrice).toBe(true);
    expect(rows[0].pricing_snapshot.blockReason).toBe("missing_fx");
  });
});

/* ------------------------------------------------------------------ */
/* Prepaid                                                            */
/* ------------------------------------------------------------------ */

describe("prepaid – kredit, prahy, auto-recharge, subscription-charge", () => {
  async function prepaidClient(agreementExtra: Record<string, unknown> = {}, linePatch: Record<string, unknown> = {}) {
    const client = await makeClient({});
    const tariff = await createTariff({
      commercialModel: "prepaid",
      lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 10, ...linePatch })],
    });
    await createAgreement(client.clientId, tariff.id, agreementExtra);
    return { client, tariff };
  }

  test("životní cyklus: dobití, duplicitní klíč bez dvojitého připsání, stržení za hovor", async () => {
    const { client } = await prepaidClient();
    const key = `ce-key-${randomUUID()}`;
    const first = await addCredit(client.clientId, 1000, key);
    expect(first.status).toBe(201);
    expect(first.body.balanceCzk).toBe(1000);
    const dup = await addCredit(client.clientId, 1000, key);
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
    expect(await balanceOf(client.clientId)).toBe(1000);
    expect((await ledgerOf(client.clientId)).filter((l) => l.type === "credit_addition")).toHaveLength(1);

    await callFor(client, 10);

    expect(await balanceOf(client.clientId)).toBe(900);
    const ledger = await ledgerOf(client.clientId);
    expect(Number(ledger.find((l) => l.type === "overage_charge")?.amount_czk)).toBe(100);
    expect(Number(ledger.find((l) => l.type === "credit_deduction")?.amount_czk)).toBe(-100);
  });

  test("prepaid strop: účtuje se jen nad práh pozastavení; reaktivace až po dobití", async () => {
    const { client } = await prepaidClient({ suspensionThresholdCzk: 50 });
    await addCredit(client.clientId, 60);
    await callFor(client, 10);

    const rows = await usageOf(client.clientId);
    // Nekrytých 100 Kč, ale spendable = 60 − 50 = 10 Kč.
    expect(Number(rows[0].amount_czk)).toBe(10);
    expect(rows[0].pricing_snapshot.cappedByBalance).toBe(true);
    expect(await balanceOf(client.clientId)).toBe(50);
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(true);

    const blocked = await adminFetch(`/api/admin/pricing/assistants/${client.assistantId}/reactivate`, {
      method: "POST",
      body: "{}",
    });
    expect(blocked.status).toBe(409);

    await addCredit(client.clientId, 500);
    const resumed = await adminFetch(`/api/admin/pricing/assistants/${client.assistantId}/reactivate`, {
      method: "POST",
      body: "{}",
    });
    expect(resumed.status).toBe(200);
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(false);
  });

  test("auto-recharge: po stržení pod prahem se kredit doplní právě jednou", async () => {
    const { client } = await prepaidClient({
      suspensionThresholdCzk: 0,
      autoRechargeAmountCzk: 500,
      autoRechargeThresholdCzk: 100,
    });
    await addCredit(client.clientId, 120);
    await callFor(client, 3);

    // 120 − 30 = 90 ≤ 100 → +500 = 590.
    expect(await balanceOf(client.clientId)).toBe(590);
    const ledger = await ledgerOf(client.clientId);
    const recharge = ledger.filter((l) => l.type === "prepaid_recharge_auto");
    expect(recharge).toHaveLength(1);
    expect(Number(recharge[0].amount_czk)).toBe(500);
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(false);
  });

  test("subscription-charge u prepaidu strhne kredit; duplicitní klíč je no-op", async () => {
    const { client } = await prepaidClient();
    await addCredit(client.clientId, 1000);
    const key = `ce-sub-${randomUUID()}`;

    const first = await adminFetch(`/api/admin/pricing/clients/${client.clientId}/subscription-charge`, {
      method: "POST",
      body: JSON.stringify({ amountCzk: 200, idempotencyKey: key }),
    });
    expect(first.status).toBe(201);
    expect(await balanceOf(client.clientId)).toBe(800);

    const dup = await adminFetch(`/api/admin/pricing/clients/${client.clientId}/subscription-charge`, {
      method: "POST",
      body: JSON.stringify({ amountCzk: 200, idempotencyKey: key }),
    });
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
    expect(await balanceOf(client.clientId)).toBe(800);

    const ledger = await ledgerOf(client.clientId);
    expect(ledger.filter((l) => l.type === "subscription_charge")).toHaveLength(1);
    expect(Number(ledger.find((l) => l.type === "subscription_charge")?.amount_czk)).toBe(200);
  });

  test("subscription-charge u subscription modelu kredit nesahá, jen zapíše ledger", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ monthlyFee: 500 });
    await createAgreement(client.clientId, tariff.id);

    const charged = await adminFetch(`/api/admin/pricing/clients/${client.clientId}/subscription-charge`, {
      method: "POST",
      body: JSON.stringify({ idempotencyKey: `ce-sub2-${randomUUID()}` }),
    });
    expect(charged.status).toBe(201);
    expect(charged.body.amountCzk).toBe(500);
    expect(await balanceOf(client.clientId)).toBe(0);
    const ledger = await ledgerOf(client.clientId);
    expect(ledger.filter((l) => l.type === "subscription_charge")).toHaveLength(1);
    expect(ledger.filter((l) => l.type === "credit_deduction")).toHaveLength(0);
  });

  test("duplicitní webhook u prepaidu nezapíše usage, ledger ani stržení podruhé", async () => {
    const { client } = await prepaidClient();
    await addCredit(client.clientId, 1000);
    const first = await callFor(client, 10);
    const ledgerBefore = await ledgerOf(client.clientId);

    const replay = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signed(first.rawBody) },
      body: first.rawBody,
    });
    expect(replay.status).toBe(200);
    expect(await usageOf(client.clientId)).toHaveLength(1);
    expect(await ledgerOf(client.clientId)).toHaveLength(ledgerBefore.length);
    expect(await balanceOf(client.clientId)).toBe(900);
  });
});

/* ------------------------------------------------------------------ */
/* Allowance režimy, limity asistentů, souběh                         */
/* ------------------------------------------------------------------ */

describe("allowance režimy a limity asistentů", () => {
  test("shared allowance: asistenti sdílejí included množství klienta", async () => {
    const client = await makeClient({});
    const other = await secondAssistant(client.clientId);
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id, { allowanceMode: "shared" });

    await callFor(client, 60);
    await postCall({ clientId: client.clientId, externalId: other.externalId, minutes: 10 });

    const rows = await usageOf(client.clientId);
    expect(rows.map((r) => Number(r.amount_czk))).toEqual([0, 60]);
  });

  test("per_assistant allowance: každý asistent má vlastní included množství", async () => {
    const client = await makeClient({});
    const other = await secondAssistant(client.clientId);
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id, { allowanceMode: "per_assistant" });

    await callFor(client, 60);
    await postCall({ clientId: client.clientId, externalId: other.externalId, minutes: 10 });

    const rows = await usageOf(client.clientId);
    expect(rows.map((r) => Number(r.amount_czk))).toEqual([0, 0]);
    expect(rows[1].pricing_snapshot.billableQuantity).toBe(0);
  });

  test("hybrid allowance: přechod included → overage u jednoho asistenta", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id, { allowanceMode: "hybrid" });

    await callFor(client, 70);

    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(60);
    expect(rows[0].pricing_snapshot.commercial.allowanceMode).toBe("hybrid");
  });

  test("limit asistenta: pauza jen tohoto asistenta, přesah se neúčtuje", async () => {
    const client = await makeClient({});
    const other = await secondAssistant(client.clientId);
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 1000 })] });
    await createAgreement(client.clientId, tariff.id);

    const limit = await adminFetch(`/api/admin/pricing/assistant-limits/${client.assistantId}`, {
      method: "PUT",
      body: JSON.stringify({ dimension: "voice_minutes", monthlyLimit: 20 }),
    });
    expect(limit.status).toBe(200);

    await callFor(client, 30);

    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(0);
    expect(rows[0].pricing_snapshot.excessBlockedQuantity).toBe(10);
    expect((await assistantState(client.assistantId!)).budget_paused).toBe(true);
    expect((await assistantState(other.id)).budget_paused).toBe(false);
    const state = await limitState(client.clientId, client.assistantId!);
    expect(String(state?.reason)).toContain("assistant_limit_reached");
  });

  test("souběžné hovory: advisory zámek serializuje allowance, celkem 240 Kč overage", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({});
    await createAgreement(client.clientId, tariff.id);

    const results = await Promise.all([0, 1, 2, 3, 4].map(() => callFor(client, 20)));
    expect(results.every((r) => r.status === 200)).toBe(true);

    const rows = await usageOf(client.clientId);
    expect(rows).toHaveLength(5);
    // 5 × 20 min, included 60 → overage 40 min × 6 Kč = 240 Kč bez ohledu na pořadí.
    expect(rows.reduce((s, r) => s + Number(r.amount_czk), 0)).toBe(240);
    const ledgerSum = (await ledgerOf(client.clientId))
      .filter((l) => l.type === "overage_charge")
      .reduce((s, l) => s + Number(l.amount_czk), 0);
    expect(ledgerSum).toBe(240);
  });
});

/* ------------------------------------------------------------------ */
/* Úpravy, legacy credit, výchozí odhad                               */
/* ------------------------------------------------------------------ */

describe("úpravy a výchozí odhad nákladů", () => {
  test("adjustmenty: refund připíše kredit, debit strhne, waiver je jen záznam", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ commercialModel: "prepaid", lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 10 })] });
    await createAgreement(client.clientId, tariff.id);
    await addCredit(client.clientId, 100);

    const refund = await adminFetch("/api/admin/pricing/adjustments", {
      method: "POST",
      body: JSON.stringify({ clientId: client.clientId, kind: "refund", amountCzk: 50, reason: "test refund" }),
    });
    expect(refund.status).toBe(201);
    expect(await balanceOf(client.clientId)).toBe(150);

    const debit = await adminFetch("/api/admin/pricing/adjustments", {
      method: "POST",
      body: JSON.stringify({ clientId: client.clientId, kind: "debit", amountCzk: 30, reason: "test debit" }),
    });
    expect(debit.status).toBe(201);
    expect(await balanceOf(client.clientId)).toBe(120);

    const waiver = await adminFetch("/api/admin/pricing/adjustments", {
      method: "POST",
      body: JSON.stringify({ clientId: client.clientId, kind: "waiver", amountCzk: 10, reason: "test waiver" }),
    });
    expect(waiver.status).toBe(201);
    expect(await balanceOf(client.clientId)).toBe(120);

    const ledger = await ledgerOf(client.clientId);
    expect(Number(ledger.find((l) => l.type === "refund")?.amount_czk)).toBe(50);
    expect(ledger.some((l) => l.type === "credit_deduction" && Number(l.amount_czk) === -30)).toBe(true);
    expect(ledger.some((l) => l.type === "waiver")).toBe(true);
  });

  test("legacy credit endpoint zapisuje do ledgeru vedle payments", async () => {
    const client = await makeClient({});
    await authPool.query(`UPDATE clients SET billing_model = 'prepaid' WHERE id = $1`, [client.clientId]);

    const response = await adminFetch(`/api/admin/clients/${client.clientId}/credit`, {
      method: "POST",
      body: JSON.stringify({ amount_czk: 250, note: "test dobití" }),
    });
    expect(response.status).toBe(200);
    expect(response.body.balance).toBe(250);

    const ledger = await ledgerOf(client.clientId);
    const entry = ledger.find((l) => l.type === "credit_addition");
    expect(Number(entry?.amount_czk)).toBe(250);
    expect(entry?.metadata?.via).toBe("admin.clients.credit");
  });

  test("bez profilu asistenta se odhad používá výchozí komponenta 0,10 USD/min", async () => {
    const client = await makeClient({});

    await callFor(client, 10, { costUsd: 1 });

    const rows = await usageOf(client.clientId);
    // Odhad: 10 × 0,10 USD × 25 = 25 Kč (interní, ne prodejní cena).
    expect(Number(rows[0].provider_cost_czk)).toBe(25);
    expect(rows[0].pricing_snapshot.estimate.assumption).toBe("component:vapi-voice-default");
    expect(rows[0].pricing_snapshot.estimate.lines[0].code).toBe("vapi-voice-default");
    const { rows: records } = await authPool.query<Record<string, any>>(
      `SELECT estimated_czk, actual_czk, status FROM provider_cost_records WHERE usage_event_id = $1`,
      [rows[0].id],
    );
    expect(Number(records[0].estimated_czk)).toBe(25);
    expect(Number(records[0].actual_czk)).toBe(25);
    expect(records[0].status).toBe("actual");
  });
});

/* ------------------------------------------------------------------ */
/* Varování, bezpečnost, RLS                                          */
/* ------------------------------------------------------------------ */

describe("varování a bezpečnost komerčního vynucování", () => {
  test("80% included: stav WARNING a notifikace pro admina i klienta", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({ lines: [voiceLine({ includedQuantity: 100 })] });
    await createAgreement(client.clientId, tariff.id);

    await callFor(client, 80);

    const state = await limitState(client.clientId);
    expect(state.state).toBe("WARNING");
    expect(Number(state.percent)).toBe(80);
    const { rows } = await authPool.query<{ audience: string }>(
      `SELECT audience FROM notifications
        WHERE client_id = $1 AND type = 'usage_limit_threshold'`,
      [client.clientId],
    );
    expect(rows.map((r) => r.audience).sort()).toEqual(["admin", "client"]);
  });

  test("klient se na admin komerční endpointy nedostane (403)", async () => {
    const client = await makeClient({ login: true });
    const headers = { Cookie: client.cookie, "Content-Type": "application/json" };

    const credit = await fetch(`${app.baseUrl}/api/admin/pricing/clients/${client.clientId}/credit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amountCzk: 100 }),
    });
    expect(credit.status).toBe(403);

    const tariffs = await fetch(`${app.baseUrl}/api/admin/pricing/tariffs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ code: uniq("ce-x"), name: "X", lines: [voiceLine()] }),
    });
    expect(tariffs.status).toBe(403);

    const limit = await fetch(`${app.baseUrl}/api/admin/pricing/assistant-limits/${client.assistantId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ dimension: "voice_minutes", monthlyLimit: 10 }),
    });
    expect(limit.status).toBe(403);

    const adjustment = await fetch(`${app.baseUrl}/api/admin/pricing/adjustments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: client.clientId, kind: "refund", amountCzk: 10, reason: "x" }),
    });
    expect(adjustment.status).toBe(403);
  });

  test("portálový ledger skrývá interní náklady a cizí tenant nevidí nic", async () => {
    const client = await makeClient({ login: true });
    const other = await makeClient({ login: true });
    const tariff = await createTariff({ commercialModel: "prepaid", lines: [voiceLine({ includedQuantity: 0, overageUnitPrice: 10 })] });
    await createAgreement(client.clientId, tariff.id);
    await addCredit(client.clientId, 1000);
    await callFor(client, 10);

    // Interní odhad v ledgeru existuje (admin ho vidí)…
    const internal = await ledgerOf(client.clientId);
    expect(internal.some((l) => l.type === "provider_cost_estimated")).toBe(true);

    // …ale portál ho nikdy nevrátí.
    const portalLedger = await fetch(`${app.baseUrl}/api/portal/commercial/ledger`, {
      headers: { Cookie: client.cookie },
    });
    expect(portalLedger.status).toBe(200);
    const { entries } = (await portalLedger.json()) as Record<string, any>;
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some((e: any) => e.type === "provider_cost_estimated" || e.type === "provider_cost_actual")).toBe(false);

    const otherLedger = await fetch(`${app.baseUrl}/api/portal/commercial/ledger`, {
      headers: { Cookie: other.cookie },
    });
    const otherBody = (await otherLedger.json()) as Record<string, any>;
    expect(otherBody.entries).toHaveLength(0);

    // Portálový přehled nese kredit a prahy, ale žádné náklady/marže.
    const overview = await fetch(`${app.baseUrl}/api/portal/commercial`, { headers: { Cookie: client.cookie } });
    const body = (await overview.json()) as Record<string, any>;
    expect(body.creditBalanceCzk).toBe(900);
    expect(body.thresholds).not.toBeNull();
    const keys: string[] = [];
    const collect = (v: unknown) => {
      if (v && typeof v === "object") for (const [k, val] of Object.entries(v)) { keys.push(k); collect(val); }
    };
    collect(body);
    for (const forbidden of ["providerCostCzk", "estimatedCzk", "actualCzk", "costCzk", "marginPercent", "unitCost", "componentId"]) {
      expect(keys).not.toContain(forbidden);
    }
  });

  test("RLS: klientská session vidí v ledgeru jen vlastní řádky a nesmí ho měnit", async () => {
    const client = await makeClient({});
    const other = await makeClient({});
    await addCredit(client.clientId, 100);
    await addCredit(other.clientId, 200);

    const ownRows = await withTenant(
      { userId: "00000000-0000-0000-0000-000000000000", role: "client", clientId: client.clientId },
      (q) => q(`SELECT id, client_id FROM financial_ledger WHERE client_id = $1`, [client.clientId]),
    );
    expect(ownRows).toHaveLength(1);

    const foreignRows = await withTenant(
      { userId: "00000000-0000-0000-0000-000000000000", role: "client", clientId: client.clientId },
      (q) => q(`SELECT id FROM financial_ledger WHERE client_id = $1`, [other.clientId]),
    );
    expect(foreignRows).toHaveLength(0);

    // Ledger je pro aplikační roli append-only: UPDATE musí selhat na právech.
    let updateError: unknown = null;
    try {
      await withTenant(
        { userId: "00000000-0000-0000-0000-000000000000", role: "client", clientId: client.clientId },
        (q) => q(`UPDATE financial_ledger SET amount_czk = 0 WHERE client_id = $1`, [client.clientId]),
      );
    } catch (error) {
      updateError = error;
    }
    expect(updateError).not.toBeNull();
  });
});
