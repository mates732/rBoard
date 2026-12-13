/**
 * Interní termíny (Fáze 2D, workflow C).
 *
 * Služba je nezávislá na enginu: používá ji administrace, portál i workflow.
 * Nikde nevolá síť ani externí kalendář – volné sloty počítá z konfigurace
 * workflow a z aktivních termínů. Uložená není žádná tabulka obsazenosti;
 * jediným zdrojem pravdy je `appointments`.
 *
 * Časy se počítají v Europe/Prague, protože otevírací hodina je místní pojem.
 * Databáze i API pracují s absolutním okamžikem (`timestamptz`).
 */
import { one, type QueryFn } from "./db";
import { normalizeContactName, normalizeRecipientPhone } from "./outbound-calls";

export type AppointmentStatus = "requested" | "confirmed" | "cancelled" | "completed" | "no_show";
export type AppointmentSource = "automation" | "portal" | "admin";
export type NotifyChannel = "none" | "sms" | "whatsapp";

export type SlotSettings = {
  slot_minutes: number;
  horizon_days: number;
  min_lead_minutes: number;
  /** ISO den v týdnu (1 = pondělí) → [od, do] v místním čase, null = zavřeno. */
  hours: Record<string, [number, number] | null>;
  services: string[];
  notify_channel: NotifyChannel;
};

export class AppointmentValidationError extends Error {}

const TIME_ZONE = "Europe/Prague";

/** Výchozí jednomístný kalendář. Admin ho může přepsat v konfiguraci. */
export const DEFAULT_SLOT_SETTINGS: SlotSettings = {
  slot_minutes: 30,
  horizon_days: 14,
  min_lead_minutes: 60,
  hours: {
    "1": [9, 17],
    "2": [9, 17],
    "3": [9, 17],
    "4": [9, 17],
    "5": [9, 15],
    "6": null,
    "7": null,
  },
  services: ["Konzultace"],
  notify_channel: "none",
};

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
};

/**
 * Defenzivní čtení konfigurace. Neznámé klíče se zahazují, čísla se ořezávají
 * do bezpečného rozsahu. Nikdy nevrací `undefined` – volající nemá řešit
 * polovinu nastavení.
 */
export function parseSlotSettings(raw: unknown): SlotSettings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const hoursInput = (input.hours && typeof input.hours === "object" ? input.hours : {}) as Record<string, unknown>;
  const hours: Record<string, [number, number] | null> = {};
  for (let day = 1; day <= 7; day += 1) {
    const value = hoursInput[String(day)];
    if (Array.isArray(value) && value.length === 2) {
      const from = clampInt(value[0], 0, 23, 9);
      const to = clampInt(value[1], 1, 24, 17);
      hours[String(day)] = from < to ? [from, to] : null;
    } else {
      hours[String(day)] = DEFAULT_SLOT_SETTINGS.hours[String(day)] ?? null;
    }
  }
  const notify = String(input.notify_channel ?? "none");
  const services = Array.isArray(input.services)
    ? input.services
        .map((item) => String(item ?? "").trim())
        .filter((item) => item.length >= 2 && item.length <= 120)
        .slice(0, 20)
    : DEFAULT_SLOT_SETTINGS.services;
  return {
    slot_minutes: clampInt(input.slot_minutes, 15, 240, DEFAULT_SLOT_SETTINGS.slot_minutes),
    horizon_days: clampInt(input.horizon_days, 1, 60, DEFAULT_SLOT_SETTINGS.horizon_days),
    min_lead_minutes: clampInt(input.min_lead_minutes, 0, 10_080, DEFAULT_SLOT_SETTINGS.min_lead_minutes),
    hours,
    services: services.length ? services : DEFAULT_SLOT_SETTINGS.services,
    notify_channel: notify === "sms" || notify === "whatsapp" ? notify : "none",
  };
}

/** Posun zóny v daném okamžiku v milisekundách (kladný východně od UTC). */
function timeZoneOffset(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
    .formatToParts(date)
    .reduce<Record<string, string>>((acc, part) => {
      acc[part.type] = part.value;
      return acc;
    }, {});
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - date.getTime();
}

/** Místní (prague) datum a hodina → absolutní okamžik. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offset = timeZoneOffset(new Date(guess), TIME_ZONE);
  return new Date(guess - offset);
}

/** Absolutní okamžik → místní den v týdnu (1–7), hodina a minuta. */
export function localParts(date: Date): { weekday: number; year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
    .formatToParts(date)
    .reduce<Record<string, string>>((acc, part) => {
      acc[part.type] = part.value;
      return acc;
    }, {});
  const weekdayRaw = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, weekday: "short" }).format(date);
  const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return {
    weekday: weekdayMap[weekdayRaw] ?? 1,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

/**
 * Volné sloty v okně. `busy` jsou začátky aktivních termínů; porovnává se
 * přesná shoda, protože kalendář je jednomístný a slot má pevnou délku.
 */
export function freeSlots(
  settings: SlotSettings,
  options: { now: Date; from?: Date; to?: Date; busy?: Date[] },
): Date[] {
  const busyKeys = new Set((options.busy ?? []).map((date) => date.toISOString()));
  const earliest = new Date(options.now.getTime() + settings.min_lead_minutes * 60_000);
  const from = options.from && options.from > earliest ? options.from : earliest;
  const horizon = new Date(options.now.getTime() + settings.horizon_days * 24 * 60 * 60_000);
  const to = options.to && options.to < horizon ? options.to : horizon;

  const slots: Date[] = [];
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()) - 2 * 24 * 60 * 60_000);
  for (let dayIndex = 0; dayIndex < settings.horizon_days + 3; dayIndex += 1) {
    const dayDate = new Date(cursor.getTime() + dayIndex * 24 * 60 * 60_000);
    const local = localParts(dayDate);
    const window = settings.hours[String(local.weekday)] ?? null;
    if (!window) continue;
    const [openHour, closeHour] = window;
    for (let minutes = openHour * 60; minutes + settings.slot_minutes <= closeHour * 60; minutes += settings.slot_minutes) {
      const slot = zonedToUtc(local.year, local.month, local.day, Math.floor(minutes / 60), minutes % 60);
      if (slot < from || slot > to) continue;
      if (busyKeys.has(slot.toISOString())) continue;
      slots.push(slot);
    }
  }
  return slots.sort((a, b) => a.getTime() - b.getTime());
}

/**
 * Leží čas přesně na mřížce otevírací doby? Tuhle část potřebuje i engine
 * v okamžiku provedení: minimální předstih už tehdy uplynul, ale slot pořád
 * musí být platný. Zákaznická a administrativní kontrola používá
 * `isBookableSlot`, která přidává i předstih.
 */
export function isSlotOnGrid(settings: SlotSettings, startsAt: Date): boolean {
  if (Number.isNaN(startsAt.getTime())) return false;
  const local = localParts(startsAt);
  const window = settings.hours[String(local.weekday)] ?? null;
  if (!window) return false;
  const [openHour, closeHour] = window;
  const minutes = local.hour * 60 + local.minute;
  if (minutes < openHour * 60 || minutes + settings.slot_minutes > closeHour * 60) return false;
  return (minutes - openHour * 60) % settings.slot_minutes === 0;
}

/** Je konkrétní čas na mřížce otevírací doby a aspoň v minimálním předstihu? */
export function isBookableSlot(settings: SlotSettings, startsAt: Date, now: Date): boolean {
  if (!isSlotOnGrid(settings, startsAt)) return false;
  return startsAt.getTime() >= now.getTime() + settings.min_lead_minutes * 60_000;
}

export type AppointmentRow = {
  id: string;
  client_id: string;
  assistant_id: string | null;
  contact_name: string | null;
  contact_phone: string;
  service: string;
  starts_at: Date;
  ends_at: Date;
  status: AppointmentStatus;
  source: AppointmentSource;
  notes: string | null;
  rescheduled_from: string | null;
  cancel_reason: string | null;
  idempotency_key: string;
  data_origin: "production" | "mock";
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS = `id, client_id, assistant_id, contact_name, contact_phone, service,
                 starts_at, ends_at, status, source, notes, rescheduled_from,
                 cancel_reason, idempotency_key, data_origin, created_by,
                 created_at, updated_at`;

async function addEvent(
  q: QueryFn,
  input: {
    clientId: string;
    appointmentId: string;
    status: string;
    note: string | null;
    actor: "system" | "client" | "admin";
  },
): Promise<void> {
  await q(
    `INSERT INTO appointment_events (appointment_id, client_id, status, note, actor)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.appointmentId, input.clientId, input.status, input.note, input.actor],
  );
}

export type CreateAppointmentResult =
  | { kind: "created"; appointment: AppointmentRow }
  | { kind: "duplicate"; appointment: AppointmentRow }
  | { kind: "invalid"; reason: string }
  | { kind: "slot_taken" };

/**
 * Založí termín. Idempotence je na klíči, kolize slotu na částečném unikátním
 * indexu – obojí se pozná podle názvu constraintu, ne podle textu chyby.
 */
export async function createAppointment(
  q: QueryFn,
  input: {
    clientId: string;
    assistantId?: string | null;
    contactName?: string | null;
    contactPhone: string;
    service: string;
    startsAt: Date;
    durationMinutes: number;
    source: AppointmentSource;
    notes?: string | null;
    idempotencyKey: string;
    dataOrigin?: "production" | "mock";
    actor: "system" | "client" | "admin";
    createdBy?: string | null;
    settings: SlotSettings;
  },
): Promise<CreateAppointmentResult> {
  let phone: string;
  let contactName: string | null;
  try {
    phone = normalizeRecipientPhone(input.contactPhone);
    contactName = normalizeContactName(input.contactName ?? null);
  } catch {
    return { kind: "invalid", reason: "Kontakt nemá platné telefonní číslo nebo jméno." };
  }
  const service = String(input.service ?? "").trim();
  if (service.length < 2 || service.length > 120) {
    return { kind: "invalid", reason: "Služba musí mít 2 až 120 znaků." };
  }
  if (Number.isNaN(input.startsAt.getTime())) {
    return { kind: "invalid", reason: "Termín nemá platný začátek." };
  }
  const duration = Math.min(240, Math.max(15, Math.round(input.durationMinutes)));
  const endsAt = new Date(input.startsAt.getTime() + duration * 60_000);
  const notes = input.notes?.trim().slice(0, 2000) || null;

  try {
    const row = await one<AppointmentRow>(
      q,
      `INSERT INTO appointments
         (client_id, assistant_id, contact_name, contact_phone, service,
          starts_at, ends_at, status, source, notes, idempotency_key,
          data_origin, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'requested',$8,$9,$10,$11,$12)
       ON CONFLICT (client_id, idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        input.clientId,
        input.assistantId ?? null,
        contactName,
        phone,
        service,
        input.startsAt,
        endsAt,
        input.source,
        notes,
        input.idempotencyKey,
        input.dataOrigin ?? "production",
        input.createdBy ?? null,
      ],
    );

    if (!row) {
      const existing = await one<AppointmentRow>(
        q,
        `SELECT ${COLUMNS} FROM appointments WHERE client_id = $1 AND idempotency_key = $2`,
        [input.clientId, input.idempotencyKey],
      );
      if (existing) return { kind: "duplicate", appointment: existing };
      return { kind: "invalid", reason: "Termín se nepodařilo založit." };
    }

    await addEvent(q, {
      clientId: input.clientId,
      appointmentId: row.id,
      status: "requested",
      note: input.source === "automation" ? "Termín založen automatem." : "Termín založen ručně.",
      actor: input.actor,
    });
    return { kind: "created", appointment: row };
  } catch (error) {
    if ((error as { constraint?: string }).constraint === "appointments_active_slot_idx") {
      return { kind: "slot_taken" };
    }
    throw error;
  }
}

/** Potvrzení jen z `requested`; jiný stav vrátí `null`, ne falešné 200. */
export async function confirmAppointment(
  q: QueryFn,
  input: { clientId: string; id: string; actor: "system" | "client" | "admin" },
): Promise<AppointmentRow | null> {
  const row = await one<AppointmentRow>(
    q,
    `UPDATE appointments
        SET status = 'confirmed', updated_at = now()
      WHERE id = $1 AND client_id = $2 AND status = 'requested'
      RETURNING ${COLUMNS}`,
    [input.id, input.clientId],
  );
  if (!row) return null;
  await addEvent(q, {
    clientId: input.clientId,
    appointmentId: row.id,
    status: "confirmed",
    note: "Termín potvrzen.",
    actor: input.actor,
  });
  return row;
}

export async function cancelAppointment(
  q: QueryFn,
  input: { clientId: string; id: string; reason?: string | null; actor: "system" | "client" | "admin" },
): Promise<AppointmentRow | null> {
  const reason = input.reason?.trim().slice(0, 200) || null;
  const row = await one<AppointmentRow>(
    q,
    `UPDATE appointments
        SET status = 'cancelled', cancel_reason = $3, updated_at = now()
      WHERE id = $1 AND client_id = $2 AND status IN ('requested', 'confirmed')
      RETURNING ${COLUMNS}`,
    [input.id, input.clientId, reason],
  );
  if (!row) return null;
  await addEvent(q, {
    clientId: input.clientId,
    appointmentId: row.id,
    status: "cancelled",
    note: reason ? `Termín zrušen: ${reason}` : "Termín zrušen.",
    actor: input.actor,
  });
  return row;
}

/**
 * Přesun: původní termín se zruší s důvodem `rescheduled` a založí se nový
 * s `rescheduled_from`. Nevzniká druhý aktivní termín a historie zůstává.
 */
export async function rescheduleAppointment(
  q: QueryFn,
  input: {
    clientId: string;
    id: string;
    startsAt: Date;
    durationMinutes: number;
    idempotencyKey: string;
    actor: "system" | "client" | "admin";
    settings: SlotSettings;
  },
): Promise<CreateAppointmentResult | { kind: "not_found" }> {
  const original = await one<AppointmentRow>(
    q,
    `SELECT ${COLUMNS} FROM appointments
      WHERE id = $1 AND client_id = $2 AND status IN ('requested', 'confirmed')`,
    [input.id, input.clientId],
  );
  if (!original) return { kind: "not_found" };

  const moved = await createAppointment(q, {
    clientId: input.clientId,
    assistantId: original.assistant_id,
    contactName: original.contact_name,
    contactPhone: original.contact_phone,
    service: original.service,
    startsAt: input.startsAt,
    durationMinutes: input.durationMinutes,
    source: original.source,
    notes: original.notes,
    idempotencyKey: input.idempotencyKey,
    dataOrigin: original.data_origin,
    actor: input.actor,
    createdBy: original.created_by,
    settings: input.settings,
  });
  if (moved.kind !== "created" && moved.kind !== "duplicate") return moved;

  // Původní termín se ruší až po úspěšném založení nového. Kdyby nový vznikl
  // jako duplicate, znamená to, že přesun už proběhl dřív.
  if (moved.kind === "created") {
    await q(
      `UPDATE appointments
          SET status = 'cancelled', cancel_reason = 'rescheduled', updated_at = now()
        WHERE id = $1 AND client_id = $2 AND status IN ('requested', 'confirmed')`,
      [input.id, input.clientId],
    );
    await addEvent(q, {
      clientId: input.clientId,
      appointmentId: input.id,
      status: "cancelled",
      note: "Termín přesunut na jiný čas.",
      actor: input.actor,
    });
    await q(
      `UPDATE appointments SET rescheduled_from = $3, updated_at = now()
        WHERE id = $1 AND client_id = $2`,
      [moved.appointment.id, input.clientId, input.id],
    );
    // Vracíme řádek po doplnění odkazu. Původní INSERT ho ještě nemá a API by
    // hlásilo `rescheduled_from: null`, i když je v DB správně.
    const fresh = await one<AppointmentRow>(
      q,
      `SELECT ${COLUMNS} FROM appointments WHERE id = $1 AND client_id = $2`,
      [moved.appointment.id, input.clientId],
    );
    if (fresh) return { kind: "created", appointment: fresh };
  }
  return moved;
}

/**
 * Aktivní termíny v okně – pro výpočet slotů i pro přehled. Vrací jen
 * `requested`/`confirmed`; zrušené a dokončené slot neuvolňují v indexu, ale
 * do nabídky nepatří.
 */
export async function activeAppointments(
  q: QueryFn,
  clientId: string,
  from: Date,
  to: Date,
): Promise<AppointmentRow[]> {
  return q<AppointmentRow>(
    `SELECT ${COLUMNS} FROM appointments
      WHERE client_id = $1
        AND starts_at >= $2 AND starts_at <= $3
        AND status IN ('requested', 'confirmed')
      ORDER BY starts_at, id`,
    [clientId, from, to],
  );
}

/** Volné sloty pro klienta. `busy` se bere z aktivních termínů, ne z paměti. */
export async function listSlots(
  q: QueryFn,
  clientId: string,
  settings: SlotSettings,
  now = new Date(),
): Promise<Date[]> {
  const horizon = new Date(now.getTime() + settings.horizon_days * 24 * 60 * 60_000);
  const busy = await activeAppointments(q, clientId, now, horizon);
  return freeSlots(settings, { now, busy: busy.map((row) => row.starts_at) });
}
