import { Router } from "express";
import { requireClient } from "../auth";
import { one, withTenant } from "../db";
import { clientMonthlySeries, monthRange, num, pct } from "../metrics";
import { budgetProfile } from "../budget";
import { clientRates } from "../budget-config";
import { fromCents, toCents } from "../money";
import {
  FEATURES,
  featureEnabled,
  outboundCallsAccess,
  smsAccess,
  whatsappAccess,
} from "../features";
import {
  SmsValidationError,
  getSms,
  listSms,
  normalizeIdempotencyKey,
  retrySms,
  sendSms,
} from "../sms";
import {
  WhatsappValidationError,
  getWhatsappConversation,
  listWhatsappConversations,
  markConversationRead,
  parseConversationStatus,
  retryWhatsappMessage,
  sendWhatsappMessage,
  startConversation,
  updateConversationStatus,
  normalizeIdempotencyKey as normalizeWhatsappIdempotencyKey,
} from "../whatsapp";
import {
  OUTBOUND_CALL_STATUSES,
  OutboundCallValidationError,
  advanceOutboundCall,
  cancelOutboundCall,
  createOutboundCall,
  getOutboundCall,
  listOutboundCalls,
  retryOutboundCall,
} from "../outbound-calls";

import type { QueryFn } from "../db";

export const portalRouter = Router();
portalRouter.use(requireClient);

const ctxOf = (req: Parameters<typeof requireClient>[0]) => {
  const clientId = req.user?.clientId;
  if (!clientId) throw new Error("Chybí kontext klienta");
  return { userId: req.user!.id, role: "client" as const, clientId };
};

/* ---------------------------------------------------------------------------
   Zásada pro celý portál: SELECT nikdy nehvězdičkou.
   ---------------------------------------------------------------------------
   Každý dotaz vypisuje sloupce jmenovitě a odpověď sestavuje až DTO níže.
   Důvod je bezpečnostní: `clients.notes` (interní poznámky), `usage_events.
   cost_czk` (nákupní cena), `assistants.config` a `invoices.items` jsou
   interní. S `SELECT *` by se každý nový sloupec objevil v portálu sám,
   bez jakéhokoli rozhodnutí. Takhle je potřeba ho sem přidat vědomě.
   --------------------------------------------------------------------------- */

/** Veřejný výřez klientova účtu – bez poznámek, bez interních příznaků. */
type ClientDto = {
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
  country: string;
  status: string;
  billing_model: string;
  monthly_fee_czk: string;
  included_minutes: number;
  overage_rate_czk: string;
  credit_balance_czk: string;
  credit_threshold_pct: number;
  archived_at: string | null;
};

/** Jediné sloupce `clients`, které smí do portálu. */
const CLIENT_COLUMNS = `id, company_name, contact_name, email, phone, ico, dic,
  street, city, zip, country, status, billing_model, monthly_fee_czk,
  included_minutes, overage_rate_czk, credit_balance_czk, credit_threshold_pct,
  archived_at`;

/** Veřejný výřez asistenta – bez `external_id`, `dashboard_url`, `config`. */
type AssistantDto = {
  id: string;
  name: string;
  provider: string;
  phone_number: string;
  status: string;
};

const ASSISTANT_COLUMNS = `id, name, provider, phone_number, status`;

const toAssistantDto = (row: Record<string, unknown>): AssistantDto => ({
  id: String(row.id),
  name: String(row.name),
  provider: String(row.provider),
  phone_number: String(row.phone_number),
  status: String(row.status),
});

const toClientDto = (row: Record<string, unknown>): ClientDto => ({
  id: String(row.id),
  company_name: String(row.company_name),
  contact_name: String(row.contact_name),
  email: String(row.email),
  phone: String(row.phone),
  ico: String(row.ico ?? ""),
  dic: row.dic ? String(row.dic) : null,
  street: String(row.street ?? ""),
  city: String(row.city ?? ""),
  zip: String(row.zip ?? ""),
  country: String(row.country ?? ""),
  status: String(row.status),
  billing_model: String(row.billing_model),
  monthly_fee_czk: String(row.monthly_fee_czk ?? 0),
  included_minutes: num(row.included_minutes),
  overage_rate_czk: String(row.overage_rate_czk ?? 0),
  credit_balance_czk: String(row.credit_balance_czk ?? 0),
  credit_threshold_pct: num(row.credit_threshold_pct),
  archived_at: row.archived_at ? String(row.archived_at) : null,
});

/**
 * Veřejný tvar interakce pro portál.
 *
 * Vypisuje se jmenovitě, stejně jako ostatní DTO. `channel` je připravený na
 * SMS a WhatsApp – UI se ptá na kanál, ne na konkrétní tabulku. Finanční
 * sloupce (`cost_czk`, `amount_czk`) tu záměrně nejsou.
 */
function toActivityDto(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    channel: String(row.channel ?? "call"),
    assistant_id: row.assistant_id ? String(row.assistant_id) : null,
    assistant_name: String(row.assistant_name ?? "Nepřiřazený asistent"),
    // pg vrací timestamptz jako Date; `String(Date)` by dalo
    // „Mon Dec 07 2026 18:54:00 GMT+0000“ – portál potřebuje ISO.
    occurred_at:
      row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at),
    caller_number: String(row.caller_number ?? ""),
    recipient_number: row.recipient_number ? String(row.recipient_number) : null,
    direction: String(row.direction ?? "inbound"),
    duration_seconds: num(row.duration_seconds),
    call_status: row.call_status ? String(row.call_status) : null,
    outcome: String(row.outcome ?? ""),
    outcome_detail: row.outcome_detail ? String(row.outcome_detail) : null,
    summary: row.summary ? String(row.summary) : null,
    has_transcript: Boolean(row.has_transcript),
    has_recording: Boolean(row.has_recording),
    /**
     * Simulace se pozná podle původu dat, ne podle vstupu klienta.
     * U kanálů, které příznak nepočítají, zůstává `false`.
     */
    simulated: Boolean(row.simulated),
  };
}

const PAGE_SIZE = 25;

/**
 * Stránkování z query stringu.
 *
 * Vrací buď číslo, nebo chybovou zprávu – nikdy nevyhazuje výjimku, protože
 * chybný vstup není selhání serveru. Dřív `?page=abc` skončilo na 500
 * s `invalid input syntax for type bigint: "NaN"`; takový dotaz se do DB
 * vůbec nesmí dostat.
 */
export function parsePage(raw: unknown): { page: number } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return { page: 1 };
  const text = String(raw).trim();
  if (!/^\d{1,9}$/.test(text)) {
    return { error: "Parametr page musí být celé číslo od 1." };
  }
  const value = Number(text);
  if (value < 1) return { error: "Parametr page musí být celé číslo od 1." };
  return { page: value };
}

/* --------------------------------- přehled --------------------------------- */

portalRouter.get("/overview", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req), async (q) => {
      const { start } = monthRange();
      const client = await one(q, `SELECT ${CLIENT_COLUMNS} FROM clients WHERE id = $1`, [
        req.user!.clientId,
      ]);
      if (!client) return null;

      const [kpi] = await q<Record<string, string>>(
        `SELECT
          (SELECT count(*) FROM calls WHERE client_id = $2 AND started_at >= $1 AND started_at < now() + interval '1 day') AS calls_now,
          (SELECT count(*) FROM calls WHERE client_id = $2 AND started_at >= $1 - interval '1 month' AND started_at < $1) AS calls_prev,
          (SELECT coalesce(sum(duration_seconds),0) FROM calls WHERE client_id = $2 AND started_at >= $1) AS seconds,
          (SELECT count(*) FROM calls WHERE client_id = $2 AND started_at >= $1 AND outcome = 'answered') AS answered,
          (SELECT count(*) FROM calls WHERE client_id = $2 AND started_at >= $1 AND outcome = 'transferred') AS transferred,
          (SELECT count(*) FROM calls WHERE client_id = $2 AND started_at >= $1 AND outcome IN ('missed')) AS missed
        `,
        [start, req.user!.clientId],
      );

      const assistants = await q(
        `SELECT ${ASSISTANT_COLUMNS} FROM assistants WHERE client_id = $1 ORDER BY name`,
        [req.user!.clientId],
      );
      const limits = await q(
        `SELECT l.id, l.service, l.unit, l.included_quantity,
                coalesce((SELECT sum(u.quantity) FROM usage_events u
                   WHERE u.client_id = l.client_id AND u.service = l.service AND u.occurred_at >= $2),0) AS used
           FROM usage_limits l WHERE l.client_id = $1 ORDER BY l.service`,
        [req.user!.clientId, start],
      );
      const usage = await q(
        `SELECT service, unit, sum(quantity) AS quantity, sum(amount_czk) AS amount
           FROM usage_events WHERE client_id = $1 AND occurred_at >= $2 GROUP BY service, unit`,
        [req.user!.clientId, start],
      );
      const recentCalls = await q(
        `SELECT id, caller_number, started_at, duration_seconds, outcome, summary, assistant_id
           FROM calls WHERE client_id = $1 ORDER BY started_at DESC LIMIT 6`,
        [req.user!.clientId],
      );
      const invoices = await q(
        `SELECT id, number, period_start, period_end, issued_at, due_at, amount_czk, status, paid_at
           FROM invoices WHERE client_id = $1 ORDER BY issued_at DESC LIMIT 4`,
        [req.user!.clientId],
      );
      const notifications = await q(
        `SELECT id, type, severity, title, body, link, read_at, created_at
           FROM notifications WHERE audience = 'client' ORDER BY created_at DESC LIMIT 5`,
      );
      // Portálová řada: bez nákladů a tržeb, viz clientMonthlySeries.
      const series = await clientMonthlySeries(q, { clientId: ctxOf(req).clientId, months: 6 });
      const impact = usage.reduce((s, u) => s + num(u.amount), 0);
      const budget = await budgetProfile(q, ctxOf(req).clientId);

      const totalCalls = num(kpi.calls_now);
      return {
        client: toClientDto(client),
        kpis: {
          callsNow: totalCalls,
          callsPrev: num(kpi.calls_prev),
          minutesNow: Math.round(num(kpi.seconds) / 60),
          answered: num(kpi.answered),
          transferred: num(kpi.transferred),
          missed: num(kpi.missed),
          successRate:
            totalCalls > 0
              ? Math.round(((num(kpi.answered) + num(kpi.transferred)) / totalCalls) * 100)
              : 0,
          usageCzk: Math.round(impact),
        },
        budget,
        assistants: assistants.map(toAssistantDto),
        limits: limits.map((l) => ({
          ...l,
          used: Math.round(num(l.used) * 10) / 10,
          pct: pct(num(l.used), num(l.included_quantity)),
        })),
        usage: usage.map((u) => ({
          ...u,
          quantity: Math.round(num(u.quantity) * 10) / 10,
          amount: Math.round(num(u.amount)),
        })),
        recentCalls,
        invoices,
        notifications,
        series,
      };
    });
    if (!data) {
      res.status(404).json({ error: "Účet nebyl nalezen." });
      return;
    }
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/* ---------------------------------- hovory --------------------------------- */

portalRouter.get("/calls", async (req, res, next) => {
  try {
    const parsed = parsePage(req.query.page);
    if ("error" in parsed) {
      res.status(400).json({ error: parsed.error, field: "page" });
      return;
    }
    const { page } = parsed;

    const data = await withTenant(ctxOf(req), async (q) => {
      const [count] = await q<Record<string, string>>(`SELECT count(*) AS total FROM calls`);
      const calls = await q(
        `SELECT c.id, c.caller_number, c.direction, c.started_at, c.duration_seconds,
                c.outcome, c.summary, c.assistant_id, a.name AS assistant_name
           FROM calls c
           LEFT JOIN assistants a ON a.id = c.assistant_id
          ORDER BY c.started_at DESC LIMIT $1 OFFSET $2`,
        [PAGE_SIZE, (page - 1) * PAGE_SIZE],
      );
      return { calls, total: num(count.total) };
    });
    res.json({ ...data, page, pageSize: PAGE_SIZE });
  } catch (error) {
    next(error);
  }
});

/* --------------------------------- spotřeba -------------------------------- */

portalRouter.get("/usage", async (req, res, next) => {
  try {
    const { start } = monthRange();
    const data = await withTenant(ctxOf(req), async (q) => {
      // Bez `cost_czk` a bez volného `metadata` – metadata jsou interní JSON,
      // jeho obsah se nesmí stát součástí veřejného kontraktu.
      const events = await q(
        `SELECT id, service, event_type, quantity, unit, occurred_at, amount_czk
           FROM usage_events WHERE occurred_at >= $1 ORDER BY occurred_at DESC LIMIT 30`,
        [start],
      );
      const byService = await q(
        `SELECT service, unit, sum(quantity) AS quantity, sum(amount_czk) AS amount
           FROM usage_events WHERE occurred_at >= $1 GROUP BY service, unit`,
        [start],
      );
      const limits = await q(
        `SELECT l.id, l.service, l.unit, l.included_quantity,
                coalesce((SELECT sum(u.quantity) FROM usage_events u
                   WHERE u.client_id = l.client_id AND u.service = l.service AND u.occurred_at >= $2),0) AS used
           FROM usage_limits l WHERE l.client_id = $1`,
        [req.user!.clientId, start],
      );
      const series = await clientMonthlySeries(q, { clientId: ctxOf(req).clientId, months: 6 });
      return { events, byService, limits, series };
    });
    res.json({
      ...data,
      byService: data.byService.map((r) => ({
        ...r,
        quantity: Math.round(num(r.quantity) * 10) / 10,
        amount: Math.round(num(r.amount)),
      })),
      limits: data.limits.map((l) => ({
        ...l,
        used: Math.round(num(l.used) * 10) / 10,
        pct: pct(num(l.used), num(l.included_quantity)),
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* --------------------------------- fakturace -------------------------------- */

portalRouter.get("/billing", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req), async (q) => {
      const client = await one(
        q,
        `SELECT id, billing_model, monthly_fee_czk, included_minutes, overage_rate_czk,
                credit_balance_czk, credit_threshold_pct, status
           FROM clients WHERE id = $1`,
        [req.user!.clientId],
      );
      const invoices = await q(
        `SELECT id, number, period_start, period_end, issued_at, due_at, amount_czk,
                status, items, paid_at
           FROM invoices ORDER BY issued_at DESC`,
      );
      const payments = await q(
        `SELECT id, amount_czk, method, reference, paid_at
           FROM payments ORDER BY paid_at DESC LIMIT 20`,
      );
      return { client, invoices, payments };
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/* ------------------------------ detail asistenta ---------------------------- */

portalRouter.get("/assistants/:id", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req), async (q) => {
      const assistant = await one(
        q,
        `SELECT ${ASSISTANT_COLUMNS} FROM assistants WHERE id = $1`,
        [req.params.id],
      );
      if (!assistant) return null;
      const recentCalls = await q(
        `SELECT id, caller_number, started_at, duration_seconds, outcome, summary
           FROM calls WHERE assistant_id = $1 ORDER BY started_at DESC LIMIT 10`,
        [req.params.id],
      );
      return { assistant: toAssistantDto(assistant), recentCalls };
    });
    if (!data) {
      res.status(404).json({ error: "Asistent nebyl nalezen." });
      return;
    }
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/* --------------------------------- nastavení -------------------------------- */

portalRouter.patch("/settings", async (req, res, next) => {
  try {
    const { z } = await import("zod");
    const parsed = z
      .object({
        contact_name: z.string().trim().min(2).max(120).optional(),
        phone: z.string().trim().min(5).max(40).optional(),
        email: z.email().max(160).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Zkontrolujte kontaktní údaje." });
      return;
    }
    const entries = Object.entries(parsed.data);
    if (!entries.length) {
      res.status(400).json({ error: "Nebyla odeslána žádná změna." });
      return;
    }
    const updated = await withTenant(ctxOf(req), async (q) => {
      const before = await one(
        q,
        `SELECT contact_name, phone, email FROM clients WHERE id = $1`,
        [req.user!.clientId],
      );
      if (!before) return null;
      const columns = entries.map(([key], i) => `"${key}" = $${i + 2}`);
      const [row] = await q(
        `UPDATE clients SET ${columns.join(", ")} WHERE id = $1 RETURNING contact_name, phone, email`,
        [req.user!.clientId, ...entries.map(([, v]) => v)],
      );
      await q(
        `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
         VALUES ($1,$2,'client.self_updated','client',$3,$3,$4)`,
        [
          req.user!.id,
          req.user!.email,
          req.user!.clientId,
          JSON.stringify(
            Object.fromEntries(
              entries.map(([k, v]) => [k, { from: (before as Record<string, unknown>)[k], to: v }]),
            ),
          ),
        ],
      );
      return row;
    });
    res.json({ client: updated });
  } catch (error) {
    next(error);
  }
});

/* ------------------------------ seznam asistentů ---------------------------- */

/**
 * Seznam asistentů pro stránku „Asistenti“.
 *
 * Přehled (`/overview`) jich vrací jen pár pro dlaždice; tahle stránka
 * potřebuje i letošní minuty, aby klient viděl, který asistent co obsluhuje.
 * Vrací se jen veřejné sloupce – žádné `external_id`, `config` ani
 * `dashboard_url` (viz `ASSISTANT_COLUMNS`).
 *
 * Minuty se počítají z **reálných hovorů** (`calls.duration_seconds`), stejně
 * jako KPI na Přehledu. Dřív se sčítaly řádky `usage_events` se službou
 * `vapi`, jenže ty vznikají až z webhooku poskytovatele – dokud nedorazí,
 * hlásila stránka „0 min“ vedle 48 hovorů. Skutečná délka hovoru je
 * k dispozici vždy a se zbytkem portálu souhlasí.
 */
portalRouter.get("/assistants", async (req, res, next) => {
  try {
    const { start } = monthRange();
    const assistants = await withTenant(ctxOf(req), async (q) => {
      const rows = await q(
        `SELECT a.id, a.name, a.provider, a.phone_number, a.status, a.budget_paused,
                coalesce((
                  SELECT round(sum(c.duration_seconds) / 60.0, 1) FROM calls c
                   WHERE c.assistant_id = a.id
                     AND c.client_id = a.client_id
                     AND c.started_at >= $2
                ),0) AS minutes,
                coalesce((
                  SELECT count(*) FROM calls c
                   WHERE c.assistant_id = a.id AND c.client_id = a.client_id
                     AND c.started_at >= $2
                ),0) AS calls
           FROM assistants a
          WHERE a.client_id = $1
          ORDER BY a.name`,
        [req.user!.clientId, start],
      );
      return rows;
    });
    res.json({
      assistants: assistants.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        provider: String(row.provider),
        phone_number: String(row.phone_number),
        status: String(row.status),
        budget_paused: Boolean(row.budget_paused),
        minutes: Math.round(num(row.minutes) * 10) / 10,
        calls: num(row.calls),
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* -------------------------------- notifikace -------------------------------- */

/** Seznam upozornění. `?unread=1` vrátí jen nepřečtená, `?limit=` omezí počet. */
portalRouter.get("/notifications", async (req, res, next) => {
  try {
    const unreadOnly = ["1", "true", "yes"].includes(String(req.query.unread ?? "").toLowerCase());
    const rawLimit = req.query.limit;
    const parsedLimit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }

    const data = await withTenant(ctxOf(req), async (q) => {
      const rows = await q(
        `SELECT id, type, severity, title, body, link, read_at, created_at
           FROM notifications
          WHERE audience = 'client' ${unreadOnly ? "AND read_at IS NULL" : ""}
          ORDER BY created_at DESC
          LIMIT $1`,
        [parsedLimit],
      );
      const [counts] = await q<{ total: string; unread: string }>(
        `SELECT count(*) AS total,
                count(*) FILTER (WHERE read_at IS NULL) AS unread
           FROM notifications WHERE audience = 'client'`,
      );
      return { rows, counts };
    });

    res.json({
      notifications: data.rows,
      total: num(data.counts.total),
      unread: num(data.counts.unread),
    });
  } catch (error) {
    next(error);
  }
});

/** Označí přečtená všechna upozornění vlastního klienta. Cizí se nedotkne – RLS. */
portalRouter.post("/notifications/read-all", async (req, res, next) => {
  try {
    const updated = await withTenant(ctxOf(req), async (q) => {
      const rows = await q(
        `UPDATE notifications SET read_at = now()
          WHERE audience = 'client' AND read_at IS NULL
          RETURNING id`,
      );
      return rows.length;
    });
    res.json({ ok: true, marked: updated });
  } catch (error) {
    next(error);
  }
});

/* ------------------------------ jedna notifikace ---------------------------- */

portalRouter.post("/notifications/:id/read", async (req, res, next) => {
  try {
    const row = await withTenant(ctxOf(req), async (q) => {
      const [r] = await q(
        `UPDATE notifications SET read_at = now() WHERE id = $1 AND audience = 'client' RETURNING id`,
        [req.params.id],
      );
      return r ?? null;
    });
    if (!row) {
      res.status(404).json({ error: "Upozornění nebylo nalezeno." });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/* --------------------------------- rozpočet --------------------------------- */

/**
 * Rozpočet vlastního klienta.
 *
 * Client ID se nikdy nebere z požadavku – jen ze session, takže klient
 * nemůže přečíst cizí finance ani podstrčením `client_id` v query.
 * Portál je read-only: zápis rozpočtu ani sazeb tu záměrně není.
 */
portalRouter.get("/budget", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req), async (q) => {
      const profile = await budgetProfile(q, ctxOf(req).clientId);
      if (!profile) return null;
      const rates = await clientRates(q, ctxOf(req).clientId);
      // Historii musí jít sečíst: `total = do rozpočtu + nad rozpočet`.
      // Starší události (před zavedením rozpočtu) mají obě složky nulové,
      // ale `amount_czk` vyplněné – tehdy se celá částka počítá do rozpočtu,
      // jinak by v tabulce stálo „0 Kč“ vedle nenulového celku a klient by
      // tomu nerozuměl. Řádek, který je opravdu celý nad rozpočtem, má
      // `post_budget_amount_czk > 0`, takže se nepřepíše.
      const history = await q<Record<string, unknown>>(
        `SELECT budget_period AS period,
                coalesce(sum(
                  CASE WHEN budget_amount_czk = 0 AND post_budget_amount_czk = 0
                       THEN amount_czk ELSE budget_amount_czk END
                ),0) AS budget_czk,
                coalesce(sum(post_budget_amount_czk),0) AS post_budget_czk,
                coalesce(sum(amount_czk),0) AS total_czk,
                count(*) AS events
           FROM usage_events
          WHERE client_id = $1 AND budget_period IS NOT NULL
          GROUP BY budget_period
          ORDER BY budget_period DESC
          LIMIT 12`,
        [ctxOf(req).clientId],
      );
      return { profile, rates, history };
    });
    if (!data) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json({
      budget: data.profile,
      rates: data.rates.map((rate) => ({
        service: rate.service,
        unit: rate.unit,
        rateCzk: rate.rateCzk,
        source: rate.source,
      })),
      history: data.history.map((row) => ({
        period: String(row.period),
        budgetCzk: fromCents(toCents(row.budget_czk as string)),
        postBudgetCzk: fromCents(toCents(row.post_budget_czk as string)),
        totalCzk: fromCents(toCents(row.total_czk as string)),
        events: num(row.events),
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* ------------------------------- activity center ---------------------------- */
/*
 * Prémiová funkce `activity_center`. Přístup hlídá backend u každého
 * endpointu – skrytá položka v menu není zabezpečení. Když je funkce vypnutá,
 * vrací se 403 s jasným kódem, aby UI mohlo nabídnout rozumnou zprávu
 * a nezobrazovalo prázdnou stránku.
 */

/** Odpověď, když klient prémiovou funkci nemá. */
function featureDisabled(res: import("express").Response, key: string) {
  res.status(403).json({
    error: "Tato funkce není pro váš účet zapnutá. Ozvěte se nám, rádi ji zpřístupníme.",
    code: "feature_disabled",
    feature: key,
  });
}

/**
 * Ověří, že klient má Activity Center.
 *
 * Volá se uvnitř `withTenant`, takže dotaz na funkci běží nad stejnou session
 * jako zbytek – a `clientId` je vždy ze session, ne z požadavku.
 */
async function requireActivity(req: Parameters<typeof requireClient>[0], q: QueryFn) {
  const clientId = req.user?.clientId;
  if (!clientId) return false;
  return featureEnabled(q, clientId, FEATURES.activityCenter);
}

/** Povolené hodnoty filtrů – neznámá hodnota se odmítne, neignoruje. */
const ACTIVITY_OUTCOMES = ["answered", "transferred", "missed", "voicemail"] as const;
const ACTIVITY_DIRECTIONS = ["inbound", "outbound"] as const;
/** Období, která jde vybrat. `all` = bez omezení. */
const ACTIVITY_PERIODS = { "7d": 7, "30d": 30, "90d": 90, all: 0 } as const;
type ActivityPeriod = keyof typeof ACTIVITY_PERIODS;

/**
 * Seznam interakcí.
 *
 * Filtry: `period` (7d/30d/90d/all), `assistant` (UUID), `outcome`, `direction`
 * a `q` (hledání v telefonním čísle). Stránkování `page` + `limit`.
 *
 * `client_id` se nikdy nebere z požadavku; RLS i explicitní `WHERE` ho berou
 * ze session, takže cizí data nejdou získat ani podstrčením parametru.
 */
portalRouter.get("/activity", async (req, res, next) => {
  try {
    const page = parsePage(req.query.page);
    if ("error" in page) {
      res.status(400).json({ error: page.error, field: "page" });
      return;
    }

    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? 25 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }

    const periodParam = String(req.query.period ?? "30d");
    if (!(periodParam in ACTIVITY_PERIODS)) {
      res.status(400).json({ error: "Parametr period musí být 7d, 30d, 90d nebo all.", field: "period" });
      return;
    }
    const period = periodParam as ActivityPeriod;

    const outcomeParam = req.query.outcome === undefined || req.query.outcome === "" ? null : String(req.query.outcome);
    if (outcomeParam && !(ACTIVITY_OUTCOMES as readonly string[]).includes(outcomeParam)) {
      res.status(400).json({ error: "Neznámý výsledek hovoru.", field: "outcome" });
      return;
    }

    const directionParam =
      req.query.direction === undefined || req.query.direction === "" ? null : String(req.query.direction);
    if (directionParam && !(ACTIVITY_DIRECTIONS as readonly string[]).includes(directionParam)) {
      res.status(400).json({ error: "Neznámý směr hovoru.", field: "direction" });
      return;
    }

    const assistantParam =
      req.query.assistant === undefined || req.query.assistant === "" ? null : String(req.query.assistant);
    if (assistantParam && !/^[0-9a-f-]{36}$/i.test(assistantParam)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistant" });
      return;
    }

    // Hledání podle čísla: jen číslice a běžné oddělovače, max 24 znaků.
    const rawQuery = req.query.q === undefined ? "" : String(req.query.q).trim();
    if (rawQuery.length > 24) {
      res.status(400).json({ error: "Hledaný výraz je příliš dlouhý.", field: "q" });
      return;
    }
    const search = rawQuery.replace(/[^\d+]/g, "");

    const data = await withTenant(ctxOf(req), async (q) => {
      if (!(await requireActivity(req, q))) return { kind: "disabled" as const };
      const clientId = req.user!.clientId!;
      /**
       * WhatsApp konverzace nejsou součástí Activity Center pro každého.
       * Klient bez funkce WhatsApp je nesmí vidět ani v seznamu – pohled
       * `client_activity` je jen datový zdroj, oprávnění řeší route.
       */
      const whatsappMode = await whatsappAccess(q, clientId);
      // Podmínky skládáme s pevnými placeholdery – žádné skládání SQL z řetězců.
      const where: string[] = ["a.client_id = $1"];
      if (!whatsappMode) where.push("a.channel <> 'whatsapp'");
      /**
       * Odchozí hovory jsou samostatná prémiová funkce. Kdo na ni nemá
       * přístup, nesmí je vidět ani v Activity Center – pohled
       * `client_activity` je jen datový zdroj, oprávnění řeší route.
       */
      const outboundMode = await outboundCallsAccess(q, clientId);
      if (!outboundMode) where.push("a.channel <> 'outbound'");
      const params: unknown[] = [clientId];
      if (ACTIVITY_PERIODS[period] > 0) {
        params.push(ACTIVITY_PERIODS[period]);
        where.push(`a.occurred_at >= now() - ($${params.length} || ' days')::interval`);
      }
      if (assistantParam) {
        params.push(assistantParam);
        where.push(`a.assistant_id = $${params.length}`);
      }
      if (outcomeParam) {
        params.push(outcomeParam);
        where.push(`a.outcome = $${params.length}`);
      }
      if (directionParam) {
        params.push(directionParam);
        where.push(`a.direction = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        // Čísla ukládáme s mezerami i bez; porovnáváme bez mezer na obou stranách.
        where.push(
          `(replace(a.caller_number, ' ', '') ILIKE $${params.length}
            OR replace(coalesce(a.recipient_number, ''), ' ', '') ILIKE $${params.length})`,
        );
      }
      const whereSql = where.join(" AND ");

      const [total] = await q<{ count: string }>(
        `SELECT count(*) AS count FROM client_activity a WHERE ${whereSql}`,
        params,
      );
      const rows = await q<Record<string, unknown>>(
        `SELECT a.id, a.channel, a.assistant_id, coalesce(s.name, 'Nepřiřazený asistent') AS assistant_name,
                a.occurred_at, a.caller_number, a.recipient_number, a.direction,
                a.duration_seconds, a.call_status, a.outcome, a.outcome_detail, a.summary,
                a.has_transcript, a.has_recording,
                -- Simulaci pozná i seznam, ne jen detail. U ostatních kanálů
                -- zůstává příznak prázdný, jejich chování se nemění.
                CASE WHEN a.channel = 'outbound'
                     THEN (oc.data_origin = 'mock' OR oc.simulation_scenario IS NOT NULL)
                END AS simulated
           FROM client_activity a
           LEFT JOIN assistants s ON s.id = a.assistant_id AND s.client_id = a.client_id
           LEFT JOIN outbound_calls oc
             ON oc.id = a.id AND oc.client_id = a.client_id AND a.channel = 'outbound'
          WHERE ${whereSql}
          ORDER BY a.occurred_at DESC, a.id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, (page.page - 1) * limit],
      );

      const assistants = await q<{ id: string; name: string }>(
        `SELECT id, name FROM assistants WHERE client_id = $1 ORDER BY name`,
        [clientId],
      );

      return { kind: "ok" as const, rows, total: num(total?.count), assistants };
    });

    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.activityCenter);
      return;
    }

    res.json({
      activities: data.rows.map(toActivityDto),
      total: data.total,
      page: page.page,
      limit,
      pageCount: Math.max(1, Math.ceil(data.total / limit)),
      assistants: data.assistants,
      filters: { period, outcome: outcomeParam, direction: directionParam, assistant: assistantParam, q: rawQuery },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Detail jedné interakce.
 *
 * Hledá se podle ID **a** `client_id` ze session. Cizí hovor proto vrátí 404,
 * ne 403 – neprozrazuje, že existuje. Přepis a nahrávka se vracejí jen když
 * je poskytovatel skutečně dodal; nic nedopočítáváme.
 */
portalRouter.get("/activity/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Záznam nebyl nalezen." });
      return;
    }

    const data = await withTenant(ctxOf(req), async (q) => {
      if (!(await requireActivity(req, q))) return { kind: "disabled" as const };
      const clientId = req.user!.clientId!;
      /**
       * Přepis a nahrávka jsou samostatné prémiové funkce. Když klient nemá
       * zapnutou ani jednu, nesmí se sem dostat – a když má jen jednu, dostane
       * jen tu. Gate se ptá na `operational`, takže zapnutý přepínač bez
       * dodaných dat nic neodemkne.
       */
      const [transcripts, recordings] = await Promise.all([
        featureEnabled(q, clientId, FEATURES.callTranscripts),
        featureEnabled(q, clientId, FEATURES.callRecordings),
      ]);
      const whatsappMode = await whatsappAccess(q, clientId);
      const outboundMode = await outboundCallsAccess(q, clientId);
      const row = await one<Record<string, unknown>>(
        q,
        `SELECT a.id, a.channel, a.assistant_id, coalesce(s.name, 'Nepřiřazený asistent') AS assistant_name,
                a.occurred_at, a.caller_number, a.recipient_number, a.direction,
                a.duration_seconds, a.call_status, a.outcome, a.outcome_detail, a.summary,
                -- Data se z databáze vůbec nenačtou, když na ně klient nemá
                -- funkci. Spoléhat jen na skrytí v UI by bylo málo.
                CASE WHEN $3::boolean THEN c.transcript END AS transcript,
                -- Strukturované zprávy mají pořadí i role; vydávají se jen
                -- s oprávněním přepisu a jen pokud je poskytovatel dodal.
                CASE WHEN $3::boolean THEN c.transcript_messages END AS transcript_messages,
                -- Ven jde jen náš vlastní proxy odkaz, nikdy URL poskytovatele.
                -- Adresa se ověřuje znovu při každém stažení nahrávky.
                CASE WHEN $4::boolean AND coalesce(c.recording_ref, c.recording_url) IS NOT NULL
                     THEN '/api/portal/activity/' || a.id || '/recording' END AS recording_url,
                -- SMS: plný text a naše bezpečná věta o selhání jen v detailu.
                CASE WHEN a.channel = 'sms' THEN m.body END AS sms_body,
                CASE WHEN a.channel = 'sms' THEN m.error_message END AS sms_error_message,
                CASE WHEN a.channel = 'sms' THEN m.sent_at END AS sms_sent_at,
                CASE WHEN a.channel = 'sms' THEN m.delivered_at END AS sms_delivered_at,
                CASE WHEN a.channel = 'sms' THEN m.created_at END AS sms_created_at,
                CASE WHEN a.channel = 'sms' THEN m.attempts END AS sms_attempts,
                CASE WHEN a.channel = 'sms'
                     THEN (m.data_origin = 'mock' OR m.simulation_scenario IS NOT NULL)
                     WHEN a.channel = 'whatsapp'
                     THEN (wc.data_origin = 'mock' OR wc.simulation_scenario IS NOT NULL)
                     WHEN a.channel = 'outbound'
                     THEN (oc.data_origin = 'mock' OR oc.simulation_scenario IS NOT NULL)
                END AS simulated,
                CASE WHEN a.channel = 'whatsapp' THEN wc.status END AS whatsapp_status,
                CASE WHEN a.channel = 'whatsapp' THEN wc.contact_name END AS whatsapp_contact_name,
                CASE WHEN a.channel = 'whatsapp' THEN wc.unread_count END AS whatsapp_unread,
                CASE WHEN $3::boolean THEN a.has_transcript ELSE false END AS has_transcript,
                CASE WHEN $4::boolean THEN a.has_recording ELSE false END AS has_recording
           FROM client_activity a
           LEFT JOIN assistants s ON s.id = a.assistant_id AND s.client_id = a.client_id
           -- Přepis a nahrávka nejsou v pohledu schválně: jsou dlouhé a mají
           -- se načíst jen při otevření detailu. Join je vázaný na klienta.
           LEFT JOIN calls c ON c.id = a.id AND c.client_id = a.client_id AND a.channel = 'call'
           LEFT JOIN sms_messages m ON m.id = a.id AND m.client_id = a.client_id AND a.channel = 'sms'
           LEFT JOIN whatsapp_conversations wc
             ON wc.id = a.id AND wc.client_id = a.client_id AND a.channel = 'whatsapp'
           LEFT JOIN outbound_calls oc
             ON oc.id = a.id AND oc.client_id = a.client_id AND a.channel = 'outbound'
          WHERE a.client_id = $1 AND a.id = $2`,
        [clientId, id, transcripts, recordings],
      );
      if (!row) return { kind: "missing" as const };
      // Bez funkce WhatsApp se konverzace chová jako neexistující záznam.
      if (row.channel === "whatsapp" && !whatsappMode) return { kind: "missing" as const };
      if (row.channel === "outbound" && !outboundMode) return { kind: "missing" as const };
      const thread =
        row.channel === "whatsapp"
          ? await getWhatsappConversation(q, { clientId, id })
          : null;
      // Odchozí hovor: průběh a historie stavů. Cizí ID vrátí null.
      const outboundThread =
        row.channel === "outbound"
          ? await getOutboundCall(q, { clientId, id })
          : null;

      // Data od poskytovatele zůstávají v DB; ven jdou jen s oprávněním.
      return {
        kind: "ok" as const,
        row,
        thread,
        outboundThread,
        transcript: transcripts ? (row.transcript ?? null) : null,
        transcriptMessages: transcripts ? (row.transcript_messages ?? null) : null,
        recordingUrl: recordings ? (row.recording_url ?? null) : null,
        canTranscript: transcripts,
        canRecording: recordings,
      };
    });

    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.activityCenter);
      return;
    }
    if (data.kind === "missing") {
      res.status(404).json({ error: "Záznam nebyl nalezen." });
      return;
    }
    const dto = toActivityDto(data.row);
    res.json({
      activity: {
        ...dto,
        transcript: data.transcript,
        transcriptMessages: data.transcriptMessages,
        recordingUrl: data.recordingUrl,
        // Klient musí poznat rozdíl mezi „poskytovatel nedodal“ a „nemáte
        // k tomu oprávnění“ – jinak by to vypadalo jako ztracená data.
        transcriptAvailable: dto.has_transcript,
        recordingAvailable: dto.has_recording,
        transcriptAllowed: data.canTranscript,
        recordingAllowed: data.canRecording,
        // SMS: plný text a bezpečná věta o selhání patří jen do detailu.
        smsBody: data.row.sms_body ? String(data.row.sms_body) : null,
        smsError: data.row.sms_error_message ? String(data.row.sms_error_message) : null,
        smsSentAt: data.row.sms_sent_at ? new Date(data.row.sms_sent_at as string).toISOString() : null,
        smsDeliveredAt: data.row.sms_delivered_at
          ? new Date(data.row.sms_delivered_at as string).toISOString()
          : null,
        smsCreatedAt: data.row.sms_created_at
          ? new Date(data.row.sms_created_at as string).toISOString()
          : null,
        smsAttempts: data.row.sms_attempts === null || data.row.sms_attempts === undefined
          ? 0
          : Number(data.row.sms_attempts),
        simulated: Boolean(data.row.simulated),
        // WhatsApp: celé vlákno jen když na funkci klient skutečně má právo.
        // Portál dostane naše DTO, nikdy provider ID ani konfiguraci.
        whatsapp: data.thread
          ? {
              conversation: data.thread.conversation,
              messages: data.thread.messages,
              events: data.thread.events,
            }
          : null,
        // Odchozí hovor: naše DTO a historie stavů. Nikdy provider ani klíč.
        outbound: data.outboundThread
          ? {
              call: data.outboundThread.call,
              events: data.outboundThread.events,
            }
          : null,
      },
    });
  } catch (error) {
    next(error);
  }
});

/* ------------------------------- nahrávka --------------------------------- */
/**
 * Server-side proxy k nahrávce hovoru.
 *
 * Proč ne přímý odkaz: `artifact.recordingUrl` u Vapi je privátní a vyžaduje
 * API klíč, presigned varianty vyprší a jsou bez autentizace. Posílat je do
 * prohlížeče by znamenalo vydat citlivý odkaz komukoli, kdo ho uvidí.
 *
 * Proto se do klienta posílá jen naše vlastní URL (`/portal/activity/:id/recording`)
 * a o každém požadavku se znovu rozhodne:
 *   * je přihlášený klient a hovor patří jemu (RLS + explicitní WHERE),
 *   * má zapnutou funkci nahrávek (`operational`),
 *   * nahrávka existuje.
 *
 * Teprve pak se požadavek předá poskytovateli s naším klíčem. Klíč ani
 * původní URL se nikdy nedostanou do odpovědi ani do logu.
 */
portalRouter.get("/activity/:id/recording", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Záznam nebyl nalezen." });
      return;
    }

    const data = await withTenant(ctxOf(req), async (q) => {
      if (!(await requireActivity(req, q))) return { kind: "feature" as const };
      const clientId = req.user!.clientId!;
      const allowed = await featureEnabled(q, clientId, FEATURES.callRecordings);
      if (!allowed) return { kind: "permission" as const };

      // `recording_ref` je stabilní odkaz poskytovatele; ven se nedostane.
      // Starší hovory mají jen `recording_url`; nové `recording_ref`.
      // Obojí je server-side reference, do klienta se nedostane.
      const row = await one<{ recording_ref: string | null }>(
        q,
        `SELECT coalesce(recording_ref, recording_url) AS recording_ref FROM calls
          WHERE id = $1 AND client_id = $2
            AND coalesce(recording_ref, recording_url) IS NOT NULL`,
        [id, clientId],
      );
      return row?.recording_ref
        ? { kind: "ok" as const, ref: row.recording_ref }
        : { kind: "missing" as const };
    });

    if (data.kind === "feature") {
      featureDisabled(res, FEATURES.activityCenter);
      return;
    }
    if (data.kind === "permission") {
      // Stejná odpověď jako u chybějícího záznamu – neprozrazuje existenci.
      res.status(404).json({ error: "Nahrávka není k dispozici." });
      return;
    }
    if (data.kind === "missing") {
      res.status(404).json({ error: "Nahrávka není k dispozici." });
      return;
    }

    // Proxy s naším klíčem. Původní URL se nikam neloguje.
    const upstream = await fetch(data.ref, {
      headers: process.env.VAPI_API_KEY
        ? { Authorization: `Bearer ${process.env.VAPI_API_KEY}` }
        : {},
      signal: AbortSignal.timeout(20_000),
    });
    if (!upstream.ok || !upstream.body) {
      res.status(502).json({ error: "Nahrávku se nepodařilo načíst." });
      return;
    }

    res.setHeader("Content-Type", upstream.headers.get("content-type") ?? "audio/mpeg");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Disposition", "inline");
    // Stream bez ukládání do paměti – nahrávky mohou být velké.
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (error) {
    // Timeout/odpojení upstreamu nesmí shodit proces.
    if (!res.headersSent) res.status(504).json({ error: "Nahrávka není dostupná." });
    else res.end();
    if (!(error instanceof Error && error.name === "TimeoutError")) next(error);
  }
});

/* ---------------------------------- SMS ----------------------------------- */
/*
 * SMS jsou samostatná prémiová funkce (`sms`). Přístup se neřídí jen
 * přepínačem: `smsAccess` vrací `live` (produkční brána), `simulation`
 * (demo klient v neprodukčním prostředí) nebo `null` (žádný přístup).
 * Simulace je vždy označená a nikdy se nevydává za provoz.
 */

portalRouter.get("/sms", async (req, res, next) => {
  try {
    const page = parsePage(req.query.page);
    if ("error" in page) {
      res.status(400).json({ error: page.error, field: "page" });
      return;
    }
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? 25 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }
    const status = req.query.status === undefined || req.query.status === "" ? null : String(req.query.status);
    if (status && !["queued", "sent", "delivered", "failed", "received"].includes(status)) {
      res.status(400).json({ error: "Neznámý stav zprávy.", field: "status" });
      return;
    }
    const direction =
      req.query.direction === undefined || req.query.direction === "" ? null : String(req.query.direction);
    if (direction && !["inbound", "outbound"].includes(direction)) {
      res.status(400).json({ error: "Neznámý směr zprávy.", field: "direction" });
      return;
    }

    const data = await withTenant(ctxOf(req), async (q) => {
      const clientId = req.user!.clientId!;
      const mode = await smsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      const result = await listSms(q, {
        clientId,
        status: status as never,
        direction: direction as never,
        page: page.page,
        limit,
      });
      return { kind: "ok" as const, mode, ...result };
    });

    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.sms);
      return;
    }
    res.json({
      messages: data.messages,
      total: data.total,
      page: page.page,
      limit,
      pageCount: Math.max(1, Math.ceil(data.total / limit)),
      mode: data.mode,
      filters: { status, direction },
    });
  } catch (error) {
    next(error);
  }
});

portalRouter.get("/sms/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    const data = await withTenant(ctxOf(req), async (q) => {
      const clientId = req.user!.clientId!;
      const mode = await smsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      const detail = await getSms(q, { clientId, id });
      return detail ? { kind: "ok" as const, mode, ...detail } : { kind: "missing" as const };
    });
    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.sms);
      return;
    }
    if (data.kind === "missing") {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    res.json({ message: data.message, events: data.events, mode: data.mode });
  } catch (error) {
    next(error);
  }
});

portalRouter.post("/sms", async (req, res, next) => {
  try {
    const clientId = req.user!.clientId!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const idempotencyKey =
      req.get("Idempotency-Key") ?? (body.idempotencyKey as string | undefined) ?? undefined;
    const assistantId =
      body.assistantId === undefined || body.assistantId === null ? null : String(body.assistantId);
    if (assistantId && !/^[0-9a-f-]{36}$/i.test(assistantId)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistantId" });
      return;
    }

    const result = await withTenant(ctxOf(req), async (q) => {
      const mode = await smsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };

      // Odesílatelem je číslo asistenta, jinak číslo klienta. Klient ho
      // nemůže podstrčit z těla požadavku.
      let from = "";
      if (assistantId) {
        const sender = await one<{ phone_number: string | null }>(
          q,
          `SELECT phone_number FROM assistants WHERE id = $1 AND client_id = $2`,
          [assistantId, clientId],
        );
        from = sender?.phone_number?.trim() ?? "";
      } else {
        const sender = await one<{ phone: string | null }>(
          q,
          `SELECT phone FROM clients WHERE id = $1`,
          [clientId],
        );
        from = sender?.phone?.trim() ?? "";
      }
      if (!from) {
        return { kind: "invalid" as const, message: "Nemáte nastavené telefonní číslo pro odeslání SMS." };
      }

      return sendSms(q, {
        clientId,
        assistantId,
        from,
        to: body.to,
        body: body.body,
        idempotencyKey: normalizeIdempotencyKey(idempotencyKey),
        simulated: mode === "simulation",
        dataOrigin: mode === "simulation" ? "mock" : "production",
        actor: "client",
      });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.sms);
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "SMS brána není nakonfigurovaná." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.message });
      return;
    }
    res.status(result.duplicate ? 200 : 201).json({
      message: result.message,
      duplicate: result.duplicate,
    });
  } catch (error) {
    if (error instanceof SmsValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.post("/sms/:id/retry", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (q) => {
      const mode = await smsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      return retrySms(q, { clientId, id, actor: "client" });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.sms);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    if (result.kind === "not_retryable") {
      res.status(409).json({ error: "Tuto zprávu už znovu odeslat nelze." });
      return;
    }
    if (result.kind === "exhausted") {
      res.status(409).json({ error: "Vyčerpány všechny pokusy o odeslání." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "SMS brána není nakonfigurovaná." });
      return;
    }
    res.json({ message: result.message });
  } catch (error) {
    next(error);
  }
});

/* -------------------------------- WhatsApp -------------------------------- */
/*
 * WhatsApp je samostatná prémiová funkce (`whatsapp`). Přístup se neřídí jen
 * přepínačem: `whatsappAccess` vrací `live` (produkční brána), `simulation`
 * (demo klient v neprodukčním prostředí) nebo `null` (žádný přístup).
 *
 * Portál nikdy nedostane konfiguraci poskytovatele, jeho ID zpráv ani surové
 * chyby. Konverzace patří vždy klientovi ze session; cizí ID vrátí 404.
 */

function parseWhatsappPage(raw: unknown): { page: number } | { error: string } {
  const page = parsePage(raw);
  return page;
}

portalRouter.get("/whatsapp/conversations", async (req, res, next) => {
  try {
    const page = parseWhatsappPage(req.query.page);
    if ("error" in page) {
      res.status(400).json({ error: page.error, field: "page" });
      return;
    }
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? 25 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }
    const status =
      req.query.status === undefined || req.query.status === "" ? null : String(req.query.status);
    if (status && !["open", "pending", "closed"].includes(status)) {
      res.status(400).json({ error: "Neznámý stav konverzace.", field: "status" });
      return;
    }
    const q = req.query.q === undefined ? "" : String(req.query.q).trim();
    if (q.length > 60) {
      res.status(400).json({ error: "Hledaný výraz je příliš dlouhý.", field: "q" });
      return;
    }

    const data = await withTenant(ctxOf(req), async (db) => {
      const clientId = req.user!.clientId!;
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      const result = await listWhatsappConversations(db, {
        clientId,
        status: status as never,
        q,
        page: page.page,
        limit,
      });
      return { kind: "ok" as const, mode, ...result };
    });

    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    res.json({
      conversations: data.conversations,
      total: data.total,
      page: page.page,
      limit,
      pageCount: Math.max(1, Math.ceil(data.total / limit)),
      mode: data.mode,
      filters: { status, q },
    });
  } catch (error) {
    next(error);
  }
});

portalRouter.get("/whatsapp/conversations/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const data = await withTenant(ctxOf(req), async (db) => {
      const clientId = req.user!.clientId!;
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      const thread = await getWhatsappConversation(db, { clientId, id });
      return thread ? { kind: "ok" as const, mode, ...thread } : { kind: "missing" as const };
    });
    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    if (data.kind === "missing") {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    res.json({
      conversation: data.conversation,
      messages: data.messages,
      events: data.events,
      mode: data.mode,
    });
  } catch (error) {
    next(error);
  }
});

portalRouter.post("/whatsapp/conversations", async (req, res, next) => {
  try {
    const clientId = req.user!.clientId!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const assistantId =
      body.assistantId === undefined || body.assistantId === null ? null : String(body.assistantId);
    if (assistantId && !/^[0-9a-f-]{36}$/i.test(assistantId)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistantId" });
      return;
    }
    const idempotencyKey =
      req.get("Idempotency-Key") ?? (body.idempotencyKey as string | undefined) ?? undefined;

    const result = await withTenant(ctxOf(req), async (db) => {
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      return startConversation(db, {
        clientId,
        assistantId,
        contactPhone: body.contactPhone,
        contactName: body.contactName,
        body: body.body,
        idempotencyKey: normalizeWhatsappIdempotencyKey(idempotencyKey),
        simulated: mode === "simulation",
        dataOrigin: mode === "simulation" ? "mock" : "production",
        actor: "client",
      });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "WhatsApp brána není nakonfigurovaná." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.message });
      return;
    }
    res.status(result.duplicate ? 200 : 201).json({
      conversation: result.conversation,
      message: result.message,
      duplicate: result.duplicate,
    });
  } catch (error) {
    if (error instanceof WhatsappValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.patch("/whatsapp/conversations/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const status = parseConversationStatus(body.status);
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (db) => {
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      return updateConversationStatus(db, { clientId, id, status });
    });
    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    res.json({ conversation: result.conversation });
  } catch (error) {
    if (error instanceof WhatsappValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.post("/whatsapp/conversations/:id/read", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (db) => {
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      const conversation = await markConversationRead(db, { clientId, id });
      return conversation
        ? { kind: "ok" as const, conversation }
        : { kind: "missing" as const };
    });
    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    res.json({ conversation: result.conversation });
  } catch (error) {
    next(error);
  }
});

portalRouter.post("/whatsapp/conversations/:id/messages", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const clientId = req.user!.clientId!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const idempotencyKey =
      req.get("Idempotency-Key") ?? (body.idempotencyKey as string | undefined) ?? undefined;

    const result = await withTenant(ctxOf(req), async (db) => {
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      return sendWhatsappMessage(db, {
        clientId,
        conversationId: id,
        body: body.body,
        idempotencyKey: normalizeWhatsappIdempotencyKey(idempotencyKey),
        simulated: mode === "simulation",
        dataOrigin: mode === "simulation" ? "mock" : "production",
        actor: "client",
      });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    if (result.kind === "closed") {
      res.status(409).json({ error: "Konverzace je uzavřená. Nejprve ji znovu otevřete." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "WhatsApp brána není nakonfigurovaná." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.message });
      return;
    }
    res.status(result.duplicate ? 200 : 201).json({
      message: result.message,
      conversation: result.conversation,
      duplicate: result.duplicate,
    });
  } catch (error) {
    if (error instanceof WhatsappValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.post("/whatsapp/messages/:id/retry", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (db) => {
      const mode = await whatsappAccess(db, clientId);
      if (!mode) return { kind: "disabled" as const };
      return retryWhatsappMessage(db, { clientId, id, actor: "client" });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.whatsapp);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    if (result.kind === "not_retryable") {
      res.status(409).json({ error: "Tuto zprávu už znovu odeslat nelze." });
      return;
    }
    if (result.kind === "exhausted") {
      res.status(409).json({ error: "Vyčerpány všechny pokusy o odeslání." });
      return;
    }
    if (result.kind === "closed") {
      res.status(409).json({ error: "Konverzace je uzavřená. Nejprve ji znovu otevřete." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "WhatsApp brána není nakonfigurovaná." });
      return;
    }
    res.json({ message: result.message });
  } catch (error) {
    next(error);
  }
});

/* ------------------------------ Odchozí hovory ----------------------------- */
/*
 * Odchozí hovory jsou samostatná prémiová funkce (`outbound_calls`).
 * Přístup se neřídí jen přepínačem: `outboundCallsAccess` vrací `live`
 * (produkční hlasová brána), `simulation` (demo klient v neprodukčním
 * prostředí) nebo `null` (žádný přístup).
 *
 * Živý poskytovatel v této fázi neexistuje – `resolveOutboundCallProvider(false)`
 * vrací `null`, takže živý režim nikdy nezaloží hovor, který by nikdo
 * neuskutečnil. Simulace je vždy označená a nikdy se nevydává za provoz.
 *
 * Klient vidí jen svoje hovory. Portálové DTO nikdy neobsahuje poskytovatele,
 * jeho ID, scénář simulace, původ dat ani idempotency klíč.
 */

const OUTBOUND_PAGE_LIMIT = 25;

portalRouter.get("/outbound-calls", async (req, res, next) => {
  try {
    const page = parsePage(req.query.page);
    if ("error" in page) {
      res.status(400).json({ error: page.error, field: "page" });
      return;
    }
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? OUTBOUND_PAGE_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }
    const status =
      req.query.status === undefined || req.query.status === "" ? null : String(req.query.status);
    if (status && !(OUTBOUND_CALL_STATUSES as readonly string[]).includes(status)) {
      res.status(400).json({ error: "Neznámý stav hovoru.", field: "status" });
      return;
    }
    const search = req.query.q === undefined ? "" : String(req.query.q).trim();
    if (search.length > 60) {
      res.status(400).json({ error: "Hledaný výraz je příliš dlouhý.", field: "q" });
      return;
    }

    const data = await withTenant(ctxOf(req), async (q) => {
      const clientId = req.user!.clientId!;
      const mode = await outboundCallsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      const result = await listOutboundCalls(q, {
        clientId,
        status: status as never,
        q: search,
        page: page.page,
        limit,
      });
      return { kind: "ok" as const, mode, ...result };
    });

    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.outboundCalls);
      return;
    }
    res.json({
      calls: data.calls,
      total: data.total,
      page: page.page,
      limit,
      pageCount: Math.max(1, Math.ceil(data.total / limit)),
      mode: data.mode,
      filters: { status, q: search },
    });
  } catch (error) {
    next(error);
  }
});

portalRouter.get("/outbound-calls/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const data = await withTenant(ctxOf(req), async (q) => {
      const clientId = req.user!.clientId!;
      const mode = await outboundCallsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      const detail = await getOutboundCall(q, { clientId, id });
      return detail ? { kind: "ok" as const, mode, ...detail } : { kind: "missing" as const };
    });
    if (data.kind === "disabled") {
      featureDisabled(res, FEATURES.outboundCalls);
      return;
    }
    if (data.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    res.json({ call: data.call, events: data.events, mode: data.mode });
  } catch (error) {
    next(error);
  }
});

portalRouter.post("/outbound-calls", async (req, res, next) => {
  try {
    const clientId = req.user!.clientId!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const assistantId =
      body.assistantId === undefined || body.assistantId === null ? null : String(body.assistantId);
    if (assistantId && !/^[0-9a-f-]{36}$/i.test(assistantId)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistantId" });
      return;
    }
    const idempotencyKey =
      req.get("Idempotency-Key") ?? (body.idempotencyKey as string | undefined) ?? "";

    const result = await withTenant(ctxOf(req), async (q) => {
      const mode = await outboundCallsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      return createOutboundCall(q, {
        clientId,
        assistantId,
        recipientPhone: body.recipientPhone,
        contactName: body.contactName,
        purpose: body.purpose,
        scheduledFor: body.scheduledFor,
        scenario: body.scenario,
        idempotencyKey: String(idempotencyKey),
        simulated: mode === "simulation",
        actor: "client",
        requestedBy: req.user!.id,
      });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.outboundCalls);
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "Odchozí hovory zatím nejsou v provozu." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.message });
      return;
    }
    res.status(result.duplicate ? 200 : 201).json({
      call: result.call,
      duplicate: result.duplicate,
    });
  } catch (error) {
    if (error instanceof OutboundCallValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.post("/outbound-calls/:id/advance", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (q) => {
      const mode = await outboundCallsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      return advanceOutboundCall(q, { clientId, id, actor: "client" });
    });

    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.outboundCalls);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "Odchozí hovory zatím nejsou v provozu." });
      return;
    }
    if (result.kind === "terminal") {
      res.status(409).json({ error: "Hovor už skončil, dál se neposouvá." });
      return;
    }
    // `stays` = přechod se neuskutečnil, protože hovor mezitím posunul
    // někdo jiný. Není to úspěch: klient musí načíst aktuální stav.
    if (result.kind === "stays") {
      res.status(409).json({ error: "Stav hovoru se mezitím změnil. Načtěte ho prosím znovu." });
      return;
    }
    res.json({ call: result.call, event: result.event });
  } catch (error) {
    if (error instanceof OutboundCallValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.post("/outbound-calls/:id/cancel", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (q) => {
      const mode = await outboundCallsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      return cancelOutboundCall(q, { clientId, id, actor: "client" });
    });
    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.outboundCalls);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (result.kind === "not_cancellable") {
      res.status(409).json({ error: "Tento hovor už zrušit nelze." });
      return;
    }
    res.json({ call: result.call });
  } catch (error) {
    if (error instanceof OutboundCallValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

portalRouter.post("/outbound-calls/:id/retry", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const clientId = req.user!.clientId!;
    const result = await withTenant(ctxOf(req), async (q) => {
      const mode = await outboundCallsAccess(q, clientId);
      if (!mode) return { kind: "disabled" as const };
      return retryOutboundCall(q, { clientId, id, actor: "client" });
    });
    if (result.kind === "disabled") {
      featureDisabled(res, FEATURES.outboundCalls);
      return;
    }
    if (result.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (result.kind === "not_retryable") {
      res.status(409).json({ error: "Tento hovor už znovu zkusit nelze." });
      return;
    }
    if (result.kind === "exhausted") {
      res.status(409).json({ error: "Vyčerpány všechny pokusy o hovor." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(503).json({ error: "Odchozí hovory zatím nejsou v provozu." });
      return;
    }
    res.json({ call: result.call });
  } catch (error) {
    if (error instanceof OutboundCallValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});
