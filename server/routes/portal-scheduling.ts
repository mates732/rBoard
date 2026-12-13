/**
 * Klientské API pro termíny a stav požadavků (Fáze 2D, Stage 4).
 *
 * Klient vidí jen svoje data – `client_id` se bere ze session, nikdy z těla
 * požadavku. Vypnutá funkce zavře i přímé API, ne jen menu.
 *
 * Všechno je simulace: žádný externí kalendář, žádné odesílání potvrzení
 * zákazníkovi mimo simulátor. Notifikace k termínu vzniká jen v administraci
 * a je označená jako simulovaná.
 */
import { Router } from "express";
import { z } from "zod";
import { one, withTenant, type QueryFn } from "../db";
import { requireClient, type SessionUser } from "../auth";
import { automationAccess, type FeatureKey } from "../features";
import { FEATURES } from "../features";
import { normalizeIdempotencyKey } from "../sms";
import {
  cancelAppointment,
  createAppointment,
  isBookableSlot,
  listSlots,
  parseSlotSettings,
  rescheduleAppointment,
  type AppointmentRow,
} from "../appointments";

export const portalAppointmentsRouter = Router();
portalAppointmentsRouter.use(requireClient);

export const portalHandoffsRouter = Router();
portalHandoffsRouter.use(requireClient);

const ctxOf = (user: SessionUser) => ({
  userId: user.id,
  role: "client" as const,
  clientId: user.clientId!,
});

const createSchema = z
  .object({
    startsAt: z.string().trim().min(10).max(40),
    service: z.string().trim().min(2).max(120).optional(),
    notes: z.string().trim().max(2000).optional(),
    contactName: z.string().trim().max(120).optional(),
    contactPhone: z.string().trim().min(6).max(20).optional(),
  })
  .strict();

const rescheduleSchema = z
  .object({ startsAt: z.string().trim().min(10).max(40) })
  .strict();

const APPOINTMENT_COLUMNS = `id, client_id, assistant_id, contact_name, contact_phone,
  service, starts_at, ends_at, status, source, notes, rescheduled_from,
  cancel_reason, idempotency_key, data_origin, created_by, created_at, updated_at`;

function dto(row: AppointmentRow) {
  return {
    id: row.id,
    contactName: row.contact_name,
    service: row.service,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    status: row.status,
    source: row.source,
    notes: row.notes,
    cancelReason: row.cancel_reason,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Přístup k termínům. `automationAccess` vrací `simulation`, jen když je
 * funkce zapnutá a klient je v simulaci; `live` v této etapě neexistuje.
 */
async function access(q: QueryFn, clientId: string): Promise<boolean> {
  return (await automationAccess(q, clientId, FEATURES.appointmentBooking as FeatureKey)) === "simulation";
}

/** Volná nastavení slotů. `configured=false` znamená, že admin nic nenastavil. */
async function settingsFor(q: QueryFn, clientId: string) {
  const config = await one<{ settings: Record<string, unknown> | null; enabled: boolean }>(
    q,
    `SELECT settings, enabled FROM client_automations
      WHERE client_id = $1 AND workflow_key = 'appointment_booking'`,
    [clientId],
  );
  return { settings: parseSlotSettings(config?.settings), configured: Boolean(config?.enabled) };
}

portalAppointmentsRouter.get("/slots", async (req, res, next) => {
  try {
    const ctx = ctxOf(req.user!);
    const data = await withTenant(ctx, async (q) => {
      if (!(await access(q, ctx.clientId))) return null;
      const { settings, configured } = await settingsFor(q, ctx.clientId);
      const slots = configured ? await listSlots(q, ctx.clientId, settings) : [];
      return {
        configured,
        slotMinutes: settings.slot_minutes,
        services: settings.services,
        slots: slots.slice(0, 80).map((slot) => slot.toISOString()),
      };
    });
    if (!data) {
      res.status(403).json({ error: "Rezervace termínů nejsou pro váš účet zapnuté." });
      return;
    }
    res.json(data);
  } catch (error) {
    next(error);
  }
});

portalAppointmentsRouter.get("/", async (req, res, next) => {
  try {
    const ctx = ctxOf(req.user!);
    const rows = await withTenant(ctx, async (q) => {
      if (!(await access(q, ctx.clientId))) return null;
      return q<AppointmentRow>(
        `SELECT ${APPOINTMENT_COLUMNS} FROM appointments
          WHERE client_id = $1
          ORDER BY (status IN ('requested','confirmed')) DESC, starts_at DESC, id DESC
          LIMIT 100`,
        [ctx.clientId],
      );
    });
    if (!rows) {
      res.status(403).json({ error: "Rezervace termínů nejsou pro váš účet zapnuté." });
      return;
    }
    res.json({ appointments: rows.map(dto), simulationOnly: true });
  } catch (error) {
    next(error);
  }
});

portalAppointmentsRouter.post("/", async (req, res, next) => {
  try {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Neplatná žádost o termín." });
      return;
    }
    const startsAt = new Date(parsed.data.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      res.status(400).json({ error: "Termín nemá platný začátek." });
      return;
    }
    let requestKey: string;
    try {
      requestKey = normalizeIdempotencyKey(req.get("Idempotency-Key"));
    } catch {
      res.status(400).json({ error: "Neplatný Idempotency-Key." });
      return;
    }
    const ctx = ctxOf(req.user!);
    const result = await withTenant(ctx, async (q) => {
      if (!(await access(q, ctx.clientId))) return { kind: "forbidden" as const };
      const { settings, configured } = await settingsFor(q, ctx.clientId);
      if (!configured) return { kind: "not_configured" as const };
      if (!isBookableSlot(settings, startsAt, new Date())) return { kind: "bad_slot" as const };

      const client = await one<{ contact_name: string | null; phone: string | null }>(
        q,
        `SELECT contact_name, phone FROM clients WHERE id = $1`,
        [ctx.clientId],
      );
      const phone = parsed.data.contactPhone?.trim() || client?.phone || "";
      return createAppointment(q, {
        clientId: ctx.clientId,
        contactName: parsed.data.contactName ?? client?.contact_name ?? null,
        contactPhone: phone,
        service: parsed.data.service || settings.services[0],
        startsAt,
        durationMinutes: settings.slot_minutes,
        source: "portal",
        notes: parsed.data.notes ?? null,
        // Klíč posílá prohlížeč; drží dvojklik i opakování po výpadku sítě.
        idempotencyKey: `portal:${ctx.clientId}:${requestKey}`,
        dataOrigin: "mock",
        actor: "client",
        createdBy: ctx.userId,
        settings,
      });
    });

    if (result.kind === "forbidden") {
      res.status(403).json({ error: "Rezervace termínů nejsou pro váš účet zapnuté." });
      return;
    }
    if (result.kind === "not_configured") {
      res.status(409).json({ error: "Rezervace ještě není nastavená." });
      return;
    }
    if (result.kind === "bad_slot") {
      res.status(409).json({ error: "Zvolený čas už není v nabídce." });
      return;
    }
    if (result.kind === "slot_taken") {
      res.status(409).json({ error: "Termín právě někdo obsadil. Vyberte jiný." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.reason });
      return;
    }
    res.status(201).json({ appointment: dto(result.appointment) });
  } catch (error) {
    next(error);
  }
});

portalAppointmentsRouter.post("/:id/cancel", async (req, res, next) => {
  try {
    const ctx = ctxOf(req.user!);
    const row = await withTenant(ctx, async (q) => {
      if (!(await access(q, ctx.clientId))) return { kind: "forbidden" as const };
      const updated = await cancelAppointment(q, {
        clientId: ctx.clientId,
        id: req.params.id,
        reason: "Zrušeno klientem",
        actor: "client",
      });
      return updated ? { kind: "ok" as const, row: updated } : { kind: "conflict" as const };
    });
    if (row.kind === "forbidden") {
      res.status(403).json({ error: "Rezervace termínů nejsou pro váš účet zapnuté." });
      return;
    }
    if (row.kind === "conflict") {
      res.status(409).json({ error: "Zrušit jde jen aktivní termín." });
      return;
    }
    res.json({ appointment: dto(row.row) });
  } catch (error) {
    next(error);
  }
});

portalAppointmentsRouter.post("/:id/reschedule", async (req, res, next) => {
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
    let requestKey: string;
    try {
      requestKey = normalizeIdempotencyKey(req.get("Idempotency-Key"));
    } catch {
      res.status(400).json({ error: "Neplatný Idempotency-Key." });
      return;
    }
    const ctx = ctxOf(req.user!);
    const result = await withTenant(ctx, async (q) => {
      if (!(await access(q, ctx.clientId))) return { kind: "forbidden" as const };
      const { settings } = await settingsFor(q, ctx.clientId);
      if (!isBookableSlot(settings, startsAt, new Date())) return { kind: "bad_slot" as const };
      return rescheduleAppointment(q, {
        clientId: ctx.clientId,
        id: req.params.id,
        startsAt,
        durationMinutes: settings.slot_minutes,
        idempotencyKey: `portal-reschedule:${req.params.id}:${requestKey}`,
        actor: "client",
        settings,
      });
    });
    if (result.kind === "forbidden") {
      res.status(403).json({ error: "Rezervace termínů nejsou pro váš účet zapnuté." });
      return;
    }
    if (result.kind === "bad_slot") {
      res.status(409).json({ error: "Nový čas už není v nabídce." });
      return;
    }
    if (result.kind === "not_found") {
      res.status(409).json({ error: "Přesunout jde jen aktivní termín." });
      return;
    }
    if (result.kind === "slot_taken") {
      res.status(409).json({ error: "Nový termín právě někdo obsadil." });
      return;
    }
    if (result.kind === "invalid") {
      res.status(400).json({ error: result.reason });
      return;
    }
    res.json({ appointment: dto(result.appointment) });
  } catch (error) {
    next(error);
  }
});

/**
 * Stav požadavků (handoffů) pro klienta. Záměrně bez interního přiřazení,
 * poznámek a historie zaměstnanců – klient vidí jen to, co se ho týká.
 */
portalHandoffsRouter.get("/", async (req, res, next) => {
  try {
    const ctx = ctxOf(req.user!);
    const data = await withTenant(ctx, async (q) => {
      const mode = await automationAccess(q, ctx.clientId, FEATURES.crmHandoffs as FeatureKey);
      if (mode !== "simulation") return null;
      return q<{
        id: string;
        summary: string;
        status: string;
        priority: string;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT id, summary, status, priority, created_at, updated_at
           FROM crm_handoffs
          WHERE client_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 50`,
        [ctx.clientId],
      );
    });
    if (!data) {
      res.status(403).json({ error: "Přehled požadavků není pro váš účet zapnutý." });
      return;
    }
    res.json({
      handoffs: data.map((row) => ({
        id: row.id,
        // Souhrn je náš text, ne přepis hovoru; klient ho smí vidět.
        summary: row.summary,
        status: row.status,
        priority: row.priority,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      })),
      simulationOnly: true,
    });
  } catch (error) {
    next(error);
  }
});
