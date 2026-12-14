import { Router } from "express";
import { z } from "zod";
import { one, withAuthTransaction, withTenant, type QueryFn } from "../db";
import { hashPassword, requireAdmin, type SessionUser } from "../auth";
import { authPool } from "../db";
import { monthlySeries, monthRange, num, pct } from "../metrics";
import { fromCents, toCents } from "../money";
import { initializeRemoteState } from "../assistant-sync";
import { randomUUID } from "node:crypto";
import { writeLedger } from "../pricing/commercial";
import {
  featureStateSql,
  featureStates,
  outboundCallsSimulationAllowed,
  setFeatureEnabled,
  smsSimulationAllowed,
  whatsappSimulationAllowed,
} from "../features";
import {
  SmsValidationError,
  getSms,
  listSms,
  receiveSms,
  retrySms,
  sendSms,
  smsScenarioOrDefault,
  normalizeIdempotencyKey,
} from "../sms";
import {
  WhatsappValidationError,
  getWhatsappConversation,
  listWhatsappConversations,
  normalizeIdempotencyKey as normalizeWhatsappIdempotencyKey,
  parseConversationStatus,
  receiveWhatsapp,
  retryWhatsappMessage,
  sendWhatsappMessage,
  startConversation,
  updateConversationStatus,
  whatsappScenarioOrDefault,
} from "../whatsapp";
import {
  OUTBOUND_CALL_STATUSES,
  OutboundCallValidationError,
  advanceOutboundCall,
  cancelOutboundCall,
  createOutboundCall,
  getOutboundCall,
  listOutboundCalls,
  outboundScenarioOrDefault,
  retryOutboundCall,
} from "../outbound-calls";
import {
  applyClientBudgetSetup,
  budgetProfile,
  currentPeriod,
  recordBillableUsage,
  setBudget,
  setClientRates,
} from "../budget";
import {
  RATE_SERVICES,
  budgetDefaults,
  clientRates,
  defaultRates,
  saveBudgetDefaults,
  type RateService,
} from "../budget-config";

export const adminRouter = Router();
adminRouter.use(requireAdmin);

const ctxOf = (user: SessionUser) => ({
  userId: user.id,
  role: "admin" as const,
  clientId: null,
});

async function writeAudit(
  q: (sql: string, params?: unknown[]) => Promise<unknown[]>,
  user: SessionUser,
  input: {
    action: string;
    entityType: string;
    entityId?: string | null;
    clientId?: string | null;
    changes?: unknown;
  },
) {
  await q(
    `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      user.id,
      user.email,
      input.action,
      input.entityType,
      input.entityId ?? null,
      input.clientId ?? null,
      JSON.stringify(input.changes ?? {}),
    ],
  );
}

/* ------------------------------- dashboard ------------------------------- */

adminRouter.get("/overview", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const { start, prev, next } = monthRange();
      const [kpi] = await q<Record<string, string>>(
        `SELECT
          (SELECT count(*) FROM clients WHERE status IN ('active','trial')) AS active_clients,
          (SELECT count(*) FROM clients) AS total_clients,
          (SELECT count(*) FROM assistants WHERE status = 'active') AS active_assistants,
          (SELECT count(*) FROM assistants) AS total_assistants,
          (SELECT count(*) FROM assistants WHERE status = 'error') AS error_assistants,
          (SELECT count(*) FROM calls WHERE started_at >= $1 AND started_at < $3) AS calls_now,
          (SELECT count(*) FROM calls WHERE started_at >= $2 AND started_at < $1) AS calls_prev,
          (SELECT coalesce(sum(duration_seconds),0) FROM calls WHERE started_at >= $1 AND started_at < $3) AS seconds_now,
          (SELECT coalesce(sum(amount_czk),0) FROM usage_events WHERE occurred_at >= $1 AND occurred_at < $3) AS usage_now,
          (SELECT coalesce(sum(amount_czk),0) FROM usage_events WHERE occurred_at >= $2 AND occurred_at < $1) AS usage_prev,
          (SELECT coalesce(sum(cost_czk),0) FROM usage_events WHERE occurred_at >= $1 AND occurred_at < $3) AS variable_cost,
          (SELECT coalesce(sum(amount_czk),0) FROM invoices WHERE issued_at >= $1 AND issued_at < $3 AND status <> 'void') AS invoiced_now,
          (SELECT coalesce(sum(amount_czk),0) FROM payments WHERE paid_at >= $1 AND paid_at < $3) AS paid_now,
          (SELECT coalesce(sum(monthly_fee_czk),0) FROM clients WHERE status = 'active' AND billing_model = 'subscription') AS mrr,
          (SELECT coalesce(sum(amount_czk),0) FROM invoices WHERE status IN ('due','overdue')) AS outstanding,
          (SELECT count(*) FROM invoices WHERE status IN ('due','overdue')) AS outstanding_count,
          (SELECT coalesce(sum(amount_czk),0) FROM operating_costs WHERE period_month >= $1::date AND period_month < $3::date) AS fixed_cost
        `,
        [start, prev, next],
      );

      const minutesNow = num(kpi.seconds_now) / 60;
      const revenue = num(kpi.mrr) + num(kpi.usage_now);
      const cost = num(kpi.fixed_cost) + num(kpi.variable_cost);

      const series = await monthlySeries(q, { months: 6 });

      const nearLimit = await q(
        `SELECT c.id, c.company_name, l.service, l.included_quantity AS limit_qty, l.unit,
                coalesce((SELECT sum(u.quantity) FROM usage_events u
                  WHERE u.client_id = c.id AND u.service = l.service AND u.occurred_at >= $1),0) AS used
           FROM usage_limits l
           JOIN clients c ON c.id = l.client_id
          WHERE c.status <> 'ended'
          ORDER BY (coalesce((SELECT sum(u.quantity) FROM usage_events u
                    WHERE u.client_id = c.id AND u.service = l.service AND u.occurred_at >= $1),0)
                    / nullif(l.included_quantity,0)) DESC NULLS LAST
          LIMIT 5`,
        [start],
      );

      const alerts = await q(
        `SELECT * FROM notifications WHERE audience = 'admin' AND read_at IS NULL
          ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC
          LIMIT 6`,
      );

      const clients = await q(
        `SELECT c.id, c.company_name, c.status, c.billing_model, c.monthly_fee_czk,
                (SELECT count(*) FROM assistants a WHERE a.client_id = c.id AND a.status = 'active') AS assistants,
                coalesce((SELECT sum(u.quantity) FROM usage_events u
                  WHERE u.client_id = c.id AND u.service = 'vapi' AND u.occurred_at >= $1),0) AS minutes,
                coalesce((SELECT sum(u.amount_czk) FROM usage_events u
                  WHERE u.client_id = c.id AND u.occurred_at >= $1),0) AS usage_czk,
                coalesce((SELECT sum(i.amount_czk) FROM invoices i
                  WHERE i.client_id = c.id AND i.status IN ('due','overdue')),0) AS outstanding
           FROM clients c
          ORDER BY usage_czk DESC`,
        [start],
      );

      return {
        kpis: {
          activeClients: num(kpi.active_clients),
          totalClients: num(kpi.total_clients),
          activeAssistants: num(kpi.active_assistants),
          totalAssistants: num(kpi.total_assistants),
          errorAssistants: num(kpi.error_assistants),
          callsNow: num(kpi.calls_now),
          callsPrev: num(kpi.calls_prev),
          minutesNow: Math.round(minutesNow),
          usageNow: Math.round(num(kpi.usage_now)),
          usagePrev: Math.round(num(kpi.usage_prev)),
          invoicedNow: Math.round(num(kpi.invoiced_now)),
          paidNow: Math.round(num(kpi.paid_now)),
          mrr: Math.round(num(kpi.mrr)),
          outstanding: Math.round(num(kpi.outstanding)),
          outstandingCount: num(kpi.outstanding_count),
          costs: Math.round(cost),
          revenue: Math.round(revenue),
          margin: Math.round(revenue - cost),
          marginPct: revenue > 0 ? Math.round(((revenue - cost) / revenue) * 100) : 0,
        },
        series,
        nearLimit: nearLimit.map((r) => ({
          clientId: r.id,
          companyName: r.company_name,
          service: r.service,
          used: Math.round(num(r.used) * 10) / 10,
          limit: num(r.limit_qty),
          unit: r.unit,
          pct: pct(num(r.used), num(r.limit_qty)),
        })),
        alerts,
        clients: clients.map((c) => ({
          ...c,
          minutes: Math.round(num(c.minutes)),
          usage_czk: Math.round(num(c.usage_czk)),
          outstanding: Math.round(num(c.outstanding)),
        })),
      };
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/* -------------------------------- clients -------------------------------- */

adminRouter.get("/clients", async (req, res, next) => {
  try {
    const { start } = monthRange();
    const period = String(req.query.period ?? "");
    const status = String(req.query.status ?? "all");
    const search = String(req.query.q ?? "").trim();
    const includeArchived = req.query.archived === "true";
    const sort = String(req.query.sort ?? "name");

    const clients = await withTenant(ctxOf(req.user!), async (q) => {
      const rows = await q<Record<string, unknown>>(
        `SELECT c.*,
          (SELECT count(*) FROM assistants a WHERE a.client_id = c.id) AS assistant_count,
          (SELECT count(*) FROM assistants a WHERE a.client_id = c.id AND a.status = 'active') AS active_assistants,
          (SELECT count(*) FROM assistants a WHERE a.client_id = c.id AND a.status = 'paused' AND a.budget_paused) AS budget_paused_assistants,
          coalesce((SELECT sum(u.quantity) FROM usage_events u WHERE u.client_id = c.id AND u.service = 'vapi' AND u.occurred_at >= $1),0) AS minutes,
          coalesce((SELECT sum(u.amount_czk) FROM usage_events u WHERE u.client_id = c.id AND u.occurred_at >= $1),0) AS usage_czk,
          coalesce((SELECT sum(i.amount_czk) FROM invoices i WHERE i.client_id = c.id AND i.status IN ('due','overdue')),0) AS outstanding,
          (SELECT sum(l.included_quantity) FROM usage_limits l WHERE l.client_id = c.id AND l.service = 'vapi') AS minute_limit
         FROM clients c
         ORDER BY c.company_name`,
        [start],
      );

      const budget = await q<{
        client_id: string;
        monthly_budget_czk: string;
        post_budget_enabled: boolean;
        used_budget_czk: string;
        post_budget_czk: string;
      }>(`SELECT * FROM client_budget_status`);

      const byClient = new Map(budget.map((b) => [b.client_id, b]));
      return rows.map((c): Record<string, unknown> => {
        const b = byClient.get(String(c.id));
        const budgetCzk = num(b?.monthly_budget_czk ?? c.monthly_budget_czk);
        const usedCzk = num(b?.used_budget_czk);
        return {
          ...c,
          monthly_budget_czk: budgetCzk,
          post_budget_enabled: Boolean(b?.post_budget_enabled ?? c.post_budget_enabled),
          budget_used_czk: fromCents(toCents(usedCzk)),
          budget_remaining_czk: budgetCzk <= 0 ? null : fromCents(Math.max(0, toCents(budgetCzk) - toCents(usedCzk))),
          budget_percent: budgetCzk <= 0 ? 0 : Math.round((usedCzk / budgetCzk) * 1000) / 10,
          post_budget_czk: Math.round(num(b?.post_budget_czk)),
        };
      });
    });

    // Filtrování a řazení v JS je pro stovky klientů dostačující a drží SQL čitelné.
    const needle = search.toLowerCase();
    const filtered = clients
      .filter((c) => (includeArchived ? true : !c.archived_at))
      .filter((c) => (status === "all" ? true : status === "archived" ? Boolean(c.archived_at) : c.status === status && !c.archived_at))
      .filter((c) =>
        !needle ||
        [c.company_name, c.contact_name, c.email, c.ico].some((v) => String(v ?? "").toLowerCase().includes(needle)),
      );

    const sorters: Record<string, (a: typeof filtered[number], b: typeof filtered[number]) => number> = {
      name: (a, b) => String(a.company_name).localeCompare(String(b.company_name), "cs"),
      usage: (a, b) => Number(b.budget_used_czk) - Number(a.budget_used_czk),
      budget: (a, b) => Number(b.monthly_budget_czk) - Number(a.monthly_budget_czk),
      percent: (a, b) => Number(b.budget_percent) - Number(a.budget_percent),
    };
    filtered.sort(sorters[sort] ?? sorters.name);

    res.json({
      clients: filtered.map((c) => ({
        ...c,
        minutes: Math.round(num(c.minutes) * 10) / 10,
        usage_czk: Math.round(num(c.usage_czk)),
        outstanding: Math.round(num(c.outstanding)),
        limitPct: pct(num(c.minutes), num(c.minute_limit)),
      })),
      period: period || (await withTenant(ctxOf(req.user!), (q) => currentPeriod(q))),
    });
  } catch (error) {
    next(error);
  }
});

/** Sazba: kladné číslo s haléři, horní mez chrání proti překlepu. */
const rateValue = z
  .number({ error: "Sazba musí být číslo." })
  .finite("Sazba musí být číslo.")
  .min(0, "Sazba nesmí být záporná.")
  .max(10_000, "Sazba je nepřiměřeně vysoká (max. 10 000 Kč).");

const rateOverrides = z
  .object(
    Object.fromEntries(RATE_SERVICES.map((service) => [service, rateValue.optional()])) as Record<
      RateService,
      z.ZodOptional<typeof rateValue>
    >,
  )
  .partial()
  .strict();

const createClientSchema = z.object({
  company_name: z.string().trim().min(2).max(160),
  contact_name: z.string().trim().min(2).max(120),
  email: z.email().max(160),
  phone: z.string().trim().min(5).max(40),
  ico: z.string().trim().regex(/^\d{6,8}$/, "IČO musí mít 6–8 číslic"),
  dic: z.string().trim().max(20).optional(),
  street: z.string().trim().min(2).max(120),
  city: z.string().trim().min(2).max(80),
  zip: z.string().trim().min(4).max(10),
  billing_model: z.enum(["subscription", "prepaid"]).default("subscription"),
  monthly_fee_czk: z.number().min(0).max(1_000_000).default(0),
  included_minutes: z.number().int().min(0).max(1_000_000).default(0),
  overage_rate_czk: z.number().min(0).max(1000).default(0),
  credit_balance_czk: z.number().min(0).max(10_000_000).default(0),
  password: z.string().min(10, "Heslo klienta musí mít alespoň 10 znaků").max(200),
  status: z.enum(["trial", "active"]).default("active"),
  // Rozpočet: vynechané pole = převzít globální výchozí hodnotu.
  monthly_budget_czk: z
    .number({ error: "Rozpočet musí být číslo." })
    .finite("Rozpočet musí být číslo.")
    .min(0, "Rozpočet nesmí být záporný.")
    .max(10_000_000, "Rozpočet je nepřiměřeně vysoký (max. 10 000 000 Kč).")
    .refine((value) => Math.round(value * 100) === Number((value * 100).toFixed(4)), "Rozpočet má nejvýše 2 desetinná místa.")
    .optional(),
  post_budget_enabled: z.boolean({ error: "Režim po rozpočtu musí být zapnuto/vypnuto." }).optional(),
  // Sazby nad rozpočet zadané jen pro tohoto klienta.
  rates: rateOverrides.optional(),
  /**
   * Volitelný první asistent – zakládá se ve stejné transakci jako klient.
   * Bez toho by vznikla možnost „klient existuje, asistent se nedoplnil“,
   * což je přesně ten napůl hotový stav, kterému se chceme vyhnout.
   */
  assistant: z
    .object({
      name: z.string().trim().min(2, "Název asistenta je povinný.").max(120),
      phone_number: z.string().trim().min(5, "Telefonní číslo je povinné.").max(40),
      external_id: z
        .string({ error: "Vapi Assistant ID je povinné." })
        .trim()
        .min(3, "Vapi Assistant ID je povinné.")
        .max(200),
      phone_number_id: z.string().trim().max(200).optional(),
      dashboard_url: z
        .string()
        .trim()
        .max(500)
        .refine((v) => v === "" || /^https:\/\//i.test(v), "URL musí začínat https://")
        .optional(),
    })
    .optional(),
});

/**
 * Vytvoření klienta včetně rozpočtu.
 *
 * Pořadí kroků je záměrné:
 *   1. validace všech polí (každé zvlášť, s vlastní chybou),
 *   2. doplnění globálních výchozích hodnot tam, kde je administrátor nevyplnil,
 *   3. jedna transakce: klient → přihlašovací účet → rozpočet a sazby.
 *
 * Kdyby cokoliv selhalo, nezůstane klient bez účtu ani účet bez klienta.
 * Rozpočet se nikdy neukládá „napůl“ – sazby se kopírují ve stejné transakci.
 */
adminRouter.post("/clients", async (req, res, next) => {
  try {
    const parsed = createClientSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      res.status(400).json({
        error: issue?.message ?? "Zkontrolujte vyplněné údaje.",
        field: issue?.path.join(".") || null,
        issues: z.treeifyError(parsed.error),
      });
      return;
    }
    const input = parsed.data;
    const email = input.email.toLowerCase();

    // Výchozí hodnoty se čtou před transakcí, aby se v ní už jen zapisovalo.
    const defaults = await withTenant(ctxOf(req.user!), (q) => budgetDefaults(q));
    const budgetCzk = input.monthly_budget_czk ?? defaults.monthlyBudgetCzk;
    const postBudgetEnabled = input.post_budget_enabled ?? defaults.postBudgetEnabled;
    const inherited = {
      monthlyBudgetCzk: input.monthly_budget_czk === undefined,
      postBudgetEnabled: input.post_budget_enabled === undefined,
      // Služby, u kterých klient nedostal vlastní sazbu → převezme globální.
      rates: RATE_SERVICES.filter((service) => input.rates?.[service] === undefined),
    };

    const taken = await authPool.query(`SELECT 1 FROM users WHERE lower(email) = $1`, [email]);
    if (taken.rowCount) {
      res.status(409).json({ error: "Účet s tímto e-mailem už existuje." });
      return;
    }

    // Duplicitní Vapi ID kontrolujeme před transakcí, aby chyba byla srozumitelná
    // (konflikt uvnitř transakce by skončil obecnou 500).
    if (input.assistant) {
      const existing = await authPool.query<{ client_id: string }>(
        `SELECT client_id FROM assistants WHERE external_id = $1`,
        [input.assistant.external_id],
      );
      if (existing.rowCount) {
        res.status(409).json({
          error: "Tento Vapi Assistant ID už je v rBoardu vedený.",
          code: "assistant_exists",
        });
        return;
      }
    }

    const passwordHash = await hashPassword(input.password);

    const created = await withAuthTransaction(async (q) => {
      const clientRows = await q<{ id: string; company_name: string }>(
        `INSERT INTO clients (company_name, contact_name, email, phone, ico, dic, street, city, zip,
           status, billing_model, monthly_fee_czk, included_minutes, overage_rate_czk, credit_balance_czk,
           monthly_budget_czk, post_budget_enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id, company_name`,
        [
          input.company_name, input.contact_name, email, input.phone, input.ico, input.dic ?? null,
          input.street, input.city, input.zip, input.status, input.billing_model,
          input.monthly_fee_czk, input.included_minutes, input.overage_rate_czk, input.credit_balance_czk,
          budgetCzk, postBudgetEnabled,
        ],
      );
      const client = clientRows[0];

      // Rozpočtová konfigurace: sazby se zkopírují (snapshot), takže pozdější
      // změna globálního sazebníku nezmění cenu tohoto klienta.
      await applyClientBudgetSetup(q, client.id, {
        monthlyBudgetCzk: budgetCzk,
        postBudgetEnabled,
        rates: input.rates as Partial<Record<RateService, number>> | undefined,
      });

      await q(
        `INSERT INTO users (email, password_hash, name, role, client_id) VALUES ($1,$2,$3,'client',$4)`,
        [email, passwordHash, input.contact_name, client.id],
      );

      // První asistent ve stejné transakci: buď vznikne klient i s ním, nebo nic.
      let assistant: Record<string, unknown> | null = null;
      if (input.assistant) {
        const rows = await q<Record<string, unknown>>(
          `INSERT INTO assistants
             (client_id, name, provider, external_id, phone_number, phone_number_id,
              status, dashboard_url)
           VALUES ($1,$2,'vapi',$3,$4,$5,'active',$6)
           RETURNING *`,
          [
            client.id,
            input.assistant.name,
            input.assistant.external_id,
            input.assistant.phone_number,
            input.assistant.phone_number_id || null,
            input.assistant.dashboard_url ? input.assistant.dashboard_url : null,
          ],
        );
        assistant = rows[0];
        await initializeRemoteState(q, {
          assistantId: String(assistant.id),
          status: "active",
          phoneNumberId: input.assistant.phone_number_id,
        });
      }

      await q(
        `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
         VALUES ($1,$2,'client.created','client',$3,$3,$4)`,
        [
          req.user!.id,
          req.user!.email,
          client.id,
          JSON.stringify({
            company_name: input.company_name,
            email,
            billing_model: input.billing_model,
            budget: {
              monthly_budget_czk: budgetCzk,
              post_budget_enabled: postBudgetEnabled,
              inherited,
              overrides: input.rates ?? {},
            },
          }),
        ],
      );

      return { client, assistant };
    });

    res.status(201).json({
      client: created.client,
      assistant: created.assistant,
      budget: await withTenant(ctxOf(req.user!), (q) => budgetProfile(q, created.client.id)),
      inherited,
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/clients/:id", async (req, res, next) => {
  try {
    const id = req.params.id;
    const { start } = monthRange();
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one(q, `SELECT * FROM clients WHERE id = $1`, [id]);
      if (!client) return null;

      const [assistants, services, limits, invoices, payments, audit, callsByDay] = await Promise.all([
        q(
          `SELECT a.*, r.desired_status, r.applied_status, r.sync_status,
                  r.last_error AS sync_error, r.attempts AS sync_attempts, r.verified_at
             FROM assistants a
             LEFT JOIN assistant_remote_status r ON r.assistant_id = a.id
            WHERE a.client_id = $1 ORDER BY a.created_at`,
          [id],
        ),
        q(`SELECT * FROM client_services WHERE client_id = $1 ORDER BY activated_at`, [id]),
        q(
          `SELECT l.*, coalesce((SELECT sum(u.quantity) FROM usage_events u
              WHERE u.client_id = l.client_id AND u.service = l.service AND u.occurred_at >= $2),0) AS used,
             coalesce((SELECT sum(u.amount_czk) FROM usage_events u
              WHERE u.client_id = l.client_id AND u.service = l.service AND u.occurred_at >= $2),0) AS amount
             FROM usage_limits l WHERE l.client_id = $1 ORDER BY l.service`,
          [id, start],
        ),
        q(`SELECT * FROM invoices WHERE client_id = $1 ORDER BY issued_at DESC LIMIT 24`, [id]),
        q(`SELECT * FROM payments WHERE client_id = $1 ORDER BY paid_at DESC LIMIT 24`, [id]),
        q(
          `SELECT a.*, u.name AS actor_name FROM audit_log a
            LEFT JOIN users u ON u.id = a.actor_user_id
            WHERE a.client_id = $1 ORDER BY a.created_at DESC LIMIT 20`,
          [id],
        ),
        q(
          `SELECT to_char(started_at, 'YYYY-MM-DD') AS day, count(*) AS calls,
                  coalesce(sum(duration_seconds),0) AS seconds
             FROM calls WHERE client_id = $1 AND started_at >= now() - interval '30 days'
            GROUP BY 1 ORDER BY 1`,
          [id],
        ),
      ]);

      const usage = await q(
        `SELECT service, unit, sum(quantity) AS quantity, sum(amount_czk) AS amount, sum(cost_czk) AS cost
           FROM usage_events WHERE client_id = $1 AND occurred_at >= $2
          GROUP BY service, unit ORDER BY amount DESC`,
        [id, start],
      );
      const monthlyUsage = await q(
        `SELECT service, coalesce(sum(amount_czk),0) AS amount, coalesce(sum(cost_czk),0) AS cost
           FROM usage_events WHERE client_id = $1 AND occurred_at >= $2 GROUP BY service`,
        [id, start],
      );
      const series = await monthlySeries(q, { clientId: id, months: 6 });
      const budget = await budgetProfile(q, id);
      // Sazby platné pro tohoto klienta + globální výchozí hodnoty, aby UI
      // mohlo rozlišit „převzato“ a „vlastní přepis“.
      const rates = await clientRates(q, id);
      const defaults = await budgetDefaults(q);
      const limitValues = await q<{ monthly_budget_czk: string; post_budget_enabled: boolean }>(
        `SELECT monthly_budget_czk, post_budget_enabled FROM clients WHERE id = $1`,
        [id],
      );
      // Historie po měsících – rozpočet vs. nad rozpočet odděleně.
      const budgetHistory = await q<Record<string, unknown>>(
        `SELECT budget_period AS period,
                coalesce(sum(budget_amount_czk),0) AS budget_czk,
                coalesce(sum(post_budget_amount_czk),0) AS post_budget_czk,
                coalesce(sum(amount_czk),0) AS total_czk,
                count(*) AS events
           FROM usage_events
          WHERE client_id = $1 AND budget_period IS NOT NULL
          GROUP BY budget_period
          ORDER BY budget_period DESC
          LIMIT 12`,
        [id],
      );
      const recentBillable = await q<Record<string, unknown>>(
        `SELECT u.id, u.service, u.event_type, u.quantity, u.unit, u.occurred_at,
                u.budget_amount_czk, u.post_budget_amount_czk, u.external_id, u.data_origin
           FROM usage_events u
          WHERE u.client_id = $1
          ORDER BY u.occurred_at DESC
          LIMIT 25`,
        [id],
      );
      const costNow = monthlyUsage.reduce((sum, r) => sum + num(r.cost), 0);
      const usageNow = monthlyUsage.reduce((sum, r) => sum + num(r.amount), 0);
      const fixedRevenue = client.status === "active" && client.billing_model === "subscription" ? num(client.monthly_fee_czk) : 0;
      const outstanding = invoices
        .filter((i) => i.status === "due" || i.status === "overdue")
        .reduce((sum, i) => sum + num(i.amount_czk), 0);

      return {
        client,
        assistants,
        services,
        limits: limits.map((l) => ({
          ...l,
          used: Math.round(num(l.used) * 10) / 10,
          amount: Math.round(num(l.amount)),
          pct: pct(num(l.used), num(l.included_quantity)),
        })),
        usage: usage.map((u) => ({
          ...u,
          quantity: Math.round(num(u.quantity) * 10) / 10,
          amount: Math.round(num(u.amount)),
          cost: Math.round(num(u.cost)),
        })),
        invoices,
        payments,
        audit,
        series,
        callsByDay: callsByDay.map((d) => ({ ...d, calls: num(d.calls), minutes: Math.round((num(d.seconds) / 60) * 10) / 10 })),
        budget,
        rates,
        defaults,
        budgetConfig: {
          monthlyBudgetCzk: num(limitValues[0]?.monthly_budget_czk),
          postBudgetEnabled: Boolean(limitValues[0]?.post_budget_enabled),
          // Hodnota je „převzatá“, pokud se shoduje s globálním výchozím nastavením.
          budgetInherited: num(limitValues[0]?.monthly_budget_czk) === defaults.monthlyBudgetCzk,
          postBudgetInherited: Boolean(limitValues[0]?.post_budget_enabled) === defaults.postBudgetEnabled,
        },
        budgetHistory: budgetHistory.map((row) => ({
          period: String(row.period),
          budgetCzk: Math.round(num(row.budget_czk)),
          postBudgetCzk: Math.round(num(row.post_budget_czk)),
          totalCzk: Math.round(num(row.total_czk)),
          events: num(row.events),
        })),
        recentBillable: recentBillable.map((row) => ({
          ...row,
          budgetCzk: Math.round(num(row.budget_amount_czk) * 100) / 100,
          postBudgetCzk: Math.round(num(row.post_budget_amount_czk) * 100) / 100,
        })),
        finance: {
          revenueNow: Math.round(fixedRevenue + usageNow),
          usageNow: Math.round(usageNow),
          costNow: Math.round(costNow),
          marginNow: Math.round(fixedRevenue + usageNow - costNow),
          outstanding: Math.round(outstanding),
          paidTotal: Math.round(payments.reduce((s, p) => s + num(p.amount_czk), 0)),
        },
      };
    });
    if (!data) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json(data);
  } catch (error) {
    next(error);
  }
});

const clientPatchSchema = z.object({
  company_name: z.string().trim().min(2).max(160).optional(),
  contact_name: z.string().trim().min(2).max(120).optional(),
  email: z.email().max(160).optional(),
  phone: z.string().trim().min(5).max(40).optional(),
  ico: z.string().trim().regex(/^\d{6,8}$/, "IČO musí mít 6–8 číslic").optional(),
  dic: z.string().trim().max(20).nullable().optional(),
  street: z.string().trim().min(2).max(120).optional(),
  city: z.string().trim().min(2).max(80).optional(),
  zip: z.string().trim().min(4).max(10).optional(),
  status: z.enum(["trial", "active", "paused", "ended"]).optional(),
  billing_model: z.enum(["subscription", "prepaid"]).optional(),
  monthly_fee_czk: z.number().min(0).max(1_000_000).optional(),
  included_minutes: z.number().int().min(0).max(1_000_000).optional(),
  overage_rate_czk: z.number().min(0).max(1000).optional(),
  credit_balance_czk: z.number().min(0).max(10_000_000).optional(),
  credit_threshold_pct: z.number().int().min(0).max(100).optional(),
  notes: z.string().max(2000).nullable().optional(),
});
const ALLOWED_COLUMNS = new Set(Object.keys(clientPatchSchema.shape));

adminRouter.patch("/clients/:id", async (req, res, next) => {
  try {
    const parsed = clientPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Zkontrolujte vyplněné údaje.", issues: z.treeifyError(parsed.error) });
      return;
    }
    const patch = parsed.data;
    const entries = Object.entries(patch).filter(([key]) => ALLOWED_COLUMNS.has(key));
    if (!entries.length) {
      res.status(400).json({ error: "Nebyla odeslána žádná změna." });
      return;
    }

    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const before = await one(q, `SELECT * FROM clients WHERE id = $1`, [req.params.id]);
      if (!before) return null;
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const [key, value] of entries) {
        if (String(before[key] ?? "") !== String(value ?? "")) changes[key] = { from: before[key], to: value };
      }
      if (!Object.keys(changes).length) return { client: before, changed: false };

      const columns = entries.map(([key], i) => `"${key}" = $${i + 2}`);
      const values = entries.map(([, value]) => value);
      const [updated] = await q(`UPDATE clients SET ${columns.join(", ")} WHERE id = $1 RETURNING *`, [req.params.id, ...values]);
      await writeAudit(q, req.user!, {
        action: "client.updated",
        entityType: "client",
        entityId: req.params.id,
        clientId: req.params.id,
        changes,
      });
      if (changes.status) {
        await q(`INSERT INTO notifications (audience, client_id, type, severity, title, body, link)
                 VALUES ('client',$1,'service','info','Změna stavu služby',$2,'/portal/nastaveni')`, [
          req.params.id,
          `Stav vaší spolupráce byl změněn na „${String(patch.status)}“.`,
        ]);
      }
      return { client: updated, changed: true };
    });

    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/* ------------------------------ archive / delete ------------------------------ */

adminRouter.post("/clients/:id/archive", async (req, res, next) => {
  try {
    const archive = req.body?.archived !== false;
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const before = await one(q, `SELECT id, company_name, archived_at FROM clients WHERE id = $1`, [req.params.id]);
      if (!before) return null;
      const [updated] = await q(
        `UPDATE clients SET archived_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1 RETURNING *`,
        [req.params.id, archive],
      );
      // Archivační klient nesmí mít běžící asistenty – pozastavíme je.
      if (archive) {
        await q(`UPDATE assistants SET status = 'paused' WHERE client_id = $1 AND status = 'active'`, [req.params.id]);
      }
      await writeAudit(q, req.user!, {
        action: archive ? "client.archived" : "client.unarchived",
        entityType: "client",
        entityId: req.params.id,
        clientId: req.params.id,
        changes: { company_name: before.company_name },
      });
      return updated;
    });
    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json({ client: result });
  } catch (error) {
    next(error);
  }
});

adminRouter.delete("/clients/:id", async (req, res, next) => {
  try {
    // Smazání je nevratné a bere s sebou historii. Povolíme ho jen prázdnému
    // klientovi bez usage událostí a faktur; jinak je správná cesta archivace.
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const before = await one<{
        id: string;
        company_name: string;
        usage_events: string;
        invoices: string;
        calls: string;
      }>(
        q,
        `SELECT c.id, c.company_name,
                (SELECT count(*) FROM usage_events u WHERE u.client_id = c.id) AS usage_events,
                (SELECT count(*) FROM invoices i WHERE i.client_id = c.id) AS invoices,
                (SELECT count(*) FROM calls ca WHERE ca.client_id = c.id) AS calls
           FROM clients c WHERE c.id = $1`,
        [req.params.id],
      );
      if (!before) return { missing: true as const };
      const history = num(before.usage_events) + num(before.invoices) + num(before.calls);
      if (history > 0) {
        return { blocked: true as const, history };
      }
      // Bez historie jde skutečně smazat (kaskáda smaže jen vazby).
      await writeAudit(q, req.user!, {
        action: "client.deleted",
        entityType: "client",
        entityId: req.params.id,
        changes: { company_name: before.company_name },
      });
      await q(`DELETE FROM clients WHERE id = $1`, [req.params.id]);
      return { deleted: true as const };
    });
    if ("missing" in result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    if ("blocked" in result) {
      res.status(409).json({
        error: "Klient má historii (spotřeba, faktury nebo hovory). Použijte archivaci.",
        history: result.history,
      });
      return;
    }
    // Klientský přihlašovací účet zůstat nesmí – patří ke smazanému klientovi.
    await authPool.query(`DELETE FROM users WHERE client_id = $1 AND role = 'client'`, [req.params.id]);
    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});

/* --------------------------------- rozpočet --------------------------------- */

const budgetSchema = z.object({
  monthly_budget_czk: z.number().min(0).max(10_000_000).optional(),
  post_budget_enabled: z.boolean().optional(),
  // Volitelně i sazby, aby šlo jedním požadavkem uložit celou konfiguraci.
  rates: rateOverrides.optional(),
});

/**
 * Výchozí nastavení pro formulář nového klienta: globální rozpočet, režim
 * a výchozí sazebník. UI z toho předvyplní formulář a označí hodnoty jako
 * „převzato z výchozího nastavení“.
 */
adminRouter.get("/budget-defaults", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const defaults = await budgetDefaults(q);
      const rates = await defaultRates(q);
      return { defaults, rates };
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/** Změna globálního výchozího rozpočtu. Nemění existující klienty. */
adminRouter.patch("/budget-defaults", async (req, res, next) => {
  try {
    const parsed = z
      .object({
        monthly_budget_czk: z.number().min(0).max(10_000_000),
        post_budget_enabled: z.boolean(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatné výchozí nastavení rozpočtu." });
      return;
    }
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const saved = await saveBudgetDefaults(q, {
        monthlyBudgetCzk: parsed.data.monthly_budget_czk,
        postBudgetEnabled: parsed.data.post_budget_enabled,
      });
      await writeAudit(q, req.user!, {
        action: "budget.defaults_updated",
        entityType: "app_meta",
        changes: { defaults: saved },
      });
      return { defaults: saved, rates: await defaultRates(q) };
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/** Sazby platné pro konkrétního klienta (vlastní i převzaté). */
adminRouter.get("/clients/:id/rates", async (req, res, next) => {
  try {
    const rates = await withTenant(ctxOf(req.user!), (q) => clientRates(q, req.params.id));
    res.json({ rates });
  } catch (error) {
    next(error);
  }
});

/** Přepsání sazeb jednoho klienta. Ostatní klienti se nemění. */
adminRouter.patch("/clients/:id/rates", async (req, res, next) => {
  try {
    const parsed = z.object({ rates: rateOverrides }).safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      res.status(400).json({ error: issue?.message ?? "Neplatné sazby.", field: issue?.path.join(".") ?? null });
      return;
    }
    const values = parsed.data.rates;
    if (!Object.keys(values).length) {
      res.status(400).json({ error: "Nebyla odeslána žádná sazba." });
      return;
    }
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one<{ id: string }>(q, `SELECT id FROM clients WHERE id = $1`, [req.params.id]);
      if (!client) return null;
      await setClientRates(q, req.params.id, values as Partial<Record<RateService, number>>);
      await writeAudit(q, req.user!, {
        action: "budget.client_rates_updated",
        entityType: "client",
        entityId: req.params.id,
        clientId: req.params.id,
        changes: { rates: values },
      });
      return clientRates(q, req.params.id);
    });
    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json({ rates: result });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch("/clients/:id/budget", async (req, res, next) => {
  try {
    const parsed = budgetSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatné nastavení rozpočtu." });
      return;
    }
    if (parsed.data.monthly_budget_czk === undefined && parsed.data.post_budget_enabled === undefined) {
      res.status(400).json({ error: "Nebyla odeslána žádná změna." });
      return;
    }

    if (parsed.data.rates && Object.keys(parsed.data.rates).length) {
      await withTenant(ctxOf(req.user!), async (q) =>
        setClientRates(q, req.params.id, parsed.data.rates as Partial<Record<RateService, number>>),
      );
    }

    const result = await setBudget(ctxOf(req.user!), req.params.id, {
      monthlyBudgetCzk: parsed.data.monthly_budget_czk,
      postBudgetEnabled: parsed.data.post_budget_enabled,
    });
    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }

    await withTenant(ctxOf(req.user!), (q) =>
      writeAudit(q, req.user!, {
        action: "budget.updated",
        entityType: "client",
        entityId: req.params.id,
        clientId: req.params.id,
        changes: { from: result.before, to: result.after, period: result.period },
      }),
    );

    res.json({
      budget: await withTenant(ctxOf(req.user!), (q) => budgetProfile(q, req.params.id)),
      paused: result.paused,
      changed: result.before.monthlyBudgetCzk !== result.after.monthlyBudgetCzk ||
        result.before.postBudgetEnabled !== result.after.postBudgetEnabled,
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/budget-rates", async (_req, res, next) => {
  try {
    const rates = await withTenant(ctxOf(_req.user!), (q) =>
      q(`SELECT service, unit, rate_czk, updated_at FROM budget_rates WHERE is_default = true ORDER BY service`),
    );
    res.json({ rates });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch("/budget-rates", async (req, res, next) => {
  try {
    const parsed = z
      .object({
        rates: z
          .array(
            z.object({
              service: z.enum(RATE_SERVICES),
              rate_czk: z.number().min(0).max(10_000),
            }),
          )
          .min(1),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      res.status(400).json({ error: issue?.message ?? "Neplatné sazby.", field: issue?.path.join(".") ?? null });
      return;
    }
    // Zápis sazebníku musí jít servisní rolí: rboard_app má na budget_rates
    // jen SELECT, protože sazby jsou globální nastavení, ne klientská data.
    //
    // `WHERE is_default = true` je podstatné: tabulka obsahuje i neaktivní
    // řádky. Bez podmínky by změna globální sazby přepsala i dřívější ceny,
    // které měly zůstat klientům zmrazené.
    const result = await withAuthTransaction(async (q) => {
      for (const rate of parsed.data.rates) {
        await q(
          `UPDATE budget_rates SET rate_czk = $2, updated_at = now()
            WHERE service = $1 AND is_default = true`,
          [rate.service, rate.rate_czk],
        );
      }
      return q(`SELECT service, unit, rate_czk, updated_at FROM budget_rates WHERE is_default = true ORDER BY service`);
    });
    if (!result.length) {
      res.status(409).json({ error: "Sazebník není založený – chybí výchozí sazby." });
      return;
    }

    await withTenant(ctxOf(req.user!), async (q) => {
      await writeAudit(q, req.user!, {
        action: "budget.rates_updated",
        entityType: "budget_rates",
        changes: { rates: parsed.data.rates },
      });
    });
    res.json({ rates: result });
  } catch (error) {
    next(error);
  }
});

adminRouter.post("/clients/:id/credit", async (req, res, next) => {
  try {
    const parsed = z
      .object({
        amount_czk: z.number().positive().max(100_000),
        note: z.string().trim().max(300).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Zadejte částku dobití větší než 0 Kč." });
      return;
    }
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one<{ id: string; credit_balance_czk: string; billing_model: string }>(
        q,
        `SELECT id, credit_balance_czk, billing_model FROM clients WHERE id = $1`,
        [req.params.id],
      );
      if (!client) return null;
      if (client.billing_model !== "prepaid") return { error: "Klient neúčtuje předplaceným kreditem." as const };
      const before = num(client.credit_balance_czk);
      const [updated] = await q(
        `UPDATE clients SET credit_balance_czk = credit_balance_czk + $2 WHERE id = $1
         RETURNING id, credit_balance_czk`,
        [req.params.id, parsed.data.amount_czk],
      );
      await q(
        `INSERT INTO payments (client_id, amount_czk, method, reference, paid_at)
         VALUES ($1,$2,'credit',$3,current_date)`,
        [req.params.id, parsed.data.amount_czk, parsed.data.note ?? "Dobití kreditu administrátorem"],
      );
      await writeLedger(q, {
        clientId: req.params.id,
        type: "credit_addition",
        amountCzk: parsed.data.amount_czk,
        idempotencyKey: `legacy-credit-${randomUUID()}`,
        metadata: { note: parsed.data.note ?? "", via: "admin.clients.credit" },
        createdBy: req.user!.id,
        source: "admin",
      });
      await writeAudit(q, req.user!, {
        action: "client.credit_topped_up",
        entityType: "client",
        entityId: req.params.id,
        clientId: req.params.id,
        changes: { amount_czk: parsed.data.amount_czk, balance_before: before, balance_after: num(updated.credit_balance_czk) },
      });
      return { balance: num(updated.credit_balance_czk) };
    });
    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    if ("error" in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/* ------------------------------- assistants ------------------------------- */

adminRouter.get("/assistants", async (req, res, next) => {
  try {
    const assistants = await withTenant(ctxOf(req.user!), (q) =>
      q(
        `SELECT a.*, c.company_name, c.status AS client_status,
          r.desired_status, r.applied_status, r.sync_status, r.last_error AS sync_error,
          r.attempts AS sync_attempts, r.verified_at, r.phone_number_id,
          coalesce((SELECT sum(u.quantity) FROM usage_events u
            WHERE u.assistant_id = a.id AND u.occurred_at >= date_trunc('month', now())),0) AS minutes
         FROM assistants a
         JOIN clients c ON c.id = a.client_id
         LEFT JOIN assistant_remote_status r ON r.assistant_id = a.id
         ORDER BY a.status = 'error' DESC, c.company_name, a.name`,
      ),
    );
    res.json({ assistants: assistants.map((a) => ({ ...a, minutes: Math.round(num(a.minutes)) })) });
  } catch (error) {
    next(error);
  }
});

/**
 * Založení asistenta u existujícího klienta.
 *
 * Záměrně jen zapisuje do rBoardu – asistenta ve Vapi nevytváří. Vytvoření
 * hlasového asistenta je konfigurace u poskytovatele (prompt, hlas, číslo);
 * rBoard by musel hádat parametry, a to by bylo „fake“ napojení. Administrátor
 * sem vloží skutečné Vapi ID, které už existuje.
 *
 * Ve stejné transakci se zakládá i `assistant_remote_state` s potvrzeným
 * stavem `active`, aby rozpočtové pozastavení mělo odkud vycházet. Bez toho
 * by první pozastavení nemělo potvrzený výchozí stav a UI by hlásilo
 * neznámý stav.
 */
adminRouter.post("/assistants", async (req, res, next) => {
  try {
    const assistantSchema = z.object({
      client_id: z.uuid(),
      name: z.string().trim().min(2, "Název asistenta je povinný.").max(120),
      phone_number: z.string().trim().min(5, "Telefonní číslo je povinné.").max(40),
      external_id: z
        .string({ error: "Vapi Assistant ID je povinné." })
        .trim()
        .min(3, "Vapi Assistant ID je povinné.")
        .max(200),
      // Volitelné: ID čísla ve Vapi. Bez něj se číslo hledá podle assistantId.
      phone_number_id: z.string().trim().max(200).optional(),
      dashboard_url: z
        .string()
        .trim()
        .max(500)
        .refine((v) => v === "" || /^https:\/\//i.test(v), "URL musí začínat https://")
        .optional(),
      status: z.enum(["active", "inactive", "paused", "provisioning"]).default("active"),
      data_origin: z.enum(["production", "mock"]).default("production"),
    });
    const parsed = assistantSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      res.status(400).json({
        error: issue?.message ?? "Zkontrolujte údaje asistenta.",
        field: issue?.path.join(".") || null,
        issues: z.treeifyError(parsed.error),
      });
      return;
    }
    const input = parsed.data;

    const created = await withTenant(ctxOf(req.user!), async (q) => {
      // Klienta ověřujeme v tomtéž RLS kontextu – cizí/neexistující ID skončí 404.
      const client = await one<{ id: string; company_name: string }>(
        q,
        `SELECT id, company_name FROM clients WHERE id = $1`,
        [input.client_id],
      );
      if (!client) return null;

      // Stejné Vapi ID nesmí být vedeno dvakrát: jinak by jedna událost
      // mohla patřit dvěma asistentům a historie by se rozpadla.
      const duplicate = await one<{ id: string; client_id: string }>(
        q,
        `SELECT id, client_id FROM assistants WHERE external_id = $1`,
        [input.external_id],
      );
      if (duplicate) return { conflict: duplicate.client_id === input.client_id ? "same_client" : "other_client" } as const;

      const rows = await q<Record<string, unknown>>(
        `INSERT INTO assistants
           (client_id, name, provider, external_id, phone_number, phone_number_id,
            status, dashboard_url, data_origin)
         VALUES ($1,$2,'vapi',$3,$4,$5,$6,$7,$8)
         RETURNING *`,
        [
          input.client_id,
          input.name,
          input.external_id,
          input.phone_number,
          input.phone_number_id || null,
          input.status,
          input.dashboard_url ? input.dashboard_url : null,
          input.data_origin,
        ],
      );
      const assistant = rows[0];

      // Výchozí vzdálený stav bez tvrzení o Vapi (verified_at zůstane NULL).
      await initializeRemoteState(q, {
        assistantId: String(assistant.id),
        status: input.status,
        phoneNumberId: input.phone_number_id,
      });

      await writeAudit(q, req.user!, {
        action: "assistant.created",
        entityType: "assistant",
        entityId: String(assistant.id),
        clientId: input.client_id,
        changes: {
          name: input.name,
          external_id: input.external_id,
          phone_number: input.phone_number,
          status: input.status,
          budget_pause_confirmed: false,
        },
      });

      return { assistant, client } as const;
    });

    if (!created) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    if ("conflict" in created) {
      res.status(409).json({
        error:
          created.conflict === "same_client"
            ? "Tento Vapi Assistant ID už je u klienta vedený."
            : "Tento Vapi Assistant ID už patří jinému klientovi.",
        code: "assistant_exists",
      });
      return;
    }
    res.status(201).json({ assistant: created.assistant });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/assistants/:id", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const assistant = await one(
        q,
        `SELECT a.*, c.company_name FROM assistants a JOIN clients c ON c.id = a.client_id WHERE a.id = $1`,
        [req.params.id],
      );
      if (!assistant) return null;
      const recentCalls = await q(
        `SELECT id, caller_number, started_at, duration_seconds, outcome, summary
           FROM calls WHERE assistant_id = $1 ORDER BY started_at DESC LIMIT 15`,
        [req.params.id],
      );
      const usage = await q(
        `SELECT service, sum(quantity) AS quantity, sum(amount_czk) AS amount
           FROM usage_events WHERE assistant_id = $1 AND occurred_at >= date_trunc('month', now())
          GROUP BY service`,
        [req.params.id],
      );
      return { assistant, recentCalls, usage };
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

adminRouter.patch("/assistants/:id", async (req, res, next) => {
  try {
    const parsed = z
      .object({
        status: z.enum(["active", "inactive", "paused", "error", "provisioning"]).optional(),
        name: z.string().trim().min(2).max(120).optional(),
        phone_number: z.string().trim().min(5).max(40).optional(),
        // Skutečné Vapi ID a URL zadává administrátor. Nikdy se negenerují.
        external_id: z.string().trim().min(3).max(200).optional(),
        dashboard_url: z
          .string()
          .trim()
          .max(500)
          .refine((v) => v === "" || /^https:\/\//i.test(v), "URL musí začínat https://")
          .transform((v) => (v === "" ? null : v))
          .optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatná změna asistenta.", issues: z.treeifyError(parsed.error) });
      return;
    }
    const entries = Object.entries(parsed.data);
    if (!entries.length) {
      res.status(400).json({ error: "Nebyla odeslána žádná změna." });
      return;
    }
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const before = await one(q, `SELECT * FROM assistants WHERE id = $1`, [req.params.id]);
      if (!before) return null;
      const columns = entries.map(([key], i) => `"${key}" = $${i + 2}`);
      const [updated] = await q(
        `UPDATE assistants SET ${columns.join(", ")} WHERE id = $1 RETURNING *`,
        [req.params.id, ...entries.map(([, v]) => v)],
      );
      await writeAudit(q, req.user!, {
        action: "assistant.updated",
        entityType: "assistant",
        entityId: req.params.id,
        clientId: String(before.client_id),
        changes: Object.fromEntries(entries.map(([key, value]) => [key, { from: before[key], to: value }])),
      });
      return updated;
    });
    if (!result) {
      res.status(404).json({ error: "Asistent nebyl nalezen." });
      return;
    }
    res.json({ assistant: result });
  } catch (error) {
    next(error);
  }
});

/* ---------------------------------- usage --------------------------------- */

adminRouter.get("/usage", async (req, res, next) => {
  try {
    const { start } = monthRange();
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const byService = await q(
        `SELECT service, unit, sum(quantity) AS quantity, sum(amount_czk) AS amount, sum(cost_czk) AS cost,
                count(*) AS events
           FROM usage_events WHERE occurred_at >= $1 GROUP BY service, unit ORDER BY amount DESC`,
        [start],
      );
      const byClient = await q(
        `SELECT c.id, c.company_name, c.billing_model,
                coalesce(sum(CASE WHEN u.service = 'vapi' THEN u.quantity END),0) AS minutes,
                coalesce(sum(CASE WHEN u.service = 'sms' THEN u.quantity END),0) AS sms,
                coalesce(sum(u.amount_czk),0) AS amount,
                coalesce(sum(u.cost_czk),0) AS cost,
                (SELECT l.included_quantity FROM usage_limits l WHERE l.client_id = c.id AND l.service = 'vapi') AS limit_qty
           FROM clients c LEFT JOIN usage_events u ON u.client_id = c.id AND u.occurred_at >= $1
          GROUP BY c.id ORDER BY amount DESC`,
        [start],
      );
      const budgets = await q<{
        client_id: string;
        monthly_budget_czk: string;
        post_budget_enabled: boolean;
        used_budget_czk: string;
        post_budget_czk: string;
      }>(`SELECT * FROM client_budget_status`);
      const recent = await q(
        `SELECT u.*, c.company_name FROM usage_events u JOIN clients c ON c.id = u.client_id
          ORDER BY u.occurred_at DESC LIMIT 40`,
      );
      const series = await monthlySeries(q, { months: 6 });
      return { byService, byClient, recent, series, budgets };
    });
    const budgetByClient = new Map(data.budgets.map((b) => [b.client_id, b]));
    // `budgets` je interní pomocná sada – ven jde jen to, co UI potřebuje.
    const { budgets: _budgets, ...rest } = data;
    res.json({
      ...rest,
      byService: data.byService.map((r) => ({
        ...r,
        quantity: Math.round(num(r.quantity) * 10) / 10,
        // Částky se zaokrouhlují v haléřích, ne na koruny – jinak by UI
        // ukazovalo jiný součet než databáze.
        amount: fromCents(toCents(r.amount)),
        cost: fromCents(toCents(r.cost)),
      })),
      byClient: data.byClient.map((r) => {
        const b = budgetByClient.get(String(r.id));
        const budgetCzk = num(b?.monthly_budget_czk ?? 0);
        const usedCzk = num(b?.used_budget_czk ?? 0);
        return {
          ...r,
          minutes: Math.round(num(r.minutes)),
          sms: Math.round(num(r.sms)),
          amount: fromCents(toCents(r.amount)),
          cost: fromCents(toCents(r.cost)),
          limitPct: pct(num(r.minutes), num(r.limit_qty)),
          monthlyBudgetCzk: budgetCzk,
          budgetUsedCzk: fromCents(toCents(usedCzk)),
          budgetRemainingCzk: budgetCzk <= 0 ? null : fromCents(Math.max(0, toCents(budgetCzk) - toCents(usedCzk))),
          postBudgetEnabled: Boolean(b?.post_budget_enabled),
          postBudgetCzk: fromCents(toCents(b?.post_budget_czk ?? 0)),
          budgetPercent: budgetCzk <= 0 ? 0 : Math.round((usedCzk / budgetCzk) * 1000) / 10,
        };
      }),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Zápis zúčtovatelné události.
 *
 * Veškerá rozhodnutí o rozpočtu dělá server/budget.ts – tento endpoint jen
 * předá data a přeloží výsledek do HTTP:
 *   201 = událost přijata a započítána
 *   200 = duplicitní external_id, nic se nemění (idempotentní opakování)
 *   402 = rozpočet vyčerpán a post-budget je vypnutý → asistent pozastaven,
 *         volající nesmí pokračovat v účtované činnosti
 */
adminRouter.post("/usage/events", async (req, res, next) => {
  try {
    const parsed = z
      .object({
        client_id: z.uuid(),
        assistant_id: z.uuid().nullable().optional(),
        service: z.enum(["vapi", "sms", "whatsapp", "email", "other"]),
        event_type: z.string().trim().min(2).max(60),
        quantity: z.number().min(0),
        unit: z.string().trim().min(1).max(20),
        occurred_at: z.iso.datetime(),
        external_id: z.string().trim().min(3).max(200),
        unit_price_czk: z.number().min(0).default(0),
        cost_czk: z.number().min(0).default(0),
        data_origin: z.enum(["production", "mock"]).default("production"),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatná usage událost.", issues: z.treeifyError(parsed.error) });
      return;
    }
    const e = parsed.data;

    const outcome = await recordBillableUsage(ctxOf(req.user!), {
      clientId: e.client_id,
      assistantId: e.assistant_id ?? null,
      service: e.service,
      eventType: e.event_type,
      quantity: e.quantity,
      unit: e.unit,
      occurredAt: e.occurred_at,
      externalId: e.external_id,
      unitPriceCzk: e.unit_price_czk,
      costCzk: e.cost_czk,
      dataOrigin: e.data_origin,
    });

    if (outcome.action === "client_missing") {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }

    if (outcome.action === "invalid_assistant") {
      res.status(400).json({
        error: "Asistent nepatří tomuto klientovi.",
        code: "invalid_assistant",
      });
      return;
    }

    if (outcome.action === "duplicate") {
      res.status(200).json({ duplicate: true, budget: outcome });
      return;
    }

    if (outcome.action === "over_budget_blocked") {
      // Audit zapsal už budget.ts (systémový aktér), tady jen vracíme důvod.
      res.status(402).json({
        error: "Měsíční rozpočet je vyčerpán a asistent je pozastaven.",
        code: "over_budget_blocked",
        budget: outcome,
      });
      return;
    }

    await withTenant(ctxOf(req.user!), (q) =>
      writeAudit(q, req.user!, {
        action: "usage.event_recorded",
        entityType: "usage_event",
        entityId: outcome.eventId ?? null,
        clientId: e.client_id,
        changes: {
          service: e.service,
          quantity: e.quantity,
          external_id: e.external_id,
          budget_amount_czk: outcome.budgetAmount,
          post_budget_amount_czk: outcome.postBudgetAmount,
        },
      }),
    );

    res.status(201).json({
      event: { id: outcome.eventId ?? null },
      budget_amount_czk: outcome.budgetAmount,
      post_budget_amount_czk: outcome.postBudgetAmount,
      budget: outcome,
      // Volající webhook může rovnou vědět, že má hovor ukončit.
      paused: outcome.paused,
    });
  } catch (error) {
    next(error);
  }
});

/* --------------------------------- finance -------------------------------- */

adminRouter.get("/invoices", async (req, res, next) => {
  try {
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const invoices = await q(
        `SELECT i.*, c.company_name FROM invoices i JOIN clients c ON c.id = i.client_id
          ORDER BY i.issued_at DESC, i.number DESC`,
      );
      const totals = await q(
        `SELECT status, count(*) AS count, coalesce(sum(amount_czk),0) AS amount FROM invoices GROUP BY status`,
      );
      return { invoices, totals };
    });
    res.json({
      ...data,
      totals: data.totals.map((t) => ({ ...t, count: num(t.count), amount: Math.round(num(t.amount)) })),
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.post("/invoices/:id/pay", async (req, res, next) => {
  try {
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const invoice = await one<{ id: string; client_id: string; amount_czk: string; status: string }>(
        q,
        `SELECT id, client_id, amount_czk, status FROM invoices WHERE id = $1`,
        [req.params.id],
      );
      if (!invoice) return null;
      if (invoice.status === "paid") return { error: "Faktura je již uhrazena." as const };
      const [updated] = await q(
        `UPDATE invoices SET status = 'paid', paid_at = current_date WHERE id = $1 RETURNING *`,
        [req.params.id],
      );
      await q(
        `INSERT INTO payments (client_id, invoice_id, amount_czk, method, reference, paid_at)
         VALUES ($1,$2,$3,'bank',$4,current_date)`,
        [invoice.client_id, invoice.id, invoice.amount_czk, `Úhrada faktury`],
      );
      await writeAudit(q, req.user!, {
        action: "invoice.marked_paid",
        entityType: "invoice",
        entityId: invoice.id,
        clientId: invoice.client_id,
        changes: { status: { from: invoice.status, to: "paid" } },
      });
      await q(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link)
         VALUES ('client',$1,'payment','info','Platba přijata',$2,'/portal/fakturace')`,
        [invoice.client_id, `Přijali jsme platbu k faktuře. Děkujeme.`],
      );
      return { invoice: updated };
    });
    if (!result) {
      res.status(404).json({ error: "Faktura nebyla nalezena." });
      return;
    }
    if ("error" in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/* ----------------------------- notifications ----------------------------- */

adminRouter.get("/notifications", async (req, res, next) => {
  try {
    const items = await withTenant(ctxOf(req.user!), (q) =>
      q(
        `SELECT n.*, c.company_name FROM notifications n LEFT JOIN clients c ON c.id = n.client_id
          WHERE n.audience = 'admin' ORDER BY n.created_at DESC LIMIT 50`,
      ),
    );
    res.json({ notifications: items });
  } catch (error) {
    next(error);
  }
});

adminRouter.post("/notifications/:id/read", async (req, res, next) => {
  try {
    const updated = await withTenant(ctxOf(req.user!), async (q) => {
      const [row] = await q(
        `UPDATE notifications SET read_at = now() WHERE id = $1 AND audience = 'admin' RETURNING id`,
        [req.params.id],
      );
      return row ?? null;
    });
    if (!updated) {
      res.status(404).json({ error: "Upozornění nebylo nalezeno." });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/* ---------------------------------- audit --------------------------------- */

adminRouter.get("/audit", async (req, res, next) => {
  try {
    const logs = await withTenant(ctxOf(req.user!), (q) =>
      q(
        `SELECT a.*, coalesce(c.company_name, '—') AS company_name, u.name AS actor_name
           FROM audit_log a
           LEFT JOIN clients c ON c.id = a.client_id
           LEFT JOIN users u ON u.id = a.actor_user_id
          ORDER BY a.created_at DESC LIMIT 100`,
      ),
    );
    res.json({ logs });
  } catch (error) {
    next(error);
  }
});

/* --------------------- funkce a oprávnění klienta -------------------------- */

const FEATURE_CATEGORIES = {
  channels: "Komunikační kanály",
  premium: "Prémiové funkce",
  automation: "Automatizace",
} as const;

/**
 * Stav funkcí klienta pro administraci.
 *
 * Vrací všechny funkce z registru včetně vypnutých a nedodělaných – správce
 * musí vidět, co může zapnout a co se stane, když to zapne. U každé funkce
 * jsou tři stavy oddělené (`enabled`, `configured`, `operational`) a české
 * vysvětlení, proč funkce případně nejede.
 *
 * Klient sem nemá přístup; svůj seznam dostává v `/auth/me` a jen jako
 * `operational`.
 */
adminRouter.get("/clients/:id/features", async (req, res, next) => {
  try {
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one(q, `SELECT id FROM clients WHERE id = $1`, [req.params.id]);
      if (!client) return null;
      const features = await featureStates(q, req.params.id);
      return features;
    });
    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json({
      features: result,
      // Popisky kategorií posílá server, aby si je frontend nevymýšlel znovu.
      categories: Object.entries(FEATURE_CATEGORIES).map(([key, label]) => ({ key, label })),
    });
  } catch (error) {
    next(error);
  }
});

const featurePatchSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();

/**
 * Zapne/vypne funkci klienta.
 *
 * Klíč se validuje proti registru – vymyšlený identifikátor skončí 404, ne
 * tichým zápisem do databáze. Vypnutí je jen změna příznaku: historie ani
 * konfigurace se nemazní.
 *
 * Odpověď obsahuje přepočítaný stav, takže administrace nemusí hádat, jestli
 * je funkce po zapnutí opravdu operational (u SMS bez brány nebude).
 */
adminRouter.patch("/clients/:id/features/:key", async (req, res, next) => {
  try {
    const parsed = featurePatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Očekává se { enabled: true|false }." });
      return;
    }
    const { key } = req.params;
    const { enabled } = parsed.data;

    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one(q, `SELECT id FROM clients WHERE id = $1`, [req.params.id]);
      if (!client) return { kind: "client_missing" as const };

      const feature = await one<{ key: string; name: string }>(
        q,
        `SELECT key, name FROM premium_features WHERE key = $1`,
        [key],
      );
      if (!feature) return { kind: "feature_missing" as const };

      const before = await one<{ enabled: boolean }>(
        q,
        `SELECT enabled FROM (${featureStateSql("$2")}) f WHERE f.key = $1`,
        [key, req.params.id],
      );
      const wasEnabled = Boolean(before?.enabled);

      if (wasEnabled !== enabled) {
        await setFeatureEnabled(q, req.params.id, key, enabled, req.user!.id);
        await writeAudit(q, req.user!, {
          action: "client.feature_toggled",
          entityType: "client",
          entityId: req.params.id,
          clientId: req.params.id,
          changes: { [`feature.${key}`]: { from: wasEnabled, to: enabled } },
        });
      }

      // Po změně vrátíme čerstvý stav. Počítá se stejnou funkcí jako seznam,
      // aby `operational` i vysvětlení `detail` nemohly říct něco jiného.
      const states = await featureStates(q, req.params.id);
      const after = states.find((state) => state.key === key) ?? null;

      return { kind: "ok" as const, feature: after, changed: wasEnabled !== enabled };
    });

    if (result.kind === "client_missing") {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    if (result.kind === "feature_missing") {
      res.status(404).json({ error: "Neznámá funkce.", code: "unknown_feature" });
      return;
    }

    const feature = result.feature!;
    res.json({
      ok: true,
      key,
      enabled,
      changed: result.changed,
      feature,
      /**
       * Varování pro UI: zapnuto, ale klient to zatím neuvidí. Není to chyba –
       * přesně tohle má administrátor vědět dřív, než zavolá klientovi.
       */
      warning: feature.enabled && !feature.operational ? feature.detail : null,
    });
  } catch (error) {
    next(error);
  }
});

/* ---------------------------------- SMS ----------------------------------- */
/*
 * Administrátorský simulátor SMS.
 *
 * Záměrně neexistuje „odeslat komukoli“: v této fázi nemáme živého
 * poskytovatele, takže admin může posílat jen demo klientům, kteří mají
 * funkci zapnutou, a jen v neprodukčním prostředí. Každá změna jde do auditu.
 */

adminRouter.get("/sms", async (req, res, next) => {
  try {
    const rawPage = req.query.page === undefined ? "1" : String(req.query.page);
    const rawLimit = req.query.limit === undefined ? "25" : String(req.query.limit);
    if (!/^\d{1,9}$/.test(rawPage) || Number(rawPage) < 1) {
      res.status(400).json({ error: "Parametr page musí být celé číslo od 1.", field: "page" });
      return;
    }
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }
    const clientId =
      req.query.client === undefined || req.query.client === "" ? null : String(req.query.client);
    if (clientId && !/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Neplatný identifikátor klienta.", field: "client" });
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

    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const result = await listSms(q, {
        clientId,
        status: status as never,
        direction: direction as never,
        page: Number(rawPage),
        limit: Number(rawLimit),
      });
      const clients = await q<{
        id: string;
        company_name: string;
        data_origin: string;
        sms_service: boolean;
      }>(
        `SELECT c.id, c.company_name, c.data_origin,
                EXISTS (SELECT 1 FROM client_services s
                         WHERE s.client_id = c.id AND s.kind = 'sms' AND s.status = 'active') AS sms_service
           FROM clients c
          WHERE c.status <> 'archived'
          ORDER BY c.company_name`,
      );
      return { ...result, clients };
    });

    res.json({
      messages: data.messages,
      total: data.total,
      page: Number(rawPage),
      limit: Number(rawLimit),
      pageCount: Math.max(1, Math.ceil(data.total / Number(rawLimit))),
      clients: data.clients.map((client) => ({
        id: client.id,
        company_name: client.company_name,
        data_origin: client.data_origin,
        sms_service: Boolean(client.sms_service),
      })),
      filters: { client: clientId, status, direction },
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/sms/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    const detail = await withTenant(ctxOf(req.user!), (q) => getSms(q, { clientId: null, id }));
    if (!detail) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

adminRouter.post("/sms", async (req, res, next) => {
  try {
    const input = (req.body ?? {}) as Record<string, unknown>;
    const clientId = String(input.clientId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Vyberte klienta.", field: "clientId" });
      return;
    }
    const assistantId =
      input.assistantId === undefined || input.assistantId === null ? null : String(input.assistantId);
    if (assistantId && !/^[0-9a-f-]{36}$/i.test(assistantId)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistantId" });
      return;
    }

    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const allowed = await smsSimulationAllowed(q, clientId);
      if (!allowed) return { kind: "not_allowed" as const };

      let from = String(input.from ?? "").trim();
      if (!from) {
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
      }
      if (!from) return { kind: "invalid" as const, message: "Klient nemá telefonní číslo odesílatele." };

      const sent = await sendSms(q, {
        clientId,
        assistantId,
        from,
        to: input.to,
        body: input.body,
        idempotencyKey: normalizeIdempotencyKey(input.idempotencyKey),
        scenario: smsScenarioOrDefault(input.scenario),
        simulated: true,
        dataOrigin: "mock",
        actor: "admin",
      });
      if (sent.kind === "sent" && !sent.duplicate) {
        await writeAudit(q, req.user!, {
          action: "sms.sent_simulated",
          entityType: "sms_message",
          entityId: sent.message.id,
          clientId,
          changes: { status: sent.message.status, scenario: input.scenario ?? "delivered" },
        });
      }
      return sent;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({
        error: "Simulátor je dostupný jen pro demo klienta se zapnutou funkcí SMS v neprodukčním prostředí.",
      });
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

adminRouter.post("/sms/:id/retry", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    const input = (req.body ?? {}) as Record<string, unknown>;
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const row = await one<{ client_id: string }>(
        q,
        `SELECT client_id FROM sms_messages WHERE id = $1`,
        [id],
      );
      if (!row) return { kind: "missing" as const };
      const allowed = await smsSimulationAllowed(q, row.client_id);
      if (!allowed) return { kind: "not_allowed" as const };
      return retrySms(q, {
        clientId: row.client_id,
        id,
        actor: "admin",
        scenario: smsScenarioOrDefault(input.scenario),
      });
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor je dostupný jen pro demo klienta v neprodukčním prostředí." });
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
    await withTenant(ctxOf(req.user!), async (q) => {
      await writeAudit(q, req.user!, {
        action: "sms.retried_simulated",
        entityType: "sms_message",
        entityId: id,
        clientId: result.message.client_id ?? null,
        changes: { status: result.message.status, attempts: result.message.attempts },
      });
    });
    res.json({ message: result.message });
  } catch (error) {
    if (error instanceof SmsValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

adminRouter.post("/sms/inbound", async (req, res, next) => {
  try {
    const input = (req.body ?? {}) as Record<string, unknown>;
    const clientId = String(input.clientId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Vyberte klienta.", field: "clientId" });
      return;
    }
    const assistantId =
      input.assistantId === undefined || input.assistantId === null ? null : String(input.assistantId);

    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const allowed = await smsSimulationAllowed(q, clientId);
      if (!allowed) return { kind: "not_allowed" as const };

      let to = String(input.to ?? "").trim();
      if (!to) {
        const receiver = assistantId
          ? await one<{ phone_number: string | null }>(
              q,
              `SELECT phone_number FROM assistants WHERE id = $1 AND client_id = $2`,
              [assistantId, clientId],
            )
          : await one<{ phone: string | null }>(q, `SELECT phone FROM clients WHERE id = $1`, [clientId]);
        to =
          (receiver as { phone_number?: string | null; phone?: string | null } | undefined)?.phone_number ??
          (receiver as { phone?: string | null } | undefined)?.phone ??
          "";
      }
      if (!to) return { kind: "invalid" as const, message: "Klient nemá telefonní číslo příjemce." };

      const received = await receiveSms(q, {
        clientId,
        assistantId,
        from: input.from,
        to,
        body: input.body,
        providerMessageId:
          input.providerMessageId === undefined || input.providerMessageId === null
            ? undefined
            : String(input.providerMessageId),
        simulated: true,
      });
      if (!received.duplicate) {
        await writeAudit(q, req.user!, {
          action: "sms.inbound_simulated",
          entityType: "sms_message",
          entityId: received.message.id,
          clientId,
          changes: { status: "received" },
        });
      }
      return received;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor je dostupný jen pro demo klienta v neprodukčním prostředí." });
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

/* -------------------------------- WhatsApp -------------------------------- */
/*
 * Administrátorský simulátor WhatsApp.
 *
 * Záměrně neexistuje „napsat komukoli“: bez živého poskytovatele může admin
 * pracovat jen s demo klientem, který má funkci zapnutou, a jen v neprodukčním
 * prostředí. Server to ověřuje u každého požadavku (`whatsappSimulationAllowed`),
 * ne jen v UI. Každá simulace jde do auditu.
 */

adminRouter.get("/whatsapp/conversations", async (req, res, next) => {
  try {
    const rawPage = req.query.page === undefined ? "1" : String(req.query.page);
    const rawLimit = req.query.limit === undefined ? "25" : String(req.query.limit);
    if (!/^\d{1,9}$/.test(rawPage) || Number(rawPage) < 1) {
      res.status(400).json({ error: "Parametr page musí být celé číslo od 1.", field: "page" });
      return;
    }
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }
    const clientId =
      req.query.client === undefined || req.query.client === "" ? null : String(req.query.client);
    if (clientId && !/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Neplatný identifikátor klienta.", field: "client" });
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

    const data = await withTenant(ctxOf(req.user!), async (db) => {
      const result = await listWhatsappConversations(db, {
        clientId,
        status: status as never,
        q,
        page: Number(rawPage),
        limit: Number(rawLimit),
      });
      const clients = await db<{
        id: string;
        company_name: string;
        data_origin: string;
        whatsapp_service: boolean;
      }>(
        `SELECT c.id, c.company_name, c.data_origin,
                EXISTS (SELECT 1 FROM client_services s
                         WHERE s.client_id = c.id AND s.kind = 'whatsapp' AND s.status = 'active') AS whatsapp_service
           FROM clients c
          WHERE c.status <> 'archived'
          ORDER BY c.company_name`,
      );
      return { ...result, clients };
    });

    res.json({
      conversations: data.conversations,
      total: data.total,
      page: Number(rawPage),
      limit: Number(rawLimit),
      pageCount: Math.max(1, Math.ceil(data.total / Number(rawLimit))),
      clients: data.clients.map((client) => ({
        id: client.id,
        company_name: client.company_name,
        data_origin: client.data_origin,
        whatsapp_service: Boolean(client.whatsapp_service),
      })),
      filters: { client: clientId, status, q },
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/whatsapp/conversations/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const thread = await withTenant(ctxOf(req.user!), (db) =>
      getWhatsappConversation(db, { clientId: null, id }),
    );
    if (!thread) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    res.json(thread);
  } catch (error) {
    next(error);
  }
});

adminRouter.post("/whatsapp/conversations", async (req, res, next) => {
  try {
    const input = (req.body ?? {}) as Record<string, unknown>;
    const clientId = String(input.clientId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Vyberte klienta.", field: "clientId" });
      return;
    }
    const assistantId =
      input.assistantId === undefined || input.assistantId === null ? null : String(input.assistantId);
    if (assistantId && !/^[0-9a-f-]{36}$/i.test(assistantId)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistantId" });
      return;
    }

    const result = await withTenant(ctxOf(req.user!), async (db) => {
      const allowed = await whatsappSimulationAllowed(db, clientId);
      if (!allowed) return { kind: "not_allowed" as const };
      const started = await startConversation(db, {
        clientId,
        assistantId,
        contactPhone: input.contactPhone,
        contactName: input.contactName,
        body: input.body,
        idempotencyKey: normalizeWhatsappIdempotencyKey(input.idempotencyKey),
        scenario: whatsappScenarioOrDefault(input.scenario),
        simulated: true,
        dataOrigin: "mock",
        actor: "admin",
      });
      if (started.kind === "ok" && !started.duplicate) {
        await writeAudit(db, req.user!, {
          action: "whatsapp.conversation_simulated",
          entityType: "whatsapp_conversation",
          entityId: started.conversation.id,
          clientId,
          changes: {
            contact: started.conversation.contact_phone,
            status: started.message.status,
            scenario: input.scenario ?? "delivered",
          },
        });
      }
      return started;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({
        error: "Simulátor je dostupný jen pro demo klienta se zapnutou funkcí WhatsApp v neprodukčním prostředí.",
      });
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

adminRouter.patch("/whatsapp/conversations/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const input = (req.body ?? {}) as Record<string, unknown>;
    const status = parseConversationStatus(input.status);

    const result = await withTenant(ctxOf(req.user!), async (db) => {
      const row = await one<{ client_id: string }>(
        db,
        `SELECT client_id FROM whatsapp_conversations WHERE id = $1`,
        [id],
      );
      if (!row) return { kind: "missing" as const };
      const allowed = await whatsappSimulationAllowed(db, row.client_id);
      if (!allowed) return { kind: "not_allowed" as const };
      const updated = await updateConversationStatus(db, { clientId: null, id, status });
      if (updated.kind === "ok") {
        await writeAudit(db, req.user!, {
          action: "whatsapp.status_simulated",
          entityType: "whatsapp_conversation",
          entityId: id,
          clientId: row.client_id,
          changes: { status },
        });
      }
      return updated;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor je dostupný jen pro demo klienta v neprodukčním prostředí." });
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

adminRouter.post("/whatsapp/conversations/:id/messages", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Konverzace nebyla nalezena." });
      return;
    }
    const input = (req.body ?? {}) as Record<string, unknown>;

    const result = await withTenant(ctxOf(req.user!), async (db) => {
      const row = await one<{ client_id: string }>(
        db,
        `SELECT client_id FROM whatsapp_conversations WHERE id = $1`,
        [id],
      );
      if (!row) return { kind: "missing" as const };
      const allowed = await whatsappSimulationAllowed(db, row.client_id);
      if (!allowed) return { kind: "not_allowed" as const };
      const sent = await sendWhatsappMessage(db, {
        clientId: row.client_id,
        conversationId: id,
        body: input.body,
        idempotencyKey: normalizeWhatsappIdempotencyKey(input.idempotencyKey),
        scenario: whatsappScenarioOrDefault(input.scenario),
        simulated: true,
        dataOrigin: "mock",
        actor: "admin",
      });
      if (sent.kind === "ok" && !sent.duplicate) {
        await writeAudit(db, req.user!, {
          action: "whatsapp.sent_simulated",
          entityType: "whatsapp_message",
          entityId: sent.message.id,
          clientId: row.client_id,
          changes: { status: sent.message.status, scenario: input.scenario ?? "delivered" },
        });
      }
      return sent;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor je dostupný jen pro demo klienta v neprodukčním prostředí." });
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

adminRouter.post("/whatsapp/messages/:id/retry", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Zpráva nebyla nalezena." });
      return;
    }
    const input = (req.body ?? {}) as Record<string, unknown>;

    const result = await withTenant(ctxOf(req.user!), async (db) => {
      const row = await one<{ client_id: string }>(
        db,
        `SELECT client_id FROM whatsapp_messages WHERE id = $1`,
        [id],
      );
      if (!row) return { kind: "missing" as const };
      const allowed = await whatsappSimulationAllowed(db, row.client_id);
      if (!allowed) return { kind: "not_allowed" as const };
      const retried = await retryWhatsappMessage(db, {
        clientId: row.client_id,
        id,
        actor: "admin",
        scenario: whatsappScenarioOrDefault(input.scenario),
      });
      if (retried.kind === "ok") {
        await writeAudit(db, req.user!, {
          action: "whatsapp.retried_simulated",
          entityType: "whatsapp_message",
          entityId: id,
          clientId: row.client_id,
          changes: { status: retried.message.status, attempts: retried.message.attempts },
        });
      }
      return retried;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor je dostupný jen pro demo klienta v neprodukčním prostředí." });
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
    if (error instanceof WhatsappValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

adminRouter.post("/whatsapp/inbound", async (req, res, next) => {
  try {
    const input = (req.body ?? {}) as Record<string, unknown>;
    const clientId = String(input.clientId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Vyberte klienta.", field: "clientId" });
      return;
    }
    const assistantId =
      input.assistantId === undefined || input.assistantId === null ? null : String(input.assistantId);

    const result = await withTenant(ctxOf(req.user!), async (db) => {
      const allowed = await whatsappSimulationAllowed(db, clientId);
      if (!allowed) return { kind: "not_allowed" as const };

      let to = String(input.to ?? "").trim();
      if (!to) {
        const receiver = assistantId
          ? await one<{ phone_number: string | null }>(
              db,
              `SELECT phone_number FROM assistants WHERE id = $1 AND client_id = $2`,
              [assistantId, clientId],
            )
          : await one<{ phone: string | null }>(
              db,
              `SELECT phone FROM clients WHERE id = $1`,
              [clientId],
            );
        to =
          (receiver as { phone_number?: string | null; phone?: string | null } | undefined)
            ?.phone_number ??
          (receiver as { phone?: string | null } | undefined)?.phone ??
          "";
      }
      if (!to) {
        return { kind: "invalid" as const, message: "Klient nemá telefonní číslo příjemce." };
      }

      const received = await receiveWhatsapp(db, {
        clientId,
        assistantId,
        from: input.from,
        to,
        body: input.body,
        contactName: input.contactName,
        providerMessageId:
          input.providerMessageId === undefined || input.providerMessageId === null
            ? undefined
            : String(input.providerMessageId),
        simulated: true,
      });
      if (!received.duplicate) {
        await writeAudit(db, req.user!, {
          action: "whatsapp.inbound_simulated",
          entityType: "whatsapp_message",
          entityId: received.message.id,
          clientId,
          changes: { status: "received", conversation: received.conversation.id },
        });
      }
      return received;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor je dostupný jen pro demo klienta v neprodukčním prostředí." });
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

/* ------------------------------ Odchozí hovory ----------------------------- */
/*
 * Administrátorský simulátor odchozích hovorů.
 *
 * Záměrně neexistuje „zavolej komukoli“: bez živého poskytovatele může admin
 * pracovat jen s demo klientem, který má funkci zapnutou, a jen v neprodukčním
 * prostředí. Server to ověřuje u každého požadavku
 * (`outboundCallsSimulationAllowed`), ne jen v UI. Každá simulace jde do auditu.
 *
 * Simulované hovory nevytvářejí `usage_events` – rozpočet se nemění.
 */

adminRouter.get("/outbound-calls", async (req, res, next) => {
  try {
    const rawPage = req.query.page === undefined ? "1" : String(req.query.page);
    const rawLimit = req.query.limit === undefined ? "25" : String(req.query.limit);
    if (!/^\d{1,9}$/.test(rawPage) || Number(rawPage) < 1) {
      res.status(400).json({ error: "Parametr page musí být celé číslo od 1.", field: "page" });
      return;
    }
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) {
      res.status(400).json({ error: "Parametr limit musí být celé číslo 1–100.", field: "limit" });
      return;
    }
    const clientId =
      req.query.client === undefined || req.query.client === "" ? null : String(req.query.client);
    if (clientId && !/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Neplatný identifikátor klienta.", field: "client" });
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
    const assistant =
      req.query.assistant === undefined || req.query.assistant === ""
        ? null
        : String(req.query.assistant);
    if (assistant && !/^[0-9a-f-]{36}$/i.test(assistant)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistant" });
      return;
    }
    /** Datum bereme jen jako `YYYY-MM-DD`; čas se dopočítá na hranice dne. */
    const parseDay = (raw: unknown, field: string): string | null | false => {
      if (raw === undefined || raw === "") return null;
      const text = String(raw);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(new Date(`${text}T00:00:00Z`).getTime())) {
        res.status(400).json({ error: "Datum musí být ve tvaru RRRR-MM-DD.", field });
        return false;
      }
      return text;
    };
    const from = parseDay(req.query.from, "from");
    const to = parseDay(req.query.to, "to");
    if (from === false || to === false) return;
    if (from && to && from > to) {
      res.status(400).json({ error: "Datum „od“ musí být před datem „do“.", field: "from" });
      return;
    }

    const data = await withTenant(ctxOf(req.user!), async (db) => {
      const result = await listOutboundCalls(db, {
        clientId,
        status: status as never,
        q: search,
        assistantId: assistant,
        from,
        to,
        // Admin vidí jména klienta i asistenta i při filtru na jednoho klienta.
        admin: true,
        page: Number(rawPage),
        limit: Number(rawLimit),
      });
      const clients = await db<{
        id: string;
        company_name: string;
        data_origin: string;
        voice_service: boolean;
      }>(
        `SELECT c.id, c.company_name, c.data_origin,
                EXISTS (SELECT 1 FROM client_services s
                         WHERE s.client_id = c.id AND s.kind = 'voice' AND s.status = 'active') AS voice_service
           FROM clients c
          WHERE c.status <> 'archived'
          ORDER BY c.company_name`,
      );
      // Asistenty pro filtr vracíme s klientem, aby UI nemuselo hádat.
      const assistants = await db<{ id: string; name: string; client_id: string }>(
        `SELECT a.id, a.name, a.client_id
           FROM assistants a
           JOIN clients c ON c.id = a.client_id
          WHERE c.status <> 'archived'
            AND ($1::uuid IS NULL OR a.client_id = $1)
          ORDER BY a.name`,
        [clientId],
      );
      return { ...result, clients, assistants };
    });

    res.json({
      calls: data.calls,
      total: data.total,
      page: Number(rawPage),
      limit: Number(rawLimit),
      pageCount: Math.max(1, Math.ceil(data.total / Number(rawLimit))),
      clients: data.clients.map((client) => ({
        id: client.id,
        company_name: client.company_name,
        data_origin: client.data_origin,
        voice_service: Boolean(client.voice_service),
      })),
      assistants: data.assistants.map((assistantRow) => ({
        id: assistantRow.id,
        name: assistantRow.name,
        client_id: assistantRow.client_id,
      })),
      filters: { client: clientId, status, q: search, assistant, from, to },
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/outbound-calls/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const thread = await withTenant(ctxOf(req.user!), (db) =>
      getOutboundCall(db, { clientId: null, id }),
    );
    if (!thread) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    res.json(thread);
  } catch (error) {
    next(error);
  }
});

adminRouter.post("/outbound-calls", async (req, res, next) => {
  try {
    const input = (req.body ?? {}) as Record<string, unknown>;
    const clientId = String(input.clientId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) {
      res.status(400).json({ error: "Vyberte klienta.", field: "clientId" });
      return;
    }
    const assistantId =
      input.assistantId === undefined || input.assistantId === null ? null : String(input.assistantId);
    if (assistantId && !/^[0-9a-f-]{36}$/i.test(assistantId)) {
      res.status(400).json({ error: "Neplatný identifikátor asistenta.", field: "assistantId" });
      return;
    }

    const result = await withTenant(ctxOf(req.user!), async (db) => {
      const allowed = await outboundCallsSimulationAllowed(db, clientId);
      if (!allowed) return { kind: "not_allowed" as const };
      const created = await createOutboundCall(db, {
        clientId,
        assistantId,
        recipientPhone: input.recipientPhone,
        contactName: input.contactName,
        purpose: input.purpose,
        scheduledFor: input.scheduledFor,
        scenario: outboundScenarioOrDefault(input.scenario),
        idempotencyKey: String(input.idempotencyKey ?? ""),
        simulated: true,
        actor: "admin",
        requestedBy: req.user!.id,
      });
      if (created.kind === "ok" && !created.duplicate) {
        await writeAudit(db, req.user!, {
          action: "outbound.call_simulated",
          entityType: "outbound_call",
          entityId: created.call.id,
          clientId,
          changes: {
            recipient: created.call.recipient_phone,
            status: created.call.status,
            scenario: input.scenario ?? "completed",
          },
        });
      }
      return created;
    });

    if (result.kind === "not_allowed") {
      res.status(409).json({
        error:
          "Simulátor je dostupný jen pro demo klienta se zapnutou funkcí Odchozí hovory v neprodukčním prostředí.",
      });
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

/**
 * Jeden krok simulace.
 *
 * Admin nesmí posunout cizí hovor bez ověření, že klient má v tomto prostředí
 * nárok na simulaci – jinak by šel simulátor použít jako zkratka k produkčnímu
 * hovoru. Vše běží v jedné transakci, takže `getOutboundCall`, kontrola
 * oprávnění i samotný krok vidí stejná data.
 */
type OutboundAdminOutcome<T> =
  | { kind: "missing" }
  | { kind: "not_allowed" }
  | { kind: "ok"; value: T };

async function runOutboundAdmin<T>(
  user: SessionUser,
  id: string,
  action: (db: QueryFn, clientId: string) => Promise<T>,
): Promise<OutboundAdminOutcome<T>> {
  return withTenant(ctxOf(user), async (db) => {
    const thread = await getOutboundCall(db, { clientId: null, id });
    if (!thread) return { kind: "missing" as const };
    const clientId = String(thread.call.client_id);
    if (!(await outboundCallsSimulationAllowed(db, clientId))) {
      return { kind: "not_allowed" as const };
    }
    return { kind: "ok" as const, value: await action(db, clientId) };
  });
}

adminRouter.post("/outbound-calls/:id/advance", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const outcome = await runOutboundAdmin(req.user!, id, async (db, clientId) => {
      const advanced = await advanceOutboundCall(db, { clientId, id, actor: "admin" });
      if (advanced.kind === "ok") {
        await writeAudit(db, req.user!, {
          action: "outbound.advanced_simulated",
          entityType: "outbound_call",
          entityId: id,
          clientId,
          changes: { status: advanced.call.status },
        });
      }
      return advanced;
    });

    if (outcome.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (outcome.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor pro tohoto klienta není dostupný." });
      return;
    }
    const result = outcome.value;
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

adminRouter.post("/outbound-calls/:id/cancel", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const outcome = await runOutboundAdmin(req.user!, id, async (db, clientId) => {
      const cancelled = await cancelOutboundCall(db, { clientId, id, actor: "admin" });
      if (cancelled.kind === "ok") {
        await writeAudit(db, req.user!, {
          action: "outbound.cancelled_simulated",
          entityType: "outbound_call",
          entityId: id,
          clientId,
          changes: { status: "cancelled" },
        });
      }
      return cancelled;
    });

    if (outcome.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (outcome.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor pro tohoto klienta není dostupný." });
      return;
    }
    const result = outcome.value;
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

adminRouter.post("/outbound-calls/:id/retry", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    const outcome = await runOutboundAdmin(req.user!, id, async (db, clientId) => {
      const retried = await retryOutboundCall(db, { clientId, id, actor: "admin" });
      if (retried.kind === "ok") {
        await writeAudit(db, req.user!, {
          action: "outbound.retried_simulated",
          entityType: "outbound_call",
          entityId: id,
          clientId,
          changes: { attempts: retried.call.attempts },
        });
      }
      return retried;
    });

    if (outcome.kind === "missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (outcome.kind === "not_allowed") {
      res.status(409).json({ error: "Simulátor pro tohoto klienta není dostupný." });
      return;
    }
    const result = outcome.value;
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
