import { lockPool, one, type QueryFn } from "../db";
import { fromCents, toCents } from "../money";
import { num } from "../metrics";
import { hybridCapFor, resolveActiveAgreement, tariffLinesForAgreement } from "./service";

export const CUSTOMER_SCOPE_ASSISTANT = "00000000-0000-0000-0000-000000000000";

export type LimitState =
  | "ACTIVE"
  | "WARNING"
  | "LIMIT_REACHED"
  | "SUSPENSION_PENDING"
  | "SUSPENDED"
  | "MANUAL_OVERRIDE";

export type LedgerType =
  | "payment"
  | "credit_addition"
  | "credit_deduction"
  | "included_usage"
  | "overage_charge"
  | "subscription_charge"
  | "refund"
  | "adjustment_credit"
  | "adjustment_debit"
  | "waiver"
  | "correction"
  | "prepaid_recharge_auto"
  | "provider_cost_estimated"
  | "provider_cost_actual";

const DIMENSION_USAGE: Record<string, { service: string; unit: string; label: string }> = {
  voice_minutes: { service: "vapi", unit: "minute", label: "Hovory" },
  sms: { service: "sms", unit: "message", label: "SMS" },
  whatsapp_messages: { service: "whatsapp", unit: "message", label: "WhatsApp zprávy" },
  email: { service: "email", unit: "message", label: "E-maily" },
};

export function dimensionUsage(dimension: string) {
  return DIMENSION_USAGE[dimension] ?? { service: dimension, unit: "unit", label: dimension };
}

export type CommercialAssessment = {
  agreement: Awaited<ReturnType<typeof resolveActiveAgreement>>;
  tariff: Record<string, unknown> | null;
  line: Record<string, unknown> | null;
  fromTariffSnapshot: boolean;
  commercialModel: string;
  isPrepaid: boolean;
  allowanceMode: string;
  includedQuantity: number;
  usedShared: number;
  usedAssistant: number;
  hardLimitQuantity: number | null;
  hybridAssistantCap: number | null;
  assistantLimit: number | null;
  assistantSpendingLimitCents: number | null;
  spendingLimitCents: number | null;
  spentBeforeCents: number;
  balanceCents: number;
  overageEnabled: boolean;
  overageUnitPriceNative: number;
  unitCurrency: string;
  discountPercent: number;
  minBalanceCents: number;
  suspensionThresholdCents: number;
  lowBalanceThresholdCents: number | null;
  autoRechargeAmountCents: number | null;
  autoRechargeThresholdCents: number | null;
  notifyCustomer: boolean;
  warningThresholds: number[];
};

function praguePeriod(onDate: string): string {
  return onDate.slice(0, 7);
}

export async function assessCommercial(
  q: QueryFn,
  input: { clientId: string; assistantId: string; dimension?: string; onDate: string },
): Promise<CommercialAssessment> {
  const dimension = input.dimension ?? "voice_minutes";
  const period = praguePeriod(input.onDate);
  const usage = dimensionUsage(dimension);

  const agreement = await resolveActiveAgreement(q, input.clientId, input.onDate);
  const client = await one<{ credit_balance_czk: string; billing_model: string }>(
    q,
    `SELECT credit_balance_czk, billing_model FROM clients WHERE id = $1`,
    [input.clientId],
  );
  const balanceCents = client ? toCents(client.credit_balance_czk) : 0;

  const usedSharedRow = await one<{ quantity: string }>(
    q,
    `SELECT coalesce(sum(quantity),0)::text AS quantity FROM usage_events
      WHERE client_id = $1 AND budget_period = $2 AND service = $3 AND unit = $4`,
    [input.clientId, period, usage.service, usage.unit],
  );
  const usedAssistantRow = await one<{ quantity: string }>(
    q,
    `SELECT coalesce(sum(quantity),0)::text AS quantity FROM usage_events
      WHERE client_id = $1 AND assistant_id = $2 AND budget_period = $3 AND service = $4 AND unit = $5`,
    [input.clientId, input.assistantId, period, usage.service, usage.unit],
  );
  const spentRow = await one<{ total: string }>(
    q,
    `SELECT coalesce(sum(amount_czk),0)::text AS total FROM usage_events
      WHERE client_id = $1 AND budget_period = $2`,
    [input.clientId, period],
  );

  const assistantLimitRow = await one<{ monthly_limit: string; spending_limit_czk: string | null }>(
    q,
    `SELECT monthly_limit, spending_limit_czk FROM assistant_usage_limits
      WHERE assistant_id = $1 AND dimension = $2`,
    [input.assistantId, dimension],
  ).catch(() => null);

  let tariff: Record<string, unknown> | null = null;
  let line: Record<string, unknown> | null = null;
  let fromTariffSnapshot = false;
  if (agreement) {
    const resolved = await tariffLinesForAgreement(q, agreement);
    tariff = resolved.tariff;
    fromTariffSnapshot = resolved.fromSnapshot;
    line =
      resolved.lines.find((l) => String(l.dimension) === dimension) ??
      (dimension === "voice_minutes"
        ? (resolved.lines.find((l) => ["vapi", "voice"].includes(String(l.dimension))) ?? null)
        : null);
  }

  const overrides = (agreement?.overrides ?? {}) as Record<string, Record<string, unknown>>;
  const override = line
    ? (overrides[String(line.dimension)] ?? overrides[dimension] ?? {})
    : (overrides[dimension] ?? {});
  const numOr = (v: unknown, fallback: number) => (v === null || v === undefined ? fallback : Number(v));

  const tariffOverageEnabled =
    override.overage_enabled !== undefined
      ? Boolean(override.overage_enabled)
      : line?.overage_enabled !== null && line?.overage_enabled !== undefined
        ? Boolean(line.overage_enabled)
        : tariff?.overage_enabled !== null && tariff?.overage_enabled !== undefined
          ? Boolean(tariff.overage_enabled)
          : true;
  const hardLimitRaw =
    override.hard_limit_quantity ?? line?.hard_limit_quantity ?? null;
  const commercialModel = String(tariff?.commercial_model ?? "");
  const spendingLimitRaw =
    agreement?.spending_limit_czk ?? tariff?.spending_limit_czk ?? null;

  return {
    agreement,
    tariff,
    line,
    fromTariffSnapshot,
    commercialModel,
    isPrepaid: commercialModel === "prepaid" || (!agreement && client?.billing_model === "prepaid"),
    allowanceMode: String(agreement?.allowance_mode ?? "shared"),
    includedQuantity: numOr(override.included_quantity ?? line?.included_quantity, 0),
    usedShared: Number(usedSharedRow?.quantity ?? 0),
    usedAssistant: Number(usedAssistantRow?.quantity ?? 0),
    hardLimitQuantity: hardLimitRaw === null || hardLimitRaw === undefined ? null : Number(hardLimitRaw),
    hybridAssistantCap: hybridCapFor(agreement, dimension, input.assistantId),
    assistantLimit: assistantLimitRow ? Number(assistantLimitRow.monthly_limit) : null,
    assistantSpendingLimitCents: assistantLimitRow?.spending_limit_czk
      ? toCents(assistantLimitRow.spending_limit_czk)
      : null,
    spendingLimitCents: spendingLimitRaw === null || spendingLimitRaw === undefined ? null : toCents(String(spendingLimitRaw)),
    spentBeforeCents: toCents(spentRow?.total),
    balanceCents,
    overageEnabled: tariffOverageEnabled,
    overageUnitPriceNative: numOr(override.unit_price ?? line?.overage_unit_price, 0),
    unitCurrency: String(override.currency ?? line?.currency ?? tariff?.currency ?? "CZK"),
    discountPercent: num(agreement?.discount_percent),
    minBalanceCents: toCents(agreement?.min_balance_czk ?? 0),
    suspensionThresholdCents: toCents(agreement?.suspension_threshold_czk ?? 0),
    lowBalanceThresholdCents: agreement?.low_balance_threshold_czk
      ? toCents(agreement.low_balance_threshold_czk)
      : null,
    autoRechargeAmountCents: agreement?.auto_recharge_amount_czk
      ? toCents(agreement.auto_recharge_amount_czk)
      : null,
    autoRechargeThresholdCents: agreement?.auto_recharge_threshold_czk
      ? toCents(agreement.auto_recharge_threshold_czk)
      : null,
    notifyCustomer: agreement?.notify_customer_on_limit ?? true,
    warningThresholds:
      Array.isArray(agreement?.warning_thresholds) && agreement.warning_thresholds.length
        ? agreement.warning_thresholds.map(Number)
        : [80, 90, 100],
  };
}

export type CommercialEvaluation = {
  state: LimitState;
  percent: number;
  reasons: string[];
  scopeUsed: number;
};

/**
 * Vyhodnotí stav limitů po započtení události. Stav je odvozený
 * z použitých množství, výdajů a zůstatku – nikdy z volaného předpokladu.
 */
export function evaluateCommercialState(
  a: CommercialAssessment,
  after: { usedShared: number; usedAssistant: number; spentCents: number; balanceCents: number },
  flags: { missingPrice?: boolean; manuallySuspended?: boolean } = {},
): CommercialEvaluation {
  const reasons: string[] = [];
  const perAssistant = a.allowanceMode === "per_assistant";
  const scopeUsed = perAssistant ? after.usedAssistant : after.usedShared;
  const hardScopeUsed = perAssistant ? after.usedAssistant : after.usedShared;

  const candidates: number[] = [];
  if (a.includedQuantity > 0) candidates.push((scopeUsed / a.includedQuantity) * 100);
  if (a.hardLimitQuantity !== null && a.hardLimitQuantity > 0) {
    candidates.push((hardScopeUsed / a.hardLimitQuantity) * 100);
  }
  if (a.assistantLimit !== null && a.assistantLimit > 0) {
    candidates.push((after.usedAssistant / a.assistantLimit) * 100);
  }
  if (a.hybridAssistantCap !== null && a.hybridAssistantCap > 0) {
    candidates.push((after.usedAssistant / a.hybridAssistantCap) * 100);
  }
  if (a.spendingLimitCents !== null && a.spendingLimitCents > 0) {
    candidates.push((after.spentCents / a.spendingLimitCents) * 100);
  }
  const percent = candidates.length ? Math.max(0, Math.max(...candidates)) : 0;

  if (a.hardLimitQuantity !== null && hardScopeUsed >= a.hardLimitQuantity) reasons.push("hard_limit_reached");
  if (!a.overageEnabled && a.includedQuantity > 0 && scopeUsed >= a.includedQuantity) {
    reasons.push("included_allowance_exhausted_overage_disabled");
  }
  if (a.assistantLimit !== null && after.usedAssistant >= a.assistantLimit) reasons.push("assistant_limit_reached");
  if (a.hybridAssistantCap !== null && after.usedAssistant >= a.hybridAssistantCap) reasons.push("hybrid_assistant_cap_reached");
  if (a.spendingLimitCents !== null && after.spentCents >= a.spendingLimitCents) reasons.push("spending_limit_reached");
  if (a.isPrepaid && after.balanceCents <= a.suspensionThresholdCents) reasons.push("prepaid_balance_at_or_below_suspension_threshold");
  if (flags.missingPrice) reasons.push("missing_overage_price");

  let state: LimitState = "ACTIVE";
  if (flags.manuallySuspended) state = "MANUAL_OVERRIDE";
  else if (reasons.length) state = "LIMIT_REACHED";
  else if (percent >= 80) state = "WARNING";

  return { state, percent, reasons, scopeUsed };
}

export type LedgerEntry = {
  clientId: string;
  assistantId?: string | null;
  agreementId?: string | null;
  tariffId?: string | null;
  tariffVersion?: number | null;
  usageEventId?: string | null;
  type: LedgerType;
  amountCzk: number | string;
  currency?: string;
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
  createdBy?: string | null;
  source?: string;
};

export async function writeLedger(q: QueryFn, entry: LedgerEntry): Promise<boolean> {
  const rows = await q<{ id: string }>(
    `INSERT INTO financial_ledger
       (client_id, assistant_id, agreement_id, tariff_id, tariff_version, usage_event_id,
        type, amount_czk, currency, idempotency_key, metadata, occurred_at, created_by, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12::timestamptz, now()),$13,$14)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      entry.clientId,
      entry.assistantId ?? null,
      entry.agreementId ?? null,
      entry.tariffId ?? null,
      entry.tariffVersion ?? null,
      entry.usageEventId ?? null,
      entry.type,
      String(entry.amountCzk),
      entry.currency ?? "CZK",
      entry.idempotencyKey,
      JSON.stringify(entry.metadata ?? {}),
      entry.occurredAt ?? null,
      entry.createdBy ?? null,
      entry.source ?? "system",
    ],
  );
  return rows.length > 0;
}

export async function ledgerKeyExists(q: QueryFn, idempotencyKey: string): Promise<boolean> {
  const row = await one(q, `SELECT id FROM financial_ledger WHERE idempotency_key = $1`, [idempotencyKey]);
  return Boolean(row);
}

export async function addClientCredit(
  q: QueryFn,
  input: {
    clientId: string;
    amountCents: number;
    type: LedgerType;
    idempotencyKey: string;
    actorUserId?: string | null;
    source?: string;
    agreementId?: string | null;
    tariffId?: string | null;
    tariffVersion?: number | null;
    metadata?: Record<string, unknown>;
  },
): Promise<{ duplicate: boolean; balanceCents: number }> {
  const client = await one<{ credit_balance_czk: string }>(
    q,
    `SELECT credit_balance_czk FROM clients WHERE id = $1 FOR UPDATE`,
    [input.clientId],
  );
  if (!client) throw new Error("client_not_found");
  if (await ledgerKeyExists(q, input.idempotencyKey)) {
    return { duplicate: true, balanceCents: toCents(client.credit_balance_czk) };
  }
  const balanceAfter = toCents(client.credit_balance_czk) + input.amountCents;
  await q(`UPDATE clients SET credit_balance_czk = $2 WHERE id = $1`, [
    input.clientId,
    fromCents(balanceAfter),
  ]);
  await writeLedger(q, {
    clientId: input.clientId,
    agreementId: input.agreementId ?? null,
    tariffId: input.tariffId ?? null,
    tariffVersion: input.tariffVersion ?? null,
    type: input.type,
    amountCzk: fromCents(input.amountCents),
    idempotencyKey: input.idempotencyKey,
    metadata: input.metadata ?? {},
    createdBy: input.actorUserId ?? null,
    source: input.source ?? "admin",
  });
  return { duplicate: false, balanceCents: balanceAfter };
}

export async function deductClientCredit(
  q: QueryFn,
  input: {
    clientId: string;
    amountCents: number;
    idempotencyKey: string;
    assistantId?: string | null;
    agreementId?: string | null;
    tariffId?: string | null;
    tariffVersion?: number | null;
    usageEventId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<{ deductedCents: number; balanceAfterCents: number; shortfallCents: number; duplicate: boolean }> {
  const client = await one<{ credit_balance_czk: string }>(
    q,
    `SELECT credit_balance_czk FROM clients WHERE id = $1 FOR UPDATE`,
    [input.clientId],
  );
  if (!client) throw new Error("client_not_found");
  const balance = toCents(client.credit_balance_czk);
  if (await ledgerKeyExists(q, input.idempotencyKey)) {
    return { deductedCents: 0, balanceAfterCents: balance, shortfallCents: 0, duplicate: true };
  }
  const deducted = Math.max(0, Math.min(input.amountCents, balance));
  const balanceAfter = balance - deducted;
  if (deducted > 0) {
    await q(`UPDATE clients SET credit_balance_czk = $2 WHERE id = $1`, [
      input.clientId,
      fromCents(balanceAfter),
    ]);
  }
  await writeLedger(q, {
    clientId: input.clientId,
    assistantId: input.assistantId ?? null,
    agreementId: input.agreementId ?? null,
    tariffId: input.tariffId ?? null,
    tariffVersion: input.tariffVersion ?? null,
    usageEventId: input.usageEventId ?? null,
    type: "credit_deduction",
    amountCzk: fromCents(-deducted),
    idempotencyKey: input.idempotencyKey,
    metadata: input.metadata ?? {},
    source: "ingest",
  });
  return {
    deductedCents: deducted,
    balanceAfterCents: balanceAfter,
    shortfallCents: Math.max(0, input.amountCents - deducted),
    duplicate: false,
  };
}

export async function upsertLimitState(
  q: QueryFn,
  input: {
    clientId: string;
    assistantId: string;
    dimension: string;
    period: string;
    state: LimitState;
    percent: number;
    reason?: string;
    resetThreshold?: boolean;
  },
): Promise<{ previousThresholdPercent: number }> {
  const existing = await one<{ threshold_percent: number }>(
    q,
    `SELECT threshold_percent FROM usage_limit_states
      WHERE client_id = $1 AND assistant_id = $2 AND dimension = $3 AND period = $4`,
    [input.clientId, input.assistantId, input.dimension, input.period],
  );
  const previous = input.resetThreshold ? 0 : Number(existing?.threshold_percent ?? 0);
  const threshold = Math.max(previous, Math.floor(input.percent));
  await q(
    `INSERT INTO usage_limit_states
       (client_id, assistant_id, dimension, period, state, percent, threshold_percent, reason, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
     ON CONFLICT (client_id, assistant_id, dimension, period) DO UPDATE SET
       state = EXCLUDED.state,
       percent = EXCLUDED.percent,
       threshold_percent = EXCLUDED.threshold_percent,
       reason = EXCLUDED.reason,
       updated_at = now()`,
    [
      input.clientId,
      input.assistantId,
      input.dimension,
      input.period,
      input.state,
      Math.round(input.percent * 100) / 100,
      threshold,
      input.reason ?? "",
    ],
  );
  return { previousThresholdPercent: previous };
}

export async function notifyThresholdCrossings(
  q: QueryFn,
  input: {
    clientId: string;
    dimension: string;
    label: string;
    percent: number;
    previousThresholdPercent: number;
    thresholds: number[];
    notifyCustomer: boolean;
    link?: string;
  },
): Promise<number> {
  const crossed = input.thresholds.filter(
    (t) => t > input.previousThresholdPercent && t <= input.percent,
  );
  let inserted = 0;
  for (const t of crossed) {
    const critical = t >= 100;
    const title = critical
      ? `Limit – ${input.label}: 100 %`
      : `Limit – ${input.label}: ${t} %`;
    const body = `Spotřeba položky ${input.label} dosáhla ${Math.floor(input.percent)} %. Limit ${t} % byl překročen.`;
    await q(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body, link)
       VALUES ('admin',$1,'usage_limit_threshold',$2,$3,$4,$5)`,
      [input.clientId, critical ? "critical" : "warning", title, body, input.link ?? "/admin/cenovy-engine"],
    );
    inserted += 1;
    if (input.notifyCustomer) {
      await q(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link)
         VALUES ('client',$1,'usage_limit_threshold',$2,$3,$4,$5)`,
        [input.clientId, critical ? "critical" : "warning", title, body, input.link ?? "/portal/rozpocet"],
      );
    }
  }
  return inserted;
}

export async function withCommercialLock<T>(clientId: string, fn: () => Promise<T>): Promise<T> {
  const client = await lockPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `commercial:${clientId}`,
    ]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
