/**
 * Administrátorské API Fáze 2D.
 *
 * Všechno je jen simulace: route nikdy nevolá skutečného poskytovatele a nikdy
 * nemění rozpočet. Konfiguraci workflow smí měnit jen administrátor; RLS to
 * vynutí i tehdy, kdyby se sem dostal jiný uživatel.
 */
import { randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { one, withTenant, type QueryFn } from "../db";
import { requireAdmin, type SessionUser } from "../auth";
import {
  automationAccess,
  outboundCallsAccess,
  smsAccess,
  whatsappAccess,
  type FeatureKey,
} from "../features";
import { OUTBOUND_CALL_SCENARIOS } from "../outbound-calls";
import { isBookableSlot, parseSlotSettings } from "../appointments";
import { WHATSAPP_SCENARIOS } from "../whatsapp";
import {
  automationWorkflow,
  configureWorkflow,
  getRun,
  listRuns,
  recentMissedCalls,
  runStats,
  workflowConfigs,
} from "../automations/automations";
import { cancelRun, drainAutomations, retryRun, runNow } from "../automations/engine";
import { createRun, scanClient } from "../automations/triggers";

export const automationsRouter = Router();
automationsRouter.use(requireAdmin);

const ctxOf = (user: SessionUser) => ({ userId: user.id, role: "admin" as const, clientId: null });

const clientQuery = z.object({ clientId: z.string().uuid() });

const configSchema = z
  .object({
    enabled: z.boolean(),
    delay_seconds: z.number().int().min(0).max(604800),
    template: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .nullable()
      .or(z.literal("").transform(() => null)),
    assistant_id: z.string().uuid().nullable(),
    max_attempts: z.number().int().min(1).max(10),
  })
  .strict();

const triggerSchema = z
  .object({
    clientId: z.string().uuid(),
    key: z.string().min(1).max(60),
    phone: z.string().trim().max(40).optional(),
    contactName: z.string().trim().max(120).optional(),
    sourceCallId: z.string().uuid().optional(),
    runNow: z.boolean().optional(),
    /** Termín, na který se má workflow naplánovat (hlavně E). */
    when: z.string().trim().min(1).max(40).optional(),
    /** Účel hovoru u workflow E; u zpráv se nepoužívá. */
    purpose: z.string().trim().max(500).optional(),
    /** Simulační scénář – jen pro ukázku selhání a opakování. */
    scenario: z.string().trim().max(30).optional(),
    /** Workflow C: služba a text potvrzení. */
    service: z.string().trim().max(120).optional(),
    message: z.string().trim().max(1000).optional(),
    notes: z.string().trim().max(2000).optional(),
    /** Workflow D: náš souhrn a priorita. */
    summary: z.string().trim().max(2000).optional(),
    priority: z.enum(["normal", "high"]).optional(),
  })
  .strict();

const scanSchema = z.object({ clientId: z.string().uuid() }).strict();

/** Přehled pro obrazovku: konfigurace, historie, statistiky a ruční podněty. */
automationsRouter.get("/", async (req, res, next) => {
  try {
    const parsed = clientQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const clientId = parsed.data.clientId;
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one<{ id: string; company_name: string; phone: string | null }>(
        q,
        `SELECT id, company_name, phone FROM clients WHERE id = $1`,
        [clientId],
      );
      if (!client) return null;
      const [workflows, runs, stats, missedCalls, assistants] = await Promise.all([
        workflowConfigs(q, clientId),
        listRuns(q, { clientId, limit: 50 }),
        runStats(q, clientId),
        recentMissedCalls(q, clientId),
        q<{ id: string; name: string; phone_number: string | null }>(
          `SELECT id, name, phone_number FROM assistants
            WHERE client_id = $1 ORDER BY status = 'active' DESC, name`,
          [clientId],
        ),
      ]);
      return { client, workflows, runs, stats, missedCalls, assistants };
    });
    if (!data) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    res.json({ ...data, simulationOnly: true });
  } catch (error) {
    next(error);
  }
});

/** Uloží konfiguraci jednoho workflow. Klíč mimo registr = 404. */
automationsRouter.put("/:key", async (req, res, next) => {
  try {
    const parsed = configSchema.safeParse(req.body);
    const clientId = String(req.query.clientId ?? "");
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatné nastavení workflow." });
      return;
    }
    if (!z.string().uuid().safeParse(clientId).success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const workflow = automationWorkflow(req.params.key);
    if (!workflow) {
      res.status(404).json({ error: "Toto workflow neexistuje." });
      return;
    }
    if (parsed.data.enabled && workflow.requiresTemplate && !parsed.data.template) {
      res.status(400).json({ error: "Zapnuté workflow potřebuje šablonu zprávy." });
      return;
    }

    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one(q, `SELECT id FROM clients WHERE id = $1`, [clientId]);
      if (!client) return { kind: "client_missing" as const };

      const config = await configureWorkflow(q, {
        clientId,
        key: workflow.key,
        enabled: parsed.data.enabled,
        delaySeconds: parsed.data.delay_seconds,
        template: parsed.data.template,
        assistantId: parsed.data.assistant_id,
        maxAttempts: parsed.data.max_attempts,
        actorId: req.user!.id,
      });
      if (!config) return { kind: "invalid_assistant" as const };

      await writeAudit(q, req.user!, {
        action: parsed.data.enabled ? "automation.enable" : "automation.disable",
        entityType: "client_automation",
        clientId,
        changes: {
          workflow_key: workflow.key,
          enabled: parsed.data.enabled,
          delay_seconds: parsed.data.delay_seconds,
          max_attempts: parsed.data.max_attempts,
        },
      });
      return { kind: "ok" as const, config };
    });

    if (result.kind === "client_missing") {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    if (result.kind === "invalid_assistant") {
      res.status(400).json({ error: "Asistent nepatří tomuto klientovi." });
      return;
    }
    res.json({ workflow: result.config });
  } catch (error) {
    next(error);
  }
});

/**
 * Prohledá hovory a založí spuštění. Sken je tenant-scoped a idempotentní;
 * `drain` se volá hned, aby administrace viděla výsledek bez čekání na ticker.
 */
automationsRouter.post("/scan", async (req, res, next) => {
  try {
    const parsed = scanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const clientId = parsed.data.clientId;
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one(q, `SELECT id FROM clients WHERE id = $1`, [clientId]);
      if (!client) return null;
      return scanClient(q, { clientId });
    });
    if (!result) {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    const drained = await drainAutomations({ limit: 10 });
    res.json({ scan: result, drain: drained });
  } catch (error) {
    next(error);
  }
});

/**
 * Ruční podnět. Buď naváže na konkrétní nedovolaný hovor, nebo použije
 * zadané číslo. Dedupe klíč je `call:<id>`, respektive `manual:<uuid>`.
 */
automationsRouter.post("/trigger", async (req, res, next) => {
  try {
    const parsed = triggerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatný ruční podnět." });
      return;
    }
    const workflow = automationWorkflow(parsed.data.key);
    if (!workflow) {
      res.status(404).json({ error: "Toto workflow neexistuje." });
      return;
    }
    if (!workflow.ready) {
      res.status(409).json({ error: "Toto workflow zatím není v této etapě spustitelné." });
      return;
    }

    const input = parsed.data;
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const client = await one<{ id: string; phone: string | null; company_name: string }>(
        q,
        `SELECT id, phone, company_name FROM clients WHERE id = $1`,
        [input.clientId],
      );
      if (!client) return { kind: "client_missing" as const };

      const mode = await automationAccess(q, input.clientId, workflow.key as FeatureKey);
      if (mode !== "simulation") return { kind: "feature_disabled" as const };

      const config = await one<{
        enabled: boolean;
        delay_seconds: number;
        max_attempts: number;
        settings: Record<string, unknown>;
      }>(
        q,
        `SELECT enabled, delay_seconds, max_attempts, settings FROM client_automations
          WHERE client_id = $1 AND workflow_key = $2`,
        [input.clientId, workflow.key],
      );
      if (!config || !config.enabled) return { kind: "not_configured" as const };
      const slotSettings = parseSlotSettings(config.settings);

      // Kanál se kontroluje už při plánování. Kdyby se ptal jen engine,
      // administrátor by založil spuštění, které pak tiše skončí `skipped`.
      // Termín sám kanál nemá; ptáme se jen na kanál jeho notifikace.
      const notify = workflow.action === "appointment" ? slotSettings.notify_channel : null;
      const channel =
        workflow.action === "sms" || notify === "sms"
          ? await smsAccess(q, input.clientId)
          : workflow.action === "whatsapp" || notify === "whatsapp"
            ? await whatsappAccess(q, input.clientId)
            : workflow.action === "outbound_call"
              ? await outboundCallsAccess(q, input.clientId)
              : null;
      if (channel !== null && channel !== "simulation") return { kind: "channel_disabled" as const };

      let phone = input.phone?.trim() || null;
      let contactName = input.contactName?.trim() || null;
      let sourceCallId: string | null = null;
      let callOutcome: string | null = null;
      let dedupeKey = `manual:${randomUUID()}`;
      const context: Record<string, unknown> = {};

      if (input.sourceCallId) {
        const call = await one<{
          id: string;
          caller_number: string;
          outcome: string | null;
          started_at: Date;
        }>(
          q,
          `SELECT id, caller_number, outcome, started_at FROM calls
            WHERE id = $1 AND client_id = $2 AND data_origin = 'mock'`,
          [input.sourceCallId, input.clientId],
        );
        if (!call) return { kind: "call_missing" as const };
        sourceCallId = call.id;
        callOutcome = call.outcome;
        phone = call.caller_number;
        dedupeKey = `call:${call.id}`;
        context.call_id = call.id;
        context.outcome = call.outcome;
        context.started_at = call.started_at.toISOString();
      }

      // Handoff umí i kontakt bez čísla; ostatní workflow číslo potřebují.
      if (!phone && workflow.action !== "crm_handoff") return { kind: "phone_missing" as const };

      const scenario = input.scenario
        ? workflow.action === "whatsapp"
          ? (WHATSAPP_SCENARIOS as readonly string[]).includes(input.scenario)
            ? input.scenario
            : null
          : workflow.action === "outbound_call"
            ? (OUTBOUND_CALL_SCENARIOS as readonly string[]).includes(input.scenario)
              ? input.scenario
              : null
            : null
        : null;
      if (input.scenario && !scenario) return { kind: "bad_scenario" as const };

      // Termín má přednost před prodlevou i před „hned“. U workflow E je to
      // čas, kdy se má hovor uskutečnit; do té doby jde spuštění zrušit.
      // U workflow C je to slot, který se ověří proti otevírací době.
      let when: Date | null = null;
      if (input.when) {
        when = new Date(input.when);
        if (Number.isNaN(when.getTime())) return { kind: "bad_when" as const };
        if (when.getTime() <= Date.now()) return { kind: "past_when" as const };
      }
      if (workflow.action === "appointment") {
        if (!when) return { kind: "bad_when" as const };
        if (!isBookableSlot(slotSettings, when, new Date())) return { kind: "bad_slot" as const };
        context.service = input.service?.trim() || slotSettings.services[0];
        context.message = input.message?.trim() || null;
        context.notes = input.notes?.trim() || null;
        context.starts_at = when.toISOString();
      }
      if (workflow.action === "outbound_call") {
        context.purpose = input.purpose?.trim() || null;
        context.scenario = scenario;
      } else if (scenario) {
        context.scenario = scenario;
      }
      if (workflow.action === "crm_handoff") {
        context.summary = input.summary?.trim() || null;
        context.priority = input.priority ?? "normal";
      }
      if (when) context.when = when.toISOString();

      // Termín (C) se zakládá hned na zvolený budoucí čas; spouštět workflow
      // až v okamžiku termínu by znamenalo rezervovat už probíhající slot.
      // Naopak připomínka (E) se má provést právě `when`.
      const runAt =
        workflow.action === "appointment"
          ? input.runNow === false
            ? new Date(Date.now() + config.delay_seconds * 1000)
            : new Date()
          : when
            ? when
            : input.runNow === false
              ? new Date(Date.now() + config.delay_seconds * 1000)
              : new Date();
      const created = await createRun(q, {
        clientId: input.clientId,
        workflowKey: workflow.key,
        triggerType: sourceCallId
          ? callOutcome === "missed"
            ? "call.missed"
            : "call.completed"
          : "manual",
        dedupeKey,
        sourceChannel: sourceCallId ? "call" : "manual",
        sourceId: sourceCallId,
        phone,
        contactName,
        context,
        runAt,
        maxAttempts: config.max_attempts,
      });
      if (!created.created) return { kind: created.reason } as const;

      await writeAudit(q, req.user!, {
        action: "automation.trigger",
        entityType: "automation_run",
        entityId: created.id,
        clientId: input.clientId,
        changes: { workflow_key: workflow.key, source: sourceCallId ? "call" : "manual" },
      });
      return { kind: "created" as const, runId: created.id };
    });

    if (result.kind === "client_missing") {
      res.status(404).json({ error: "Klient nebyl nalezen." });
      return;
    }
    if (result.kind === "call_missing") {
      res.status(404).json({ error: "Hovor nebyl nalezen." });
      return;
    }
    if (result.kind === "feature_disabled") {
      res.status(403).json({ error: "Workflow nemá povolenou simulaci. Zapněte funkci i konfiguraci." });
      return;
    }
    if (result.kind === "bad_slot") {
      res.status(409).json({ error: "Zvolený čas není volný slot v otevírací době." });
      return;
    }
    if (result.kind === "channel_disabled") {
      res.status(403).json({ error: "Kanál workflow nemá povolenou simulaci. Zapněte i funkci kanálu." });
      return;
    }
    if (result.kind === "bad_when") {
      res.status(400).json({ error: "Termín není platné datum." });
      return;
    }
    if (result.kind === "past_when") {
      res.status(400).json({ error: "Termín musí být v budoucnosti." });
      return;
    }
    if (result.kind === "bad_scenario") {
      res.status(400).json({ error: "Neznámý simulační scénář." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(409).json({ error: "Workflow není zapnuté v konfiguraci klienta." });
      return;
    }
    if (result.kind === "phone_missing") {
      res.status(400).json({ error: "Chybí telefonní číslo příjemce." });
      return;
    }
    if (result.kind === "duplicate" || result.kind === "followup_exists") {
      res.status(409).json({ error: "K této interakci už existuje follow-up." });
      return;
    }

    if (result.kind !== "created") {
      res.status(500).json({ error: "Spuštění se nepodařilo založit." });
      return;
    }
    const drained = await drainAutomations({ limit: 5 });
    const detail = await withTenant(ctxOf(req.user!), (q) => getRun(q, input.clientId, result.runId));
    res.status(201).json({ run: detail?.run ?? null, steps: detail?.steps ?? [], drain: drained });
  } catch (error) {
    next(error);
  }
});

/** Detail spuštění s časovou osou kroků. */
automationsRouter.get("/runs/:id", async (req, res, next) => {
  try {
    const parsed = clientQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const detail = await withTenant(ctxOf(req.user!), (q) =>
      getRun(q, parsed.data.clientId, String(req.params.id)),
    );
    if (!detail) {
      res.status(404).json({ error: "Spuštění nebylo nalezeno." });
      return;
    }
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

automationsRouter.post("/runs/:id/cancel", async (req, res, next) => {
  await runAction(req, res, next, "cancel");
});

automationsRouter.post("/runs/:id/retry", async (req, res, next) => {
  await runAction(req, res, next, "retry");
});

automationsRouter.post("/runs/:id/run-now", async (req, res, next) => {
  await runAction(req, res, next, "run-now");
});

/**
 * Společná obsluha akcí. Přechod je podmíněný `UPDATE … WHERE status = …`;
 * kdo prohraje souběh, dostane 409, ne falešné 200.
 */
async function runAction(
  req: Request,
  res: Response,
  next: NextFunction,
  action: "cancel" | "retry" | "run-now",
) {
  try {
    const clientId = String(req.query.clientId ?? "");
    if (!z.string().uuid().safeParse(clientId).success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const existing = await one<{ status: string }>(
        q,
        `SELECT status FROM automation_runs WHERE id = $1 AND client_id = $2`,
        [String(req.params.id), clientId],
      );
      if (!existing) return { kind: "missing" as const };

      if (action === "cancel") {
        const changed = await cancelRun(q, String(req.params.id), "Zrušeno administrátorem.");
        return changed ? { kind: "ok" as const } : { kind: "conflict" as const, status: existing.status };
      }
      if (action === "retry") {
        const changed = await retryRun(q, String(req.params.id));
        return changed ? { kind: "ok" as const, detail: await getRun(q, clientId, String(req.params.id)) } : { kind: "conflict" as const, status: existing.status };
      }
      const changed = await runNow(q, String(req.params.id));
      return changed ? { kind: "ok" as const } : { kind: "conflict" as const, status: existing.status };
    });

    if (result.kind === "missing") {
      res.status(404).json({ error: "Spuštění nebylo nalezeno." });
      return;
    }
    if (result.kind === "conflict") {
      const message =
        action === "retry"
          ? "Opakovat lze jen spuštění ve stavu failed."
          : action === "cancel"
            ? "Zrušit lze jen naplánované spuštění."
            : "Spustit hned lze jen naplánované spuštění.";
      res.status(409).json({ error: message, status: result.status });
      return;
    }

    // Provedení hned po akci, aby UI nemuselo čekat na ticker.
    const drained = action === "run-now" ? await drainAutomations({ limit: 5 }) : null;
    const detail = await withTenant(ctxOf(req.user!), (q) => getRun(q, clientId, String(req.params.id)));
    res.json({ run: detail?.run ?? null, steps: detail?.steps ?? [], drain: drained });
  } catch (error) {
    next(error);
  }
}

async function writeAudit(
  q: QueryFn,
  user: SessionUser,
  input: {
    action: string;
    entityType: string;
    entityId?: string | null;
    clientId: string;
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
      input.clientId,
      JSON.stringify(input.changes ?? {}),
    ],
  );
}
