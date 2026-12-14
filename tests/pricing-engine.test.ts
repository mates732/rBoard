/**
 * Dynamický cenový engine (migrace 031) – kalkulačka, tarify, dohody,
 * ingest hovoru se snapshotem, finanční přehled a klientský portál.
 *
 * Scénáře:
 *   A  hlas: Vapi end-of-call → included allowance → overage → snapshot
 *   B/C/D kanály: SMS / WhatsApp / e-mail a hybridní asistent v kalkulačce
 *   E  historická integrita: editace tarifu/komponenty nepřepíše snapshot
 *   F  duplicita: stejná dodávka webhooku ani přímé účtování nezapíše dvakrát
 * + jednotkové testy přesné aritmetiky a bezpečnost portálu (žádné náklady).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient, withTenant } from "./helpers";
import { startTestServer, type TestServer } from "./server";
import { dec, decToString, mulDec, toCents } from "../server/pricing/decimal";
import {
  breakEvenUnits,
  calculateProfile,
  calculateTariffRevenue,
  costPlusPriceCents,
  fixedMonthlyCzk,
  marginPercentFromPrice,
  markupPercentFromPrice,
  targetMarginPriceCents,
  type CalcComponent,
} from "../server/pricing/calculate";
import { extractActualCost } from "../server/pricing/provider-cost";
import { recordBillableUsage } from "../server/budget";

const SECRET = "test-vapi-secret-pricing";
process.env.VAPI_WEBHOOK_SECRET = SECRET;
delete process.env.VAPI_WEBHOOK_TOKEN;

const PASSWORD = "PricingTest123!";
const FX_EFFECTIVE = "2020-01-01";

let app: TestServer;
const clients: string[] = [];
const componentIds: string[] = [];
const tariffIds: string[] = [];
const scenarioIds: string[] = [];
const providerProfileIds: string[] = [];

beforeAll(async () => {
  app = await startTestServer();
  await authPool.query(
    `INSERT INTO fx_rates (base_currency, quote_currency, rate, source, effective_from, note)
     VALUES ('USD','CZK',25,'test',$1,'pricing-engine test'), ('EUR','CZK',25,'test',$1,'pricing-engine test')
     ON CONFLICT (base_currency, quote_currency, effective_from) DO NOTHING`,
    [FX_EFFECTIVE],
  );
});

afterEach(async () => {
  while (clients.length) {
    const id = clients.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await authPool.query(`DELETE FROM webhook_deliveries WHERE call_external_id LIKE $1`, [`pe-${id.slice(0, 8)}%`]);
    await cleanupClient(id);
  }
  while (scenarioIds.length) {
    await authPool.query(`DELETE FROM pricing_scenarios WHERE id = $1`, [scenarioIds.pop()!]);
  }
  while (providerProfileIds.length) {
    await authPool.query(`DELETE FROM provider_profiles WHERE id = $1`, [providerProfileIds.pop()!]);
  }
  // Tarify až po klientech (dohody padají s klientem), komponenty nakonec.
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
  await authPool.query(
    `DELETE FROM fx_rates WHERE source = 'test' AND effective_from = $1 AND note = 'pricing-engine test'`,
    [FX_EFFECTIVE],
  );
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

async function makeClient(options: { budgetCzk?: number; postBudgetEnabled?: boolean; login?: boolean } = {}) {
  const client = await createTestClient({
    budgetCzk: options.budgetCzk ?? 0,
    postBudgetEnabled: options.postBudgetEnabled ?? false,
    password: PASSWORD,
  });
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

function uniq(prefix: string) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

async function createComponent(input: Record<string, unknown>) {
  const response = await adminFetch("/api/admin/pricing/components", {
    method: "POST",
    body: JSON.stringify({ name: "Test komponenta", provider: "vapi", currency: "USD", pricingUnit: "minute", unitCost: 0.08, ...input }),
  });
  expect(response.status).toBe(201);
  componentIds.push(response.body.component.id);
  return response.body.component as Record<string, any>;
}

async function createTariff(input: Record<string, unknown>) {
  const response = await adminFetch("/api/admin/pricing/tariffs", {
    method: "POST",
    body: JSON.stringify({
      code: uniq("tarif"),
      name: "Test tarif",
      commercialModel: "subscription",
      currency: "CZK",
      status: "active",
      monthlyFee: 990,
      lines: [{ dimension: "voice_minutes", unit: "minute", includedQuantity: 60, overageUnitPrice: 6, currency: "CZK" }],
      ...input,
    }),
  });
  expect(response.status).toBe(201);
  tariffIds.push(response.body.tariff.id);
  return response.body as Record<string, any>;
}

async function createAgreement(clientId: string, tariffId: string, extra: Record<string, unknown> = {}) {
  const response = await adminFetch("/api/admin/pricing/agreements", {
    method: "POST",
    body: JSON.stringify({ clientId, tariffId, effectiveFrom: FX_EFFECTIVE, ...extra }),
  });
  expect(response.status).toBe(201);
  return response.body.agreement as Record<string, any>;
}

async function saveAssistantProfile(assistantId: string, componentId: string, extra: Record<string, unknown> = {}) {
  const response = await adminFetch(`/api/admin/pricing/assistant-profiles/${assistantId}`, {
    method: "PUT",
    body: JSON.stringify({ status: "active", lines: [{ componentId, quantityAssumption: 60 }], ...extra }),
  });
  expect(response.status).toBe(200);
  return response.body;
}

function signed(body: string, timestamp = Date.now()) {
  return {
    "x-timestamp": String(timestamp),
    "x-signature": createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex"),
  };
}

async function postCall(options: {
  client: Awaited<ReturnType<typeof makeClient>>;
  minutes: number;
  costUsd?: number;
  endedAt?: Date;
  timestamp?: number;
}) {
  const tag = `pe-${options.client.clientId.slice(0, 8)}-${randomUUID()}`;
  const endedAt = options.endedAt ?? new Date();
  const startedAt = new Date(endedAt.getTime() - options.minutes * 60_000);
  const message: Record<string, unknown> = {
    type: "end-of-call-report",
    timestamp: options.timestamp ?? Date.now(),
    endedReason: "customer-ended-call",
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    artifact: { transcript: "AI: Dobrý den.\nUser: Dobrý den." },
    call: { id: tag, type: "inboundPhoneCall", status: "ended" },
    assistant: { id: options.client.externalId },
    customer: { number: "+420777111222" },
  };
  if (options.costUsd !== undefined) message.cost = options.costUsd;
  const event = { message };
  const body = JSON.stringify(event);
  const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...signed(body) },
    body,
  });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown>, tag, event, rawBody: body };
}

async function usageOf(clientId: string) {
  const { rows } = await authPool.query<Record<string, any>>(
    `SELECT id, quantity, amount_czk, provider_cost_czk, tariff_id, agreement_id, pricing_snapshot, external_id
       FROM usage_events WHERE client_id = $1 ORDER BY occurred_at, created_at`,
    [clientId],
  );
  return rows;
}

/* ------------------------------------------------------------------ */
/* Jednotková aritmetika (bez DB)                                     */
/* ------------------------------------------------------------------ */

describe("přesná aritmetika kalkulačky", () => {
  test("decimal: desetinná čárka, součin bez float chyby, half-up na haléře", () => {
    expect(decToString(mulDec(dec("0.1"), dec("0.2")))).toBe("0.02");
    expect(decToString(dec("1,5"))).toBe("1.5");
    expect(decToString(dec("2.5000"))).toBe("2.5");
    expect(toCents(dec("1.005"))).toBe(101);
    expect(toCents(dec("1.004"))).toBe(100);
  });

  const fx = [{ base: "USD", quote: "CZK", rate: "25" }];
  const comp = (patch: Partial<CalcComponent>): CalcComponent => ({
    id: "c1", code: "vapi-min", name: "Vapi minuta", currency: "USD", pricingUnit: "minute",
    unitCost: "0.08", fixedCost: "0", fixedInterval: "month", minCharge: "0", minMonthlyCommitment: "0",
    ...patch,
  });

  test("variabilní náklad s FX, chybějící kurz je chyba, ne odhad", () => {
    const ok = calculateProfile({ lines: [{ component: comp({}), quantity: 60 }], fx });
    expect(ok.variableCzkCents).toBe(12000);
    expect(ok.errors).toEqual([]);
    const missing = calculateProfile({ lines: [{ component: comp({}), quantity: 60 }], fx: [] });
    expect(missing.variableCzkCents).toBe(0);
    expect(missing.errors[0]).toContain("missing_fx:vapi-min:USD->CZK");
  });

  test("fixní intervaly: rok/12, den×30, one_time mimo měsíční total, minimální závazek dorovnává", () => {
    expect(decToString(fixedMonthlyCzk(dec("1200"), "year"))).toBe("100");
    expect(decToString(fixedMonthlyCzk(dec("10"), "day"))).toBe("300");
    const r = calculateProfile({
      lines: [
        { component: comp({ code: "setup", pricingUnit: "event", unitCost: "0", fixedCost: "5000", fixedInterval: "one_time", currency: "CZK" }), quantity: 1 },
        { component: comp({ code: "commit", unitCost: "0.01", minMonthlyCommitment: "25", currency: "USD" }), quantity: 10 },
      ],
      fx,
    });
    expect(r.oneTimeCzkCents).toBe(500000);
    // commit: 10 × 0,01 USD × 25 = 2,50 USD = 62,50 Kč; závazek 25 USD = 625 Kč → dorovnání 562,50 Kč
    expect(r.commitmentTopUpCzkCents).toBe(62250);
  });

  test("podmíněná komponenta bez podmínky a množství nic nepřidá", () => {
    const off = calculateProfile({
      lines: [{ component: comp({}), quantity: 0, conditionDimension: "sms" }],
      fx,
      conditions: { sms: false },
    });
    expect(off.variableCzkCents).toBe(0);
    const on = calculateProfile({
      lines: [{ component: comp({}), quantity: 5, conditionDimension: "sms" }],
      fx,
      conditions: { sms: false },
    });
    expect(on.variableCzkCents).toBe(1000);
  });

  test("tarif: included allowance před overage, extra asistenti, sleva", () => {
    const r = calculateTariffRevenue({
      monthlyFeeCzk: 1000,
      lines: [{ dimension: "voice_minutes", includedQuantity: 60, unitPriceCzk: 6, usedQuantity: 100 }],
      assistantsCount: 3,
      includedAssistants: 1,
      extraAssistantFeeCzk: 500,
      discountPercent: 10,
    });
    // 1000 + 40×6 + 2×500 = 2240; −10 % = 2016
    expect(r.overageCzkCents).toBe(24000);
    expect(r.extraAssistantsCzkCents).toBe(100000);
    expect(r.totalCzkCents).toBe(201600);
    expect(r.lines[0].billableQuantity).toBe((40n * 100000000n).toString());
  });

  test("markup ≠ marže a bod zvratu", () => {
    expect(costPlusPriceCents(10000, 50)).toBe(15000);
    expect(targetMarginPriceCents(10000, 50)).toBe(20000);
    expect(targetMarginPriceCents(10000, 100)).toBeNull();
    expect(marginPercentFromPrice(20000, 10000)).toBe(50);
    expect(markupPercentFromPrice(20000, 10000)).toBe(100);
    expect(breakEvenUnits({ fixedMonthlyCzkCents: 10000, unitPriceCzkCents: 1000, unitVariableCostCzkCents: 600 })).toBe(25);
    expect(breakEvenUnits({ fixedMonthlyCzkCents: 10000, unitPriceCzkCents: 1000, unitVariableCostCzkCents: 1000 })).toBeNull();
  });

  test("adaptér skutečných nákladů Vapi bere jen kladné ověřitelné tvary", () => {
    expect(extractActualCost("vapi", { cost: 0.12 })).toMatchObject({ amount: "0.12", currency: "USD" });
    expect(extractActualCost("vapi", { costBreakdown: { total: 0.2 } })?.amount).toBe("0.2");
    expect(extractActualCost("vapi", {})).toBeNull();
    expect(extractActualCost("vapi", { cost: -1 })).toBeNull();
    expect(extractActualCost("neexistujici", { cost: 1 })).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* API: komponenty, FX, profily, tarify, kalkulačka                   */
/* ------------------------------------------------------------------ */

describe("admin API cenového enginu", () => {
  test("komponenta CRUD + duplicita kódu 409 + kopie + archivace + verze", async () => {
    const comp = await createComponent({ code: uniq("vapi-min"), unitCost: 0.08 });
    const dup = await adminFetch("/api/admin/pricing/components", {
      method: "POST",
      body: JSON.stringify({ code: comp.code, name: "Duplicita", pricingUnit: "minute" }),
    });
    expect(dup.status).toBe(409);

    const patched = await adminFetch(`/api/admin/pricing/components/${comp.id}`, {
      method: "PATCH",
      body: JSON.stringify({ unitCost: 0.09 }),
    });
    expect(patched.status).toBe(200);
    expect(patched.body.component.version).toBe(2);
    // Verzní tabulka drží stav před úpravou: po vytvoření v1, po první úpravě
    // pořád jen v1 (identická), teprve druhá úprava uloží snapshot verze 2.
    const patched2 = await adminFetch(`/api/admin/pricing/components/${comp.id}`, {
      method: "PATCH",
      body: JSON.stringify({ unitCost: 0.1 }),
    });
    expect(patched2.body.component.version).toBe(3);
    const { rows: versions } = await authPool.query(`SELECT count(*)::int AS n FROM cost_component_versions WHERE component_id = $1`, [comp.id]);
    expect(versions[0].n).toBe(2);

    const copy = await adminFetch(`/api/admin/pricing/components/${comp.id}/duplicate`, { method: "POST", body: "{}" });
    expect(copy.status).toBe(201);
    componentIds.push(copy.body.component.id);
    expect(copy.body.component.code).toContain("-copy");
    expect(copy.body.component.status).toBe("inactive");

    const archived = await adminFetch(`/api/admin/pricing/components/${copy.body.component.id}/archive`, { method: "POST", body: "{}" });
    expect(archived.body.component.status).toBe("archived");

    const list = await adminFetch(`/api/admin/pricing/components?q=${encodeURIComponent(comp.code)}`);
    expect(list.body.components.length).toBeGreaterThanOrEqual(1);
  });

  test("FX: duplicitní kurz k datu je 409", async () => {
    const response = await adminFetch("/api/admin/pricing/fx-rates", {
      method: "POST",
      body: JSON.stringify({ baseCurrency: "USD", quoteCurrency: "CZK", rate: 25, effectiveFrom: FX_EFFECTIVE }),
    });
    expect(response.status).toBe(409);
  });

  test("provider profil + komponenty, tarif duplicita, kalkulačka a scénáře", async () => {
    const comp = await createComponent({ code: uniq("calc-min"), unitCost: 0.08 });
    const profile = await adminFetch("/api/admin/pricing/provider-profiles", {
      method: "POST",
      body: JSON.stringify({ provider: "vapi", name: uniq("profil"), currency: "USD", componentIds: [comp.id] }),
    });
    expect(profile.status).toBe(201);
    providerProfileIds.push(profile.body.profile.id);

    const tariff = await createTariff({});
    const tariffCopy = await adminFetch(`/api/admin/pricing/tariffs/${tariff.tariff.id}/duplicate`, { method: "POST", body: "{}" });
    expect(tariffCopy.status).toBe(201);
    tariffIds.push(tariffCopy.body.tariff.id);
    expect(tariffCopy.body.tariff.status).toBe("draft");
    expect(tariffCopy.body.tariff.code).toContain("-copy");

    const calc = await adminFetch("/api/admin/pricing/calculator", {
      method: "POST",
      body: JSON.stringify({
        lines: [{ componentId: comp.id, quantity: 100 }],
        tariff: {
          monthlyFeeCzk: 1000,
          lines: [{ dimension: "voice_minutes", includedQuantity: 60, unitPriceCzk: 6, usedQuantity: 100 }],
          assistantsCount: 1,
          includedAssistants: 1,
        },
        strategy: { markupPercent: 50, targetMarginPercent: 50 },
      }),
    });
    expect(calc.status).toBe(200);
    // 100 min × 0,08 USD × 25 = 200 Kč náklad
    expect(calc.body.result.profile.variableCzkCents).toBe(20000);
    expect(calc.body.result.strategy.costPlusPriceCents).toBe(30000);
    expect(calc.body.result.strategy.targetMarginPriceCents).toBe(40000);
    expect(calc.body.result.revenueCents).toBe(124000);

    const scenario = await adminFetch("/api/admin/pricing/scenarios", {
      method: "POST",
      body: JSON.stringify({ name: uniq("scenar"), inputs: { lines: [{ componentId: comp.id, quantity: 10 }] } }),
    });
    expect(scenario.status).toBe(201);
    scenarioIds.push(scenario.body.scenario.id);
    const patched = await adminFetch(`/api/admin/pricing/scenarios/${scenario.body.scenario.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Přejmenovaný scénář" }),
    });
    expect(patched.body.scenario.name).toBe("Přejmenovaný scénář");
  });

  test("B/C/D: hybridní asistent (hlas + SMS + WhatsApp + e-mail) v kalkulačce profilu", async () => {
    const client = await makeClient({});
    const voice = await createComponent({ code: uniq("hyb-min"), pricingUnit: "minute", unitCost: 0.08, currency: "USD" });
    const sms = await createComponent({ code: uniq("hyb-sms"), pricingUnit: "message", unitCost: 0.04, currency: "USD", provider: "sms" });
    const wa = await createComponent({ code: uniq("hyb-wa"), pricingUnit: "message", unitCost: 0.05, currency: "EUR", provider: "whatsapp" });
    const email = await createComponent({ code: uniq("hyb-email"), pricingUnit: "message", unitCost: 0.5, currency: "CZK", provider: "email" });

    const saved = await adminFetch(`/api/admin/pricing/assistant-profiles/${client.assistantId}`, {
      method: "PUT",
      body: JSON.stringify({
        status: "active",
        lines: [
          { componentId: voice.id, quantityAssumption: 60 },
          { componentId: sms.id, quantityAssumption: 10 },
          { componentId: wa.id, quantityAssumption: 5 },
          { componentId: email.id, quantityAssumption: 20 },
        ],
      }),
    });
    expect(saved.status).toBe(200);

    const calc = await adminFetch("/api/admin/pricing/calculator/profile", {
      method: "POST",
      body: JSON.stringify({ assistantId: client.assistantId }),
    });
    expect(calc.status).toBe(200);
    // 60×0,08×25 + 10×0,04×25 + 5×0,05×25 + 20×0,5 = 120 + 10 + 6,25 + 10 = 146,25 Kč
    expect(calc.body.result.profile.totalMonthlyCzkCents).toBe(14625);
    expect(calc.body.result.profile.variableCzkCents).toBe(14625);
  });
});

/* ------------------------------------------------------------------ */
/* A/E/F: ingest hovoru, historický snapshot, duplicita               */
/* ------------------------------------------------------------------ */

describe("ingest hovoru s cenovým enginem", () => {
  test("A: included allowance → overage, odhad i skutečný náklad, snapshot", async () => {
    const client = await makeClient({ login: true });
    const comp = await createComponent({ code: uniq("a-min"), unitCost: 0.08 });
    await saveAssistantProfile(client.assistantId!, comp.id);
    const tariff = await createTariff({});
    const agreement = await createAgreement(client.clientId, tariff.tariff.id);

    const first = await postCall({ client, minutes: 60, costUsd: 4.8 });
    expect(first.status).toBe(200);
    const second = await postCall({ client, minutes: 10 });
    expect(second.status).toBe(200);

    const rows = await usageOf(client.clientId);
    expect(rows).toHaveLength(2);
    // Prvních 60 minut je v paušálu: tržba 0, nákladový odhad 60×0,08×25 = 120 Kč.
    expect(Number(rows[0].amount_czk)).toBe(0);
    expect(Number(rows[0].provider_cost_czk)).toBe(120);
    expect(rows[0].tariff_id).toBe(tariff.tariff.id);
    expect(rows[0].agreement_id).toBe(agreement.id);
    expect(rows[0].pricing_snapshot.pricingModel).toBe("agreement");
    expect(rows[0].pricing_snapshot.billableQuantity).toBe(0);
    // Dalších 10 minut nad limit: 10 × 6 Kč.
    expect(Number(rows[1].amount_czk)).toBe(60);
    expect(rows[1].pricing_snapshot.billableQuantity).toBe(10);

    const { rows: records } = await authPool.query<Record<string, any>>(
      `SELECT estimated_czk, actual_amount, actual_czk, status FROM provider_cost_records
        WHERE usage_event_id = $1`,
      [rows[0].id],
    );
    expect(records).toHaveLength(1);
    expect(Number(records[0].estimated_czk)).toBe(120);
    expect(Number(records[0].actual_czk)).toBe(120);
    expect(records[0].status).toBe("actual");

    // Portál: klient vidí tarif, spotřebu a cenu nad limit – nikdy náklady.
    const portal = await fetch(`${app.baseUrl}/api/portal/commercial`, { headers: { Cookie: client.cookie } });
    expect(portal.status).toBe(200);
    const commercial = (await portal.json()) as Record<string, any>;
    expect(commercial.agreement.tariffName).toBe("Test tarif");
    const line = commercial.lines.find((l: any) => l.dimension === "voice_minutes");
    expect(line.includedQuantity).toBe(60);
    expect(line.usedQuantity).toBe(70);
    expect(line.remainingQuantity).toBe(0);
    expect(line.overageUnitPrice).toBe(6);
    const keys: string[] = [];
    const collect = (v: unknown) => {
      if (v && typeof v === "object") for (const [k, val] of Object.entries(v)) { keys.push(k); collect(val); }
    };
    collect(commercial);
    for (const forbidden of ["providerCostCzk", "estimatedCzk", "actualCzk", "costCzk", "marginPercent", "unitCost", "componentId", "externalId"]) {
      expect(keys).not.toContain(forbidden);
    }

    // Finanční přehled admina: tržba z usage, náklad s předností actual.
    const summary = await adminFetch(`/api/admin/pricing/financial-summary?client_id=${client.clientId}`);
    expect(summary.body.summary.revenueCzk).toBe(60);
    expect(summary.body.summary.actualCostCzk).toBe(120);

    // E: editace tarifu i komponenty nesmí přepsat historický snapshot.
    const patchTariff = await adminFetch(`/api/admin/pricing/tariffs/${tariff.tariff.id}`, {
      method: "PATCH",
      body: JSON.stringify({ lines: [{ dimension: "voice_minutes", unit: "minute", includedQuantity: 60, overageUnitPrice: 99, currency: "CZK" }] }),
    });
    expect(patchTariff.status).toBe(200);
    const patchComp = await adminFetch(`/api/admin/pricing/components/${comp.id}`, {
      method: "PATCH",
      body: JSON.stringify({ unitCost: 9.99 }),
    });
    expect(patchComp.status).toBe(200);

    const after = await usageOf(client.clientId);
    expect(Number(after[1].amount_czk)).toBe(60);
    expect(Number(after[1].pricing_snapshot.tariffLine.overage_unit_price)).toBe(6);
    expect(Number(after[0].provider_cost_czk)).toBe(120);

    // Portál dál ukazuje cenu z verze dohody (6), ne novou (99).
    const portal2 = await fetch(`${app.baseUrl}/api/portal/commercial`, { headers: { Cookie: client.cookie } });
    const commercial2 = (await portal2.json()) as Record<string, any>;
    expect(commercial2.lines.find((l: any) => l.dimension === "voice_minutes").overageUnitPrice).toBe(6);
    expect(commercial2.agreement.tariffVersion).toBe(agreement.tariff_version);

    // F: stejná dodávka znovu (stejné timestamp v hlavičce i těle) = ignored, bez nové usage.
    const replay = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signed(first.rawBody) },
      body: first.rawBody,
    });
    expect(replay.status).toBe(200);
    expect(await usageOf(client.clientId)).toHaveLength(2);
  });

  test("legacy fallback: bez dohody se účtuje rozpočtová sazba a tarif zůstává null", async () => {
    const client = await makeClient({});
    const result = await postCall({ client, minutes: 2 });
    expect(result.status).toBe(200);
    const rows = await usageOf(client.clientId);
    expect(rows).toHaveLength(1);
    expect(rows[0].tariff_id).toBeNull();
    expect(rows[0].pricing_snapshot.pricingModel).toBe("legacy");
    expect(Number(rows[0].quantity)).toBe(2);
  });

  test("sleva z dohody a override řádku tarifu", async () => {
    const client = await makeClient({});
    const tariff = await createTariff({
      lines: [{ dimension: "voice_minutes", unit: "minute", includedQuantity: 0, overageUnitPrice: 10, currency: "CZK" }],
    });
    await createAgreement(client.clientId, tariff.tariff.id, {
      discountPercent: 50,
      overrides: { voice_minutes: { included_quantity: 5, unit_price: 20 } },
    });
    const result = await postCall({ client, minutes: 10 });
    expect(result.status).toBe(200);
    const rows = await usageOf(client.clientId);
    // 5 nad limit × 20 Kč × (1 − 50 %) = 50 Kč
    expect(Number(rows[0].amount_czk)).toBe(50);
    expect(rows[0].pricing_snapshot.agreement.discountPercent).toBe(50);
  });

  test("chybějící FX kurz k datu události: odhad je označen chybou, ne vydáván za přesný", async () => {
    const client = await makeClient({});
    const comp = await createComponent({ code: uniq("fx-min"), unitCost: 0.08 });
    await saveAssistantProfile(client.assistantId!, comp.id);
    // Událost před účinností prvního kurzu (2020-01-01).
    const result = await postCall({ client, minutes: 10, endedAt: new Date("2019-12-15T10:00:00Z") });
    expect(result.status).toBe(200);
    const rows = await usageOf(client.clientId);
    expect(rows[0].pricing_snapshot.estimate.errors.join(" ")).toContain("missing_fx");
    expect(Number(rows[0].provider_cost_czk ?? 0)).toBe(0);
  });

  test("rozpočet: vyčerpání rozpočtu při OFF pozastaví asistenta i s cenovým enginem", async () => {
    const client = await makeClient({ budgetCzk: 30, postBudgetEnabled: false });
    const tariff = await createTariff({
      lines: [{ dimension: "voice_minutes", unit: "minute", includedQuantity: 0, overageUnitPrice: 6, currency: "CZK" }],
    });
    await createAgreement(client.clientId, tariff.tariff.id);
    const result = await postCall({ client, minutes: 10 });
    expect(result.status).toBe(200);
    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(30);
    const { rows: assistants } = await authPool.query<{ status: string; budget_paused: boolean }>(
      `SELECT status, budget_paused FROM assistants WHERE id = $1`,
      [client.assistantId],
    );
    expect(assistants[0].budget_paused).toBe(true);
  });

  test("F: přímé recordBillableUsage dvakrát se stejným external_id zapíše jednou", async () => {
    const client = await makeClient({ budgetCzk: 0 });
    const ctx = { userId: "00000000-0000-0000-0000-000000000000", role: "admin" as const, clientId: null };
    const input = {
      clientId: client.clientId,
      assistantId: client.assistantId,
      service: "sms" as const,
      eventType: "sms",
      quantity: 3,
      unit: "message",
      occurredAt: new Date().toISOString(),
      externalId: `test-dup-${randomUUID()}`,
      unitPriceCzk: 2,
      costCzk: 0,
      providerCostCzk: 1.5,
      pricingSnapshot: { source: "test", pricingModel: "legacy" },
    };
    const first = await recordBillableUsage(ctx, input);
    const second = await recordBillableUsage(ctx, input);
    expect(first.action).toBe("allowed");
    expect(second.action).toBe("duplicate");
    const rows = await usageOf(client.clientId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].provider_cost_czk)).toBe(1.5);
  });

  test("rekonsiliace: ruční skutečný náklad mění jen náklad, tržba zůstává", async () => {
    const client = await makeClient({});
    const comp = await createComponent({ code: uniq("rec-min"), unitCost: 0.08 });
    await saveAssistantProfile(client.assistantId!, comp.id);
    const tariff = await createTariff({
      lines: [{ dimension: "voice_minutes", unit: "minute", includedQuantity: 0, overageUnitPrice: 6, currency: "CZK" }],
    });
    await createAgreement(client.clientId, tariff.tariff.id);
    await postCall({ client, minutes: 10 });
    const rows = await usageOf(client.clientId);
    expect(Number(rows[0].amount_czk)).toBe(60);

    const reconciled = await adminFetch(`/api/admin/pricing/provider-costs/${rows[0].id}/reconcile`, {
      method: "POST",
      body: JSON.stringify({ actualAmount: 2, actualCurrency: "USD", fxRate: 25, reason: "test" }),
    });
    expect(reconciled.status).toBe(200);
    expect(Number(reconciled.body.record.actual_czk)).toBe(50);

    const after = await usageOf(client.clientId);
    expect(Number(after[0].amount_czk)).toBe(60);

    const adjustment = await adminFetch("/api/admin/pricing/adjustments", {
      method: "POST",
      body: JSON.stringify({ clientId: client.clientId, usageEventId: rows[0].id, kind: "credit", amountCzk: 10, reason: "test" }),
    });
    expect(adjustment.status).toBe(201);
    const adjustments = await adminFetch(`/api/admin/pricing/adjustments?client_id=${client.clientId}`);
    expect(adjustments.body.adjustments).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* Bezpečnost a izolace tenantů                                       */
/* ------------------------------------------------------------------ */

describe("bezpečnost cenového enginu", () => {
  test("klient se na admin pricing nedostane, admin ne na portálový komerční přehled", async () => {
    const client = await makeClient({ login: true });
    const asClient = await fetch(`${app.baseUrl}/api/admin/pricing/components`, { headers: { Cookie: client.cookie } });
    expect(asClient.status).toBe(403);
    const asAdmin = await adminFetch("/api/portal/commercial");
    expect(asAdmin.status).toBe(403);
    const anonymous = await fetch(`${app.baseUrl}/api/admin/pricing/components`);
    expect(anonymous.status).toBe(401);
  });

  test("portál bez dohody vrací agreement null a jen svůj rozpočet", async () => {
    const client = await makeClient({ login: true, budgetCzk: 500 });
    const other = await makeClient({ login: true });
    const tariff = await createTariff({});
    await createAgreement(other.clientId, tariff.tariff.id);

    const response = await fetch(`${app.baseUrl}/api/portal/commercial`, { headers: { Cookie: client.cookie } });
    const body = (await response.json()) as Record<string, any>;
    expect(body.agreement).toBeNull();
    expect(body.budget.budgetCzk).toBe(500);
  });

  test("RLS: klientská session nevidí interní nákladové komponenty", async () => {
    const client = await makeClient({});
    const rows = await withTenant(
      { userId: "00000000-0000-0000-0000-000000000000", role: "client", clientId: client.clientId },
      (q) => q(`SELECT id FROM cost_components LIMIT 5`),
    );
    expect(rows).toHaveLength(0);
  });

  test("neznámý asistent ve webhooku nezapíše žádnou usage ani při cenovém enginu", async () => {
    const client = await makeClient({});
    const tag = `pe-${client.clientId.slice(0, 8)}-${randomUUID()}`;
    const body = JSON.stringify({
      message: {
        type: "end-of-call-report",
        timestamp: Date.now(),
        startedAt: "2026-01-01T10:00:00.000Z",
        endedAt: "2026-01-01T10:02:00.000Z",
        artifact: { transcript: "x" },
        call: { id: tag, type: "inboundPhoneCall", status: "ended" },
        assistant: { id: "vapi-neexistujici-asistent" },
        customer: { number: "+420777111222" },
      },
    });
    const response = await fetch(`${app.baseUrl}/api/webhooks/vapi`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signed(body) },
      body,
    });
    expect(response.status).toBe(200);
    expect(await usageOf(client.clientId)).toHaveLength(0);
  });
});
