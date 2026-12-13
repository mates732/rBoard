import { useCallback, useEffect, useState } from "react";

export type Role = "admin" | "client";

export type Me = {
  id: string;
  email: string;
  name: string;
  role: Role;
  clientId: string | null;
  clientName: string | null;
  /** Klíče zapnutých prémiových funkcí – jen pro vykreslení menu. */
  features: string[];
};

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Idempotency klíč pro odesílací formuláře.
 *
 * `crypto.randomUUID()` existuje jen v bezpečném kontextu (HTTPS nebo
 * localhost). Náhled běží na prostém HTTP, takže by odesílání spadlo na
 * `crypto.randomUUID is not a function`. Fallback není bezpečnostní prvek,
 * jen jedinečný klíč požadavku; server formát ověřuje sám.
 */
export function idempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  const random = Math.random().toString(36).slice(2, 12);
  return `web-${Date.now().toString(36)}-${random}`;
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    // `options` musí být první: kdyby přišlo po `headers`, přepsalo by je
    // a volající s vlastní hlavičkou (Idempotency-Key) by ztratil Content-Type.
    ...options,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new ApiError(data.error ?? "Požadavek se nepodařilo dokončit.", response.status);
  }
  return data as T;
}

/** Malý datový hook: načte data a umí je obnovit po uložení. */
export function useApi<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(path));

  const reload = useCallback(async () => {
    if (!path) return;
    try {
      setError(null);
      const result = await api<T>(path);
      setData(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Chyba načtení");
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ...deps]);

  return { data, error, loading, reload, setData };
}

export const czk = (value: number | string | null | undefined, compact = false) => {
  const n = Number(value ?? 0);
  if (compact && Math.abs(n) >= 1000) {
    return `${(n / 1000).toLocaleString("cs-CZ", { maximumFractionDigits: 1 })} tis. Kč`;
  }
  return `${n.toLocaleString("cs-CZ", { maximumFractionDigits: 0 })} Kč`;
};

/** Přesná částka s haléři – pro rozpočet a post-budget, kde záleží na korunách. */
export const czk2 = (value: number | string | null | undefined) => {
  const n = Number(value ?? 0);
  const hasCents = Math.abs(n % 1) > 0.004;
  return `${n.toLocaleString("cs-CZ", {
    minimumFractionDigits: hasCents ? 2 : 0,
    maximumFractionDigits: 2,
  })} Kč`;
};

export const num = (value: number | string | null | undefined, digits = 0) =>
  Number(value ?? 0).toLocaleString("cs-CZ", { maximumFractionDigits: digits });

export const dateCz = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleDateString("cs-CZ", { day: "2-digit", month: "2-digit", year: "numeric" }) : "—";

export const dateTimeCz = (value: string | null | undefined) =>
  value
    ? new Date(value).toLocaleString("cs-CZ", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : "—";

/**
 * Termíny se vždy zobrazují v pražském čase. Otevírací doba je místní pojem;
 * kdyby se formátovalo podle pásma prohlížeče, měl by klient v cizině jiný
 * přehled než recepce. Databáze dál ukládá absolutní okamžik.
 */
const PRAGUE_TZ = "Europe/Prague";

export const pragueDayKey = (value: string | Date) =>
  new Date(value).toLocaleDateString("en-CA", { timeZone: PRAGUE_TZ });

export const datePrague = (value: string | Date | null | undefined) =>
  value
    ? new Date(value).toLocaleDateString("cs-CZ", {
        timeZone: PRAGUE_TZ,
        weekday: "short",
        day: "numeric",
        month: "numeric",
      })
    : "—";

export const timePrague = (value: string | Date | null | undefined) =>
  value
    ? new Date(value).toLocaleTimeString("cs-CZ", {
        timeZone: PRAGUE_TZ,
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

export const dateTimePrague = (value: string | Date | null | undefined) =>
  value
    ? new Date(value).toLocaleString("cs-CZ", {
        timeZone: PRAGUE_TZ,
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

export const duration = (seconds: number | string | null | undefined) => {
  const s = Number(seconds ?? 0);
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return `${m}:${String(rest).padStart(2, "0")}`;
};

export const relative = (value: string) => {
  const diff = Date.now() - new Date(value).getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "právě teď";
  if (mins < 60) return `${mins} min`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d`;
  return dateCz(value);
};

/* ------------------------------- typy API ------------------------------- */

export type Notification = {
  id: string;
  type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  body: string;
  link: string | null;
  read_at: string | null;
  created_at: string;
  company_name?: string | null;
  data_origin?: string;
};

/**
 * Bod měsíční řady.
 *
 * `revenueCzk` a `costCzk` jsou interní finance a posílá je jen admin API.
 * Klientský portál dostává týž tvar bez nich – proto jsou nepovinné. Kdyby
 * byly povinné, portál by musel lhát nebo je dopočítávat, což je přesně to,
 * čemu se chceme vyhnout.
 */
export type SeriesPoint = {
  month: string;
  label: string;
  calls: number;
  minutes: number;
  sms: number;
  usageCzk: number;
  revenueCzk?: number;
  costCzk?: number;
};

export type Assistant = {
  id: string;
  client_id: string;
  name: string;
  provider: string;
  external_id: string;
  phone_number: string;
  status: "active" | "inactive" | "paused" | "error" | "provisioning";
  config: Record<string, unknown>;
  data_origin: string;
  created_at: string;
  company_name?: string;
  minutes?: number;
  /** Skutečná URL do Vapi dashboardu, zadaná administrátorem (nikdy negenerovaná). */
  dashboard_url?: string | null;
  /** true = asistenta pozastavil rozpočet, ne člověk. */
  budget_paused?: boolean;
  budget_paused_at?: string | null;
};

/** Souhrn rozpočtu pro aktuální období – vrací ho API i po každé změně. */
export type BudgetProfile = {
  budgetCzk: number;
  unlimited: boolean;
  usedCzk: number;
  remainingCzk: number;
  postBudgetCzk: number;
  postBudgetEnabled: boolean;
  percent: number;
  period: string;
  postBudgetPriceCzk: number;
};

export type ClientRow = {
  id: string;
  company_name: string;
  contact_name: string;
  email: string;
  phone: string;
  ico: string;
  dic: string | null;
  street: string;
  city: string;
  zip: string;
  status: "trial" | "active" | "paused" | "ended";
  billing_model: "subscription" | "prepaid";
  monthly_fee_czk: string;
  included_minutes: number;
  overage_rate_czk: string;
  credit_balance_czk: string;
  credit_threshold_pct: number;
  notes: string | null;
  created_at: string;
  assistant_count?: number;
  active_assistants?: number;
  minutes?: number;
  usage_czk?: number;
  outstanding?: number;
  limitPct?: number;
  archived_at?: string | null;
  monthly_budget_czk?: number;
  budget_used_czk?: number;
  budget_remaining_czk?: number | null;
  budget_percent?: number;
  post_budget_enabled?: boolean;
  post_budget_czk?: number;
  budget_paused_assistants?: number;
};

export type Invoice = {
  id: string;
  number: string;
  client_id: string;
  period_start: string;
  period_end: string;
  issued_at: string;
  due_at: string;
  amount_czk: string;
  status: "draft" | "due" | "paid" | "overdue" | "void";
  items: { label: string; quantity: number; unitPrice: number; amount: number }[];
  paid_at: string | null;
  company_name?: string;
  data_origin?: string;
};

export type Overview = {
  kpis: {
    activeClients: number;
    totalClients: number;
    activeAssistants: number;
    totalAssistants: number;
    errorAssistants: number;
    callsNow: number;
    callsPrev: number;
    minutesNow: number;
    usageNow: number;
    usagePrev: number;
    invoicedNow: number;
    paidNow: number;
    mrr: number;
    outstanding: number;
    outstandingCount: number;
    costs: number;
    revenue: number;
    margin: number;
    marginPct: number;
  };
  series: SeriesPoint[];
  nearLimit: { clientId: string; companyName: string; service: string; used: number; limit: number; unit: string; pct: number }[];
  alerts: Notification[];
  clients: (ClientRow & { assistants: number })[];
};
