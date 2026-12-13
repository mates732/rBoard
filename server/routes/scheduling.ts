/**
 * Administrátorské API pro termíny a interní CRM handoffy (Fáze 2D, Stage 4).
 *
 * Vše je simulace uvnitř produktu: žádný externí kalendář, žádné CRM, žádné
 * odesílání kontaktů. Route jen volá služby `appointments.ts` a
 * `crm-handoffs.ts`, takže validace, idempotence i historie zůstávají na
 * jednom místě.
 */
import { randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { one, withTenant, type QueryFn } from "../db";
import { requireAdmin, type SessionUser } from "../auth";
import {
  cancelAppointment,
  confirmAppointment,
  createAppointment,
  isBookableSlot,
  listSlots,
  parseSlotSettings,
  rescheduleAppointment,
  type AppointmentRow,
} from "../appointments";
import { createHandoff, updateHandoff, type HandoffStatus } from "../crm-handoffs";

export const appointmentsRouter = Router();
appointmentsRouter.use(requireAdmin);

export const crmRouter = Router();
crmRouter.use(requireAdmin);

const ctxOf = (user: SessionUser) => ({ userId: user.id, role: "admin" as const, clientId: null });
const clientIdSchema = z.string().uuid();

const createSchema = z
  .object({
    clientId: clientIdSchema,
    contactPhone: z.string().trim().min(6).max(20),
    contactName: z.string().trim().max(120).optional(),
    service: z.string().trim().min(2).max(120).optional(),
    startsAt: z.string().trim().min(10).max(40),
    notes: z.string().trim().max(2000).optional(),
    assistantId: z.string().uuid().nullable().optional(),
  })
  .strict();

const rescheduleSchema = z
  .object({
    clientId: clientIdSchema,
    startsAt: z.string().trim().min(10).max(40),
  })
  .strict();

const transitionSchema = z.object({ clientId: clientIdSchema }).strict();
const cancelSchema = z
  .object({ clientId: clientIdSchema, reason: z.string().trim().max(200).optional() })
  .strict();

const handoffSchema = z
  .object({
    clientId: clientIdSchema,
    contactName: z.string().trim().max(120).optional(),
    contactPhone: z.string().trim().max(20).optional(),
    summary: z.string().trim().min(3).max(2000),
    priority: z.enum(["normal", "high"]).optional(),
    assignedTo: z.string().trim().max(120).optional(),
  })
  .strict();

const handoffUpdateSchema = z
  .object({
    clientId: clientIdSchema,
    status: z.enum(["new", "assigned", "in_progress", "closed"]).optional(),
    assignedTo: z.string().trim().max(120).nullable().optional(),
    priority: z.enum(["normal", "high"]).optional(),
    /** Verze, kterou klient viděl – chrání proti tichému přepsání. */
    version: z.number().int().min(0).optional(),
  })
  .strict();

type Dto = {
  id: string;
  clientId: string;
  contactName: string | null;
  contactPhone: string | null;
  service?: string;
  startsAt?: string;
  endsAt?: string;
  status: string;
  source?: string;
  notes?: string | null;
  cancelReason?: string | null;
  summary?: string;
  priority?: string;
  assignedTo?: string | null;
  dataOrigin: string;
  createdAt: string;
  updatedAt: string;
};

function appointmentDto(row: AppointmentRow): Dto {
  return {
    id: row.id,
    clientId: row.client_id,
    contactName: row.contact_name,
    contactPhone: row.contact_phone,
    service: row.service,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    status: row.status,
    source: row.source,
    notes: row.notes,
    cancelReason: row.cancel_reason,
    dataOrigin: row.data_origin,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const APPOINTMENT_COLUMNS = `id, client_id, assistant_id, contact_name, contact_phone,
  service, starts_at, ends_at, status, source, notes, rescheduled_from,
  cancel_reason, idempotency_key, data_origin, created_by, created_at, updated_at`;

/** Otevírací doba a služby pro formulář. `settings` čte konfigurace workflow C. */
async function slotSettingsFor(q: QueryFn, clientId: string) {
  const config = await one<{ settings: Record<string, unknown> | null; enabled: boolean }>(
    q,
    `SELECT settings, enabled FROM client_automations
      WHERE client_id = $1 AND workflow_key = 'appointment_booking'`,
    [clientId],
  );
  return { settings: parseSlotSettings(config?.settings), configured: Boolean(config?.enabled) };
}

appointmentsRouter.get("/slots", async (req, res, next) => {
  try {
    const parsed = z.object({ clientId: clientIdSchema }).safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const data = await withTenant(ctxOf(req.user!), async (q) => {
      const { settings, configured } = await slotSettingsFor(q, parsed.data.clientId);
      const slots = configured ? await listSlots(q, parsed.data.clientId, settings) : [];
      return { settings, configured, slots: slots.map((slot) => slot.toISOString()) };
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

appointmentsRouter.get("/", async (req, res, next) => {
  try {
    const parsed = z
      .object({
        clientId: clientIdSchema,
        status: z.string().trim().max(20).optional(),
      })
      .safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const rows = await withTenant(ctxOf(req.user!), (q) =>
      q<AppointmentRow>(
        `SELECT ${APPOINTMENT_COLUMNS} FROM appointments
          WHERE client_id = $1 AND ($2::text IS NULL OR status = $2)
          ORDER BY starts_at DESC, id DESC
          LIMIT 200`,
        [parsed.data.clientId, parsed.data.status ?? null],
      ),
    );
    res.json({ appointments: rows.map(appointmentDto), simulationOnly: true });
  } catch (error) {
    next(error);
  }
});

appointmentsRouter.post("/", async (req, res, next) => {
  try {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatný termín." });
      return;
    }
    const input = parsed.data;
    const startsAt = new Date(input.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      res.status(400).json({ error: "Termín nemá platný začátek." });
      return;
    }
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const { settings, configured } = await slotSettingsFor(q, input.clientId);
      if (!configured) return { kind: "not_configured" as const };
      if (!isBookableSlot(settings, startsAt, new Date())) return { kind: "bad_slot" as const };
      return createAppointment(q, {
        clientId: input.clientId,
        assistantId: input.assistantId ?? null,
        contactName: input.contactName ?? null,
        contactPhone: input.contactPhone,
        service: input.service || settings.services[0],
        startsAt,
        durationMinutes: settings.slot_minutes,
        source: "admin",
        notes: input.notes ?? null,
        idempotencyKey: `manual:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "admin",
        createdBy: req.user!.id,
        settings,
      });
    });
    if (result.kind === "not_configured") {
      res.status(409).json({ error: "Workflow rezervací není nakonfigurované." });
      return;
    }
    if (result.kind === "bad_slot") {
      res.status(409).json({ error: "Zvolený čas není volný slot v otevírací době." });
      return;
    }
    if (result.kind === "slot_taken") {
      res.status(409).json({ error: "Tento termín už je obsazený." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.reason });
      return;
    }
    res.status(201).json({ appointment: appointmentDto(result.appointment) });
  } catch (error) {
    next(error);
  }
});

appointmentsRouter.post("/:id/confirm", async (req, res, next) => {
  try {
    const parsed = transitionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const row = await withTenant(ctxOf(req.user!), (q) =>
      confirmAppointment(q, { clientId: parsed.data.clientId, id: req.params.id, actor: "admin" }),
    );
    if (!row) {
      res.status(409).json({ error: "Potvrdit jde jen žádost, která ještě není potvrzená." });
      return;
    }
    res.json({ appointment: appointmentDto(row) });
  } catch (error) {
    next(error);
  }
});

appointmentsRouter.post("/:id/cancel", async (req, res, next) => {
  try {
    const parsed = cancelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const row = await withTenant(ctxOf(req.user!), (q) =>
      cancelAppointment(q, {
        clientId: parsed.data.clientId,
        id: req.params.id,
        reason: parsed.data.reason ?? null,
        actor: "admin",
      }),
    );
    if (!row) {
      res.status(409).json({ error: "Zrušit jde jen aktivní termín." });
      return;
    }
    res.json({ appointment: appointmentDto(row) });
  } catch (error) {
    next(error);
  }
});

appointmentsRouter.post("/:id/reschedule", async (req, res, next) => {
  try {
    const parsed = rescheduleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatný přesun termínu." });
      return;
    }
    const startsAt = new Date(parsed.data.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      res.status(400).json({ error: "Nový termín nemá platný začátek." });
      return;
    }
    const result = await withTenant(ctxOf(req.user!), async (q) => {
      const { settings } = await slotSettingsFor(q, parsed.data.clientId);
      if (!isBookableSlot(settings, startsAt, new Date())) return { kind: "bad_slot" as const };
      return rescheduleAppointment(q, {
        clientId: parsed.data.clientId,
        id: req.params.id,
        startsAt,
        durationMinutes: settings.slot_minutes,
        idempotencyKey: `reschedule:${req.params.id}:${startsAt.toISOString()}`,
        actor: "admin",
        settings,
      });
    });
    if (result.kind === "bad_slot") {
      res.status(409).json({ error: "Nový čas není volný slot v otevírací době." });
      return;
    }
    if (result.kind === "not_found") {
      res.status(409).json({ error: "Přesunout jde jen aktivní termín." });
      return;
    }
    if (result.kind === "slot_taken") {
      res.status(409).json({ error: "Nový termín už je obsazený." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.reason });
      return;
    }
    res.json({ appointment: appointmentDto(result.appointment) });
  } catch (error) {
    next(error);
  }
});

crmRouter.get("/handoffs", async (req, res, next) => {
  try {
    const parsed = z
      .object({ clientId: clientIdSchema, status: z.string().trim().max(20).optional() })
      .safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Chybí platné clientId." });
      return;
    }
    const rows = await withTenant(ctxOf(req.user!), (q) =>
      q<{
        id: string;
        contact_name: string | null;
        contact_phone: string | null;
        summary: string;
        source_channel: string | null;
        status: string;
        assigned_to: string | null;
        priority: string;
        data_origin: string;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT id, contact_name, contact_phone, summary, source_channel, status,
                assigned_to, priority, data_origin, created_at, updated_at
           FROM crm_handoffs
          WHERE client_id = $1 AND ($2::text IS NULL OR status = $2)
          ORDER BY (priority = 'high') DESC, created_at DESC
          LIMIT 200`,
        [parsed.data.clientId, parsed.data.status ?? null],
      ),
    );
    res.json({
      handoffs: rows.map((row) => ({
        id: row.id,
        contactName: row.contact_name,
        contactPhone: row.contact_phone,
        summary: row.summary,
        sourceChannel: row.source_channel,
        status: row.status,
        assignedTo: row.assigned_to,
        priority: row.priority,
        dataOrigin: row.data_origin,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      })),
      simulationOnly: true,
    });
  } catch (error) {
    next(error);
  }
});

crmRouter.post("/handoffs", async (req, res, next) => {
  try {
    const parsed = handoffSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatný handoff." });
      return;
    }
    const input = parsed.data;
    const result = await withTenant(ctxOf(req.user!), (q) =>
      createHandoff(q, {
        clientId: input.clientId,
        contactName: input.contactName ?? null,
        contactPhone: input.contactPhone ?? null,
        summary: input.summary,
        sourceChannel: "manual",
        priority: input.priority ?? "normal",
        assignedTo: input.assignedTo ?? null,
        idempotencyKey: `manual:${randomUUID()}`,
        dataOrigin: "mock",
        actor: "admin",
        createdBy: req.user!.id,
      }),
    );
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.reason });
      return;
    }
    res.status(201).json({ handoff: { id: result.handoff.id, status: result.handoff.status } });
  } catch (error) {
    next(error);
  }
});

crmRouter.patch("/handoffs/:id", async (req, res, next) => {
  try {
    const parsed = handoffUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatná změna handoffu." });
      return;
    }
    const row = await withTenant(ctxOf(req.user!), (q) =>
      updateHandoff(q, {
        clientId: parsed.data.clientId,
        id: req.params.id,
        status: parsed.data.status as HandoffStatus | undefined,
        assignedTo: parsed.data.assignedTo,
        priority: parsed.data.priority,
        expectedVersion: parsed.data.version,
        actor: "admin",
      }),
    );
    if (!row) {
      res.status(409).json({ error: "Tento přechod stavu není povolený." });
      return;
    }
    res.json({ handoff: { id: row.id, status: row.status, assignedTo: row.assigned_to, priority: row.priority } });
  } catch (error) {
    next(error);
  }
});

/** Společný error handler, aby se do klienta nedostala surová chyba DB. */
export function schedulingErrorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: "Neplatný vstup." });
    return;
  }
  next(error);
}
