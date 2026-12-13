import type { QueryFn } from "./db";

export type MonthlyPoint = {
  month: string;
  label: string;
  calls: number;
  minutes: number;
  sms: number;
  usageCzk: number;
  revenueCzk: number;
  costCzk: number;
};

/**
 * Výřez měsíční řady pro klientský portál.
 *
 * Záměrně NENÍ `MonthlyPoint` s vynechanými poli. Kdyby vznikl odebráním
 * klíčů až nad hotovým objektem, stačí jedna zapomenutá vlastnost při
 * refaktoru a náklad unikne. Tenhle typ nemá `costCzk` ani `revenueCzk`,
 * takže je nejde omylem přiřadit.
 */
export type ClientMonthlyPoint = Pick<
  MonthlyPoint,
  "month" | "label" | "calls" | "minutes" | "sms" | "usageCzk"
>;

const CZ_MONTHS = ["led", "úno", "bře", "dub", "kvě", "čvn", "čvc", "srp", "zář", "říj", "lis", "pro"];

export function monthKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function lastMonths(count: number) {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(start);
    d.setUTCMonth(start.getUTCMonth() - (count - 1 - i));
    return { key: monthKey(d), label: CZ_MONTHS[d.getUTCMonth()], date: d };
  });
}

export async function monthlySeries(
  q: QueryFn,
  { clientId, months = 6 }: { clientId?: string; months?: number } = {},
): Promise<MonthlyPoint[]> {
  const buckets = lastMonths(months);
  const since = buckets[0].date;
  const params: unknown[] = [since];
  const filter = clientId ? "AND c.client_id = $2" : "";
  if (clientId) params.push(clientId);

  const [calls, usage, invoices, costs] = await Promise.all([
    q<{ bucket: string; calls: string; minutes: string }>(
      `SELECT to_char(date_trunc('month', started_at), 'YYYY-MM') AS bucket,
              count(*) AS calls,
              coalesce(sum(duration_seconds),0)/60.0 AS minutes
         FROM calls c
        WHERE started_at >= $1 ${filter}
        GROUP BY 1`,
      params,
    ),
    q<{ bucket: string; sms: string; amount: string; cost: string; minutes: string }>(
      `SELECT to_char(date_trunc('month', occurred_at), 'YYYY-MM') AS bucket,
              coalesce(sum(CASE WHEN service = 'sms' THEN quantity ELSE 0 END),0) AS sms,
              coalesce(sum(CASE WHEN service = 'vapi' THEN quantity ELSE 0 END),0) AS minutes,
              coalesce(sum(amount_czk),0) AS amount,
              coalesce(sum(cost_czk),0) AS cost
         FROM usage_events c
        WHERE occurred_at >= $1 ${filter}
        GROUP BY 1`,
      params,
    ),
    // Tržby vycházejí z vystavených faktur; u předplacených klientů z odečtené spotřeby.
    q<{ bucket: string; amount: string }>(
      `SELECT to_char(date_trunc('month', issued_at), 'YYYY-MM') AS bucket, coalesce(sum(amount_czk),0) AS amount
         FROM invoices c
        WHERE issued_at >= $1 AND status <> 'void' ${filter}
        GROUP BY 1`,
      params,
    ),
    // Provozní náklady jsou interní – klient je nevidí, proto pro klientský
    // kontext vracíme prázdný výsledek (ne celopodnikové náklady).
    q<{ bucket: string; amount: string }>(
      `SELECT to_char(date_trunc('month', period_month), 'YYYY-MM') AS bucket, coalesce(sum(amount_czk),0) AS amount
         FROM operating_costs
        WHERE period_month >= $1
        GROUP BY 1`,
      [since],
    ),
  ]);

  const callMap = new Map(calls.map((r) => [r.bucket, r]));
  const usageMap = new Map(usage.map((r) => [r.bucket, r]));
  const invoiceMap = new Map(invoices.map((r) => [r.bucket, r]));
  // Klientovi se náklady nezobrazují, i kdyby řádky existovaly.
  const costMap = new Map(clientId ? [] : costs.map((r) => [r.bucket, r]));

  return buckets.map((bucket) => {
    const u = usageMap.get(bucket.key);
    const sms = Number(u?.sms ?? 0);
    const minutes = Number(callMap.get(bucket.key)?.minutes ?? 0) || Number(u?.minutes ?? 0);
    const fixedCosts = clientId ? 0 : Number(costMap.get(bucket.key)?.amount ?? 0);
    const variableCost = Number(u?.cost ?? 0);
    return {
      month: bucket.key,
      label: bucket.label,
      calls: Number(callMap.get(bucket.key)?.calls ?? 0),
      minutes: Math.round(minutes * 10) / 10,
      sms,
      usageCzk: Math.round(Number(u?.amount ?? 0)),
      revenueCzk: Math.round(Number(invoiceMap.get(bucket.key)?.amount ?? 0) + (clientId ? Number(u?.amount ?? 0) : 0)),
      costCzk: Math.round(variableCost + fixedCosts),
    };
  });
}

/**
 * Měsíční řada pro klientský portál.
 *
 * Od `monthlySeries` se liší zásadně: nesahá na `usage_events.cost_czk`,
 * `invoices` ani `operating_costs`. Neodebírá náklady z hotového objektu,
 * vůbec je nenačte. I kdyby se do DB přidal další interní sloupec, tenhle
 * dotaz ho nevybere a do odpovědi se nedostane.
 */
export async function clientMonthlySeries(
  q: QueryFn,
  { clientId, months = 6 }: { clientId: string; months?: number },
): Promise<ClientMonthlyPoint[]> {
  const buckets = lastMonths(months);
  const since = buckets[0].date;

  const [calls, usage] = await Promise.all([
    q<{ bucket: string; calls: string; minutes: string }>(
      `SELECT to_char(date_trunc('month', started_at), 'YYYY-MM') AS bucket,
              count(*) AS calls,
              coalesce(sum(duration_seconds),0)/60.0 AS minutes
         FROM calls
        WHERE client_id = $2 AND started_at >= $1
        GROUP BY 1`,
      [since, clientId],
    ),
    q<{ bucket: string; sms: string; minutes: string; amount: string }>(
      `SELECT to_char(date_trunc('month', occurred_at), 'YYYY-MM') AS bucket,
              coalesce(sum(CASE WHEN service = 'sms' THEN quantity ELSE 0 END),0) AS sms,
              coalesce(sum(CASE WHEN service = 'vapi' THEN quantity ELSE 0 END),0) AS minutes,
              coalesce(sum(amount_czk),0) AS amount
         FROM usage_events
        WHERE client_id = $2 AND occurred_at >= $1
        GROUP BY 1`,
      [since, clientId],
    ),
  ]);

  const callMap = new Map(calls.map((r) => [r.bucket, r]));
  const usageMap = new Map(usage.map((r) => [r.bucket, r]));

  return buckets.map((bucket) => {
    const u = usageMap.get(bucket.key);
    const minutes = Number(callMap.get(bucket.key)?.minutes ?? 0) || Number(u?.minutes ?? 0);
    return {
      month: bucket.key,
      label: bucket.label,
      calls: Number(callMap.get(bucket.key)?.calls ?? 0),
      minutes: Math.round(minutes * 10) / 10,
      sms: Number(u?.sms ?? 0),
      usageCzk: Math.round(Number(u?.amount ?? 0)),
    };
  });
}

export function pct(used: number, limit: number) {
  if (!limit) return 0;
  return Math.min(999, Math.round((used / limit) * 100));
}

export function monthRange() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return { start, prev, next: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
}

export const num = (v: unknown) => Number(v ?? 0);
