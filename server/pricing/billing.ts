/**
 * Automatické opakované účtování předplatného (migrace 034).
 *
 * Scheduler běží v existujícím workeru (`server/worker.ts`, úloha
 * `billing.generate_monthly` + periodický drain v hlavní smyčce) –
 * žádná nová služba. Každý běh zpracuje splatná období podle
 * `billing_subscriptions.next_billing_date`.
 *
 * Peníze a idempotence:
 *   * Db drží UNIQUE (subscription_id, period_key) i unikátní
 *     idempotency_key odvozený z (klient, subscription, období, typ),
 *     takže restart workeru ani souběh nemůže období účtovat dvakrát.
 *   * Ledger se zapisuje až při úspěšném předepsání/inkasu; selhání
 *     (typicky nedostatek prepaid kreditu) ledger nezapíše a charge
 *     přejde do `failed` s dalším pokusem (`next_retry_at`) – bezpečný
 *     retry aktualizuje tentýž řádek, nevytváří nový.
 *   * Prepaid u tariff modelu `prepaid` inkasuje stržením kreditu
 *     (celá částka – nikdy částečně). Ostatní modely předpis jen
 *     zaznamenají jako `due` – nic se nehlásí jako zaplacené, dokud
 *     skutečný kanál inkasu úspěch nepotvrdí.
 *
 * Platební adaptér: `SubscriptionPaymentAdapter` je záměrně úzké
 * rozhraní pro budoucí platební bránu. Výchozí implementace `none`
 * bránu nepředstírá; žádný provider endpoint se nevymýšlí.
 */
import { authPool, one, type QueryFn } from "../db";
import { fromCents, toCents } from "../money";
import { resolveActiveAgreement, tariffLinesForAgreement } from "./service";
import { deductClientCredit, withCommercialLock, writeLedger } from "./commercial";

/* ------------------------------------------------------------------ */
/* Datumy (čistý řetězec YYYY-MM-DD, Europe/Prague pro „dnes“)        */
/* ------------------------------------------------------------------ */

/** DATE sloupce vrací pg jako JS Date; normalizuj na prosté YYYY-MM-DD. */
export function isoDateOnly(value: unknown): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value ?? "").slice(0, 10);
}

function normalizeSubscription(row: BillingSubscriptionRow): BillingSubscriptionRow {
  return {
    ...row,
    anchor_date: isoDateOnly(row.anchor_date),
    next_billing_date: isoDateOnly(row.next_billing_date),
  };
}

export function pragueToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" }).format(now);
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

export function clampDay(year: number, month1: number, day: number): string {
  const d = Math.min(day, daysInMonth(year, month1));
  return `${year}-${String(month1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Přičte `months` měsíců a den ukotví na billingDay (ořezy na délku měsíce). */
export function addBillingMonths(dateISO: string, months: number, billingDay: number): string {
  const [y, m] = dateISO.split("-").map(Number);
  const total = (y * 12 + (m - 1)) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return clampDay(ny, nm, billingDay);
}

/**
 * Začátek cyklu obsahujícího anchor (billingDay-aligned datum <= anchor).
 * Používá se pro první prorated období: účtuje se od anchor do konce
 * tohoto cyklu poměrná část poplatku.
 */
export function cycleStartBefore(anchorISO: string, periodMonths: number, billingDay: number): string {
  const [y, m] = anchorISO.split("-").map(Number);
  const candidate = clampDay(y, m, billingDay);
  return candidate <= anchorISO ? candidate : addBillingMonths(candidate, -periodMonths, billingDay);
}

/** První datum účtování >= anchor: den billingDay v měsíci anchor, jinak další cyklus. */
export function firstBillingDate(anchorISO: string, periodMonths: number, billingDay: number): string {
  const [y, m] = anchorISO.split("-").map(Number);
  const candidate = clampDay(y, m, billingDay);
  return candidate >= anchorISO ? candidate : addBillingMonths(candidate, periodMonths, billingDay);
}

function dayDiff(aISO: string, bISO: string): number {
  const [ay, am, ad] = aISO.split("-").map(Number);
  const [by, bm, bd] = bISO.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

/** Částka za období; s proration poměrná dle skutečných dnů období (half-up na haléře). */
export function computeChargeCents(input: {
  feeCents: number;
  periodStart: string;
  periodEnd: string;
  prorationEnabled: boolean;
  actualStart?: string;
  actualEndInclusive?: string;
}): { amountCents: number; proration: Record<string, unknown> } {
  const fullDays = Math.max(1, dayDiff(input.periodStart, input.periodEnd));
  let actualDays = fullDays;
  let reason = "";
  if (input.prorationEnabled && input.actualStart && input.actualStart > input.periodStart) {
    actualDays = Math.min(actualDays, Math.max(0, dayDiff(input.actualStart, input.periodEnd)));
    reason = "first_period_from_anchor";
  }
  if (input.prorationEnabled && input.actualEndInclusive && input.actualEndInclusive < input.periodEnd) {
    const untilExpiry = Math.max(0, dayDiff(input.periodStart, input.actualEndInclusive) + 1);
    if (untilExpiry < actualDays) {
      actualDays = untilExpiry;
      reason = reason ? `${reason}+agreement_expiry` : "agreement_expiry";
    }
  }
  if (!input.prorationEnabled || actualDays >= fullDays) {
    return { amountCents: input.feeCents, proration: { applied: false, actualDays: fullDays, fullDays } };
  }
  const amountCents = Math.floor((input.feeCents * actualDays * 2 + fullDays) / (2 * fullDays));
  return { amountCents, proration: { applied: true, actualDays, fullDays, reason } };
}

export function retryDelayMs(attempt: number): number {
  return Math.min(24 * 3600_000, 60_000 * Math.pow(4, Math.max(0, attempt - 1)));
}

/* ------------------------------------------------------------------ */
/* Platební adaptér (budoucí brána; nyní jen poctivě `none`)          */
/* ------------------------------------------------------------------ */

export type PaymentCollectionResult =
  | { outcome: "paid"; reference: string }
  | { outcome: "due" }
  | { outcome: "failed"; error: string };

export type SubscriptionPaymentAdapter = {
  kind: string;
  collect(input: {
    clientId: string;
    subscriptionId: string;
    periodKey: string;
    amountCents: number;
    idempotencyKey: string;
  }): Promise<PaymentCollectionResult>;
};

/** Žádná brána – předpis zůstane `due`, nikdy se nehlásí zaplacený. */
export const nonePaymentAdapter: SubscriptionPaymentAdapter = {
  kind: "none",
  async collect() {
    return { outcome: "due" };
  },
};

export function resolvePaymentAdapter(): SubscriptionPaymentAdapter {
  // `gateway` zatím nemá implementaci; vrací none místo vymyšleného API.
  return nonePaymentAdapter;
}

/* ------------------------------------------------------------------ */
/* Typy                                                                */
/* ------------------------------------------------------------------ */

export type BillingSubscriptionRow = {
  id: string;
  client_id: string;
  agreement_id: string;
  status: string;
  period_months: number;
  billing_day: number;
  anchor_date: string;
  next_billing_date: string;
  proration_enabled: boolean;
  max_attempts: number;
  payment_method: string;
  last_billing_period: string | null;
  last_charge_at: string | null;
  last_charge_amount_czk: string | null;
  last_status: string | null;
};

export type BillingRunSummary = {
  subscriptions: number;
  charged: number;
  paid: number;
  due: number;
  failed: number;
  skipped: number;
  expired: number;
};

const emptySummary = (): BillingRunSummary => ({
  subscriptions: 0, charged: 0, paid: 0, due: 0, failed: 0, skipped: 0, expired: 0,
});

type Actor = { id: string | null; email: string };

async function auditBilling(
  q: QueryFn,
  actor: Actor,
  action: string,
  clientId: string,
  subscriptionId: string,
  metadata: Record<string, unknown>,
) {
  await q(
    `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
     VALUES ($1,$2,$3,'billing_subscription',$4,$5,$6)`,
    [actor.id, actor.email, action, subscriptionId, clientId, JSON.stringify(metadata)],
  );
}

/* ------------------------------------------------------------------ */
/* Zpracování jednoho subscriptionu                                    */
/* ------------------------------------------------------------------ */

async function processSubscription(
  q: QueryFn,
  sub: BillingSubscriptionRow,
  options: { actor: Actor; triggeredBy: string; forceOnePeriod?: boolean },
  summary: BillingRunSummary,
): Promise<void> {
  let current: BillingSubscriptionRow = sub;
  // Pojistka proti nekonečné smyčce: catch-up má strop 60 období.
  for (let guard = 0; guard < 60; guard += 1) {
    const today = pragueToday();
    const dueNow = current.next_billing_date <= today;
    if (!dueNow && !options.forceOnePeriod) return;

    const periodStart = isoDateOnly(current.next_billing_date);
    const periodKey = periodStart;
    const periodEnd = addBillingMonths(periodStart, current.period_months, current.billing_day);
    const idempotencyKey = `billing:${current.client_id}:${current.id}:${periodKey}:charge`;

    // Existující charge pro období? (duplicitní běh / restart / retry)
    const existing = await one<{ id: string; status: string; attempts: number; next_retry_at: string | null }>(
      q,
      `SELECT id, status, attempts, next_retry_at FROM subscription_charges
        WHERE subscription_id = $1 AND period_key = $2`,
      [current.id, periodKey],
    );
    if (existing && (existing.status === "paid" || existing.status === "due" || existing.status === "skipped")) {
      // Období už je předepsané – jen posuň plán dál, nic znovu neúčtuj.
      await q(
        `UPDATE billing_subscriptions
            SET next_billing_date = $2, last_billing_period = $3, last_status = $4, updated_at = now()
          WHERE id = $1 AND status = 'active'`,
        [current.id, periodEnd, periodKey, existing.status],
      );
      summary.skipped += 1;
      if (options.forceOnePeriod) return;
      current = { ...current, next_billing_date: periodEnd };
      continue;
    }
    if (existing?.status === "failed") {
      if (existing.next_retry_at && new Date(existing.next_retry_at).getTime() > Date.now()) return;
      if (!existing.next_retry_at && Number(existing.attempts) >= current.max_attempts) return;
      // Retry pokračuje níže na témže řádku charge.
    }

    const agreement = await resolveActiveAgreement(q, current.client_id, periodStart);
    const agreementRow = await one<{ status: string; expires_at: string | null }>(
      q,
      `SELECT status, expires_at FROM customer_agreements WHERE id = $1`,
      [current.agreement_id],
    ).catch(() => null);
    if (!agreement) {
      const expired = agreementRow && (agreementRow.status !== "active" || (agreementRow.expires_at && isoDateOnly(agreementRow.expires_at) < periodStart));
      if (expired) {
        await q(
          `UPDATE billing_subscriptions SET status = 'expired', last_status = 'skipped', updated_at = now() WHERE id = $1`,
          [current.id],
        );
        await auditBilling(q, options.actor, "pricing.subscription_expired", current.client_id, current.id, { periodKey });
        summary.expired += 1;
      }
      // Dohoda ještě neplatí (budoucí effective_from) → bez účtování počkat.
      return;
    }

    const { tariff } = await tariffLinesForAgreement(q, agreement);
    const feeCents = toCents(String(agreement.custom_monthly_fee ?? tariff?.monthly_fee ?? 0));
    const { amountCents, proration } = computeChargeCents({
      feeCents,
      periodStart,
      periodEnd,
      prorationEnabled: current.proration_enabled,
      actualStart: isoDateOnly(current.anchor_date),
      actualEndInclusive: agreement.expires_at ? isoDateOnly(agreement.expires_at) : undefined,
    });
    const isPrepaid = String(tariff?.commercial_model ?? "") === "prepaid" || current.payment_method === "prepaid_credit";
    const calculation = {
      feeCents,
      amountCents,
      proration,
      tariffId: agreement.tariff_id,
      tariffVersion: agreement.tariff_version,
      agreementId: agreement.id,
      periodMonths: current.period_months,
      triggeredBy: options.triggeredBy,
      missingPrice: feeCents === 0 && amountCents === 0,
    };

    // Charge řádek nejdřív přes ON CONFLICT – období nelze vytvořit dvakrát.
    let chargeId = existing?.id ?? null;
    let attempts = Number(existing?.attempts ?? 0);
    if (!chargeId) {
      const inserted = await one<{ id: string }>(
        q,
        `INSERT INTO subscription_charges (
           subscription_id, client_id, agreement_id, tariff_id, tariff_version,
           period_key, period_start, period_end, amount_czk, status, payment_method,
           idempotency_key, calculation_snapshot, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'due','none',$10,$11,$12)
         ON CONFLICT (subscription_id, period_key) DO NOTHING
         RETURNING id`,
        [
          current.id, current.client_id, agreement.id, agreement.tariff_id, agreement.tariff_version,
          periodKey, periodStart, periodEnd, fromCents(amountCents), idempotencyKey,
          JSON.stringify(calculation), options.actor.id,
        ],
      );
      if (!inserted) {
        // Souběžný běh období právě založil; zámek klienta to prakticky
        // znemožňuje, ale i tak je to bezpečné no-op.
        summary.skipped += 1;
        return;
      }
      chargeId = inserted.id;
    }

    attempts += 1;
    const failCharge = async (reason: string) => {
      const exhausted = attempts >= current.max_attempts;
      await q(
        `UPDATE subscription_charges
            SET status = 'failed', attempts = $3, failure_reason = $4,
                next_retry_at = CASE WHEN $5 THEN NULL ELSE now() + ($6 || ' milliseconds')::interval END,
                calculation_snapshot = $7, updated_at = now()
          WHERE id = $1 AND subscription_id = $2`,
        [chargeId, current.id, attempts, reason.slice(0, 500), exhausted, String(retryDelayMs(attempts)), JSON.stringify(calculation)],
      );
      await q(
        `UPDATE billing_subscriptions SET last_status = 'failed', updated_at = now() WHERE id = $1`,
        [current.id],
      );
      await auditBilling(q, options.actor, "pricing.subscription_billing_failed", current.client_id, current.id, {
        periodKey, reason, attempts, exhausted,
      });
      summary.failed += 1;
    };

    // Inkaso.
    let newStatus: "due" | "paid" = "due";
    let paymentMethod = "none";
    let paymentReference = "";
    if (amountCents > 0 && isPrepaid) {
      const client = await one<{ credit_balance_czk: string }>(
        q,
        `SELECT credit_balance_czk FROM clients WHERE id = $1 FOR UPDATE`,
        [current.client_id],
      );
      const balanceCents = toCents(client?.credit_balance_czk);
      if (!client || balanceCents < amountCents) {
        await failCharge("insufficient_prepaid_credit");
        return;
      }
      const deducted = await deductClientCredit(q, {
        clientId: current.client_id,
        amountCents,
        idempotencyKey: `${idempotencyKey}:deduct`,
        agreementId: agreement.id,
        tariffId: agreement.tariff_id,
        tariffVersion: agreement.tariff_version,
        metadata: { subscriptionId: current.id, periodKey, chargeId },
      });
      if (deducted.shortfallCents > 0) {
        // Pod commercial zámkem nedosažitelné; brání tichému částečnému inkasu.
        await failCharge("insufficient_prepaid_credit");
        return;
      }
      newStatus = "paid";
      paymentMethod = "prepaid_credit";
    } else if (amountCents > 0) {
      const adapter = resolvePaymentAdapter();
      const collected = await adapter.collect({
        clientId: current.client_id,
        subscriptionId: current.id,
        periodKey,
        amountCents,
        idempotencyKey,
      });
      if (collected.outcome === "failed") {
        await failCharge(collected.error);
        return;
      }
      if (collected.outcome === "paid") {
        newStatus = "paid";
        paymentMethod = adapter.kind;
        paymentReference = collected.reference;
      }
    } else {
      // Poplatek 0: není co inkasovat ani předepisovat jako pohledávku.
      newStatus = "paid";
      paymentMethod = "none";
      paymentReference = "zero_fee";
    }

    // Ledger až teď (úspěšné předepsání/inkaso) – idempotentní klíč.
    await writeLedger(q, {
      clientId: current.client_id,
      agreementId: agreement.id,
      tariffId: agreement.tariff_id,
      tariffVersion: agreement.tariff_version,
      type: "subscription_charge",
      amountCzk: fromCents(amountCents),
      idempotencyKey: `${idempotencyKey}:charge`,
      metadata: {
        subscriptionId: current.id,
        periodKey,
        chargeId,
        paymentStatus: newStatus,
        paymentMethod,
        snapshot: calculation,
      },
      createdBy: options.actor.id,
      source: options.triggeredBy === "scheduler" ? "scheduler" : "admin",
    });

    await q(
      `UPDATE subscription_charges
          SET status = $3, payment_method = $4, payment_reference = $5, attempts = $6,
              failure_reason = '', next_retry_at = NULL, ledger_id = $7,
              calculation_snapshot = $8, updated_at = now()
        WHERE id = $1 AND subscription_id = $2`,
      [chargeId, current.id, newStatus, paymentMethod, paymentReference, attempts,
         (await one<{ id: string }>(q, `SELECT id FROM financial_ledger WHERE idempotency_key = $1`, [`${idempotencyKey}:charge`]))?.id ?? null,
         JSON.stringify(calculation)],
    );
    await q(
      `UPDATE billing_subscriptions
          SET next_billing_date = $2, last_billing_period = $3, last_charge_at = now(),
              last_charge_amount_czk = $4, last_status = $5, updated_at = now()
        WHERE id = $1 AND status = 'active'`,
      [current.id, periodEnd, periodKey, fromCents(amountCents), newStatus],
    );
    await auditBilling(q, options.actor, "pricing.subscription_charged", current.client_id, current.id, {
      periodKey, amountCzk: fromCents(amountCents), paymentStatus: newStatus, paymentMethod,
    });
    summary.charged += 1;
    if (newStatus === "paid") summary.paid += 1;
    else summary.due += 1;

    if (options.forceOnePeriod) return;
    current = { ...current, next_billing_date: periodEnd };
  }
}

/* ------------------------------------------------------------------ */
/* Veřejné API                                                         */
/* ------------------------------------------------------------------ */

const authQuery: QueryFn = async (sql, params) => {
  const { rows } = await authPool.query(sql, params);
  return rows as never[];
};

function isMissingBillingTable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (code === "42P01") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /billing_subscriptions|subscription_charges/.test(message) && /does not exist|neexistuje/i.test(message);
}

/**
 * Jeden běh scheduleru: všechny splatné subscriptiony (vč. retry po
 * uplynulém `next_retry_at`). Každý klient pod svým commercial zámkem,
 * takže běh nikdy nekonkuruje ingestu ani ručnímu účtování.
 */
export async function runDueSubscriptionBilling(options: {
  actor?: Actor;
  triggeredBy?: string;
  forceSubscriptionId?: string;
} = {}): Promise<BillingRunSummary> {
  const summary = emptySummary();
  const actor = options.actor ?? { id: null, email: "system:billing-scheduler" };
  const triggeredBy = options.triggeredBy ?? "scheduler";
  try {
    const today = pragueToday();
    const due = options.forceSubscriptionId
      ? await authQuery(
          `SELECT * FROM billing_subscriptions WHERE id = $1 AND status = 'active'`,
          [options.forceSubscriptionId],
        ) as unknown as BillingSubscriptionRow[]
      : await authQuery(
          `SELECT * FROM billing_subscriptions s
            WHERE s.status = 'active' AND s.next_billing_date <= $1::date
              AND NOT EXISTS (
                SELECT 1 FROM subscription_charges c
                 WHERE c.subscription_id = s.id AND c.status = 'failed'
                   AND c.next_retry_at IS NOT NULL AND c.next_retry_at > now()
              )
            ORDER BY s.next_billing_date, s.id`,
          [today],
        ) as unknown as BillingSubscriptionRow[];
    const normalized = (due as BillingSubscriptionRow[]).map(normalizeSubscription);
    summary.subscriptions = normalized.length;
    for (const sub of normalized) {
      await withCommercialLock(sub.client_id, () =>
        processSubscription(authQuery, sub, { actor, triggeredBy, forceOnePeriod: Boolean(options.forceSubscriptionId) }, summary),
      );
    }
  } catch (error) {
    if (isMissingBillingTable(error)) {
      console.warn("[billing] tabulky migrace 034 chybí – scheduler přeskakuje:", (error as Error).message);
      return emptySummary();
    }
    throw error;
  }
  return summary;
}

/** Ruční spuštění jednoho subscriptionu (admin override / retry). */
export async function runSubscriptionNow(
  subscriptionId: string,
  actor: Actor,
): Promise<BillingRunSummary> {
  const summary = emptySummary();
  try {
    const rows = (await authQuery(
      `SELECT * FROM billing_subscriptions WHERE id = $1 AND status = 'active'`,
      [subscriptionId],
    )) as unknown as BillingSubscriptionRow[];
    const sub = rows[0] ? normalizeSubscription(rows[0] as BillingSubscriptionRow) : null;
    if (!sub) return summary;
    summary.subscriptions = 1;
    await withCommercialLock(sub.client_id, () =>
      processSubscription(authQuery, sub, { actor, triggeredBy: "manual", forceOnePeriod: true }, summary),
    );
  } catch (error) {
    if (isMissingBillingTable(error)) {
      console.warn("[billing] tabulky migrace 034 chybí:", (error as Error).message);
      return emptySummary();
    }
    throw error;
  }
  return summary;
}

/** Manuální retry: smaže bránu příštího pokusu a účtuje aktuální období znovu. */
export async function retrySubscription(subscriptionId: string, actor: Actor): Promise<BillingRunSummary> {
  await authQuery(
    `UPDATE subscription_charges SET attempts = 0, next_retry_at = NULL, updated_at = now()
      WHERE subscription_id = $1 AND status = 'failed'`,
    [subscriptionId],
  ).catch(() => undefined);
  return runSubscriptionNow(subscriptionId, actor);
}

/** Posune plán dál při obnovení z pauzy (pozastavená období se neúčtují zpětně). */
export function rollForwardNextBillingDate(nextISO: string, periodMonths: number, billingDay: number, todayISO: string): string {
  let next = nextISO;
  let guard = 0;
  while (next <= todayISO && guard < 240) {
    next = addBillingMonths(next, periodMonths, billingDay);
    guard += 1;
  }
  return next;
}
