/**
 * Interní CRM handoff (Fáze 2D, workflow D).
 *
 * Není to integrace na CRM. Je to fronta uvnitř produktu: kontakt, náš
 * vlastní souhrn interakce, priorita, přiřazení a stav. Nikam se neposílá,
 * žádné webhooky, žádný přepis hovoru – shrnutí skládá engine z metadat.
 *
 * Stejně jako termíny je služba nezávislá na enginu; používá ji administrace
 * i workflow.
 */
import { one, type QueryFn } from "./db";
import { normalizeContactName, normalizeRecipientPhone } from "./outbound-calls";

export type HandoffStatus = "new" | "assigned" | "in_progress" | "closed";
export type HandoffPriority = "normal" | "high";

export type HandoffRow = {
  id: string;
  client_id: string;
  contact_name: string | null;
  contact_phone: string | null;
  summary: string;
  source_channel: string | null;
  source_id: string | null;
  status: HandoffStatus;
  assigned_to: string | null;
  priority: HandoffPriority;
  closed_at: Date | null;
  idempotency_key: string;
  data_origin: "production" | "mock";
  created_by: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
};

export class HandoffValidationError extends Error {}

const COLUMNS = `id, client_id, contact_name, contact_phone, summary, source_channel,
                 source_id, status, assigned_to, priority, closed_at,
                 idempotency_key, data_origin, created_by, version, created_at, updated_at`;

/** Povolené přechody. Zpět ani přes uzavřený handoff se nejde. */
const NEXT_STATUS: Record<HandoffStatus, HandoffStatus[]> = {
  new: ["assigned", "in_progress", "closed"],
  assigned: ["in_progress", "closed"],
  in_progress: ["closed"],
  closed: [],
};

async function addEvent(
  q: QueryFn,
  input: {
    clientId: string;
    handoffId: string;
    status: string;
    note: string | null;
    actor: "system" | "client" | "admin";
  },
): Promise<void> {
  await q(
    `INSERT INTO crm_handoff_events (handoff_id, client_id, status, note, actor)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.handoffId, input.clientId, input.status, input.note, input.actor],
  );
}

export type CreateHandoffResult =
  | { kind: "created"; handoff: HandoffRow }
  | { kind: "duplicate"; handoff: HandoffRow }
  | { kind: "invalid"; reason: string };

/**
 * Založí handoff. Klíč `auto:<run_id>:handoff` zaručí, že opakované provedení
 * ani nový podnět na stejnou interakci nevytvoří druhý záznam.
 */
export async function createHandoff(
  q: QueryFn,
  input: {
    clientId: string;
    contactName?: string | null;
    contactPhone?: string | null;
    summary: string;
    sourceChannel?: "call" | "outbound" | "appointment" | "manual" | null;
    sourceId?: string | null;
    priority?: HandoffPriority;
    assignedTo?: string | null;
    idempotencyKey: string;
    dataOrigin?: "production" | "mock";
    actor: "system" | "client" | "admin";
    createdBy?: string | null;
  },
): Promise<CreateHandoffResult> {
  const summary = String(input.summary ?? "").trim();
  if (summary.length < 3 || summary.length > 2000) {
    return { kind: "invalid", reason: "Souhrn musí mít 3 až 2 000 znaků." };
  }

  let phone: string | null = null;
  let name: string | null = null;
  try {
    phone = input.contactPhone ? normalizeRecipientPhone(input.contactPhone) : null;
    name = normalizeContactName(input.contactName ?? null);
  } catch {
    return { kind: "invalid", reason: "Kontakt nemá platné telefonní číslo nebo jméno." };
  }

  const assignedTo = input.assignedTo?.trim().slice(0, 120) || null;
  const status: HandoffStatus = assignedTo ? "assigned" : "new";

  const row = await one<HandoffRow>(
    q,
    `INSERT INTO crm_handoffs
       (client_id, contact_name, contact_phone, summary, source_channel, source_id,
        status, assigned_to, priority, idempotency_key, data_origin, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (client_id, idempotency_key) DO NOTHING
     RETURNING ${COLUMNS}`,
    [
      input.clientId,
      name,
      phone,
      summary,
      input.sourceChannel ?? null,
      input.sourceId ?? null,
      status,
      assignedTo,
      input.priority === "high" ? "high" : "normal",
      input.idempotencyKey,
      input.dataOrigin ?? "production",
      input.createdBy ?? null,
    ],
  );

  if (!row) {
    const existing = await one<HandoffRow>(
      q,
      `SELECT ${COLUMNS} FROM crm_handoffs WHERE client_id = $1 AND idempotency_key = $2`,
      [input.clientId, input.idempotencyKey],
    );
    if (existing) return { kind: "duplicate", handoff: existing };
    return { kind: "invalid", reason: "Handoff se nepodařilo založit." };
  }

  await addEvent(q, {
    clientId: input.clientId,
    handoffId: row.id,
    status: row.status,
    note: assignedTo ? `Předáno do fronty ${assignedTo}.` : "Zařazeno do interní fronty.",
    actor: input.actor,
  });
  return { kind: "created", handoff: row };
}

/**
 * Přiřazení a přechody stavu. Každá změna zapíše událost; neplatný přechod
 * vrátí `null`, takže API nemůže vrátit falešné 200.
 */
export async function updateHandoff(
  q: QueryFn,
  input: {
    clientId: string;
    id: string;
    status?: HandoffStatus;
    assignedTo?: string | null;
    priority?: HandoffPriority;
    /** Verze, kterou uživatel viděl. Když nesedí, někdo změnil řádek dřív. */
    expectedVersion?: number;
    actor: "system" | "client" | "admin";
  },
): Promise<HandoffRow | null> {
  const current = await one<HandoffRow>(
    q,
    `SELECT ${COLUMNS} FROM crm_handoffs WHERE id = $1 AND client_id = $2`,
    [input.id, input.clientId],
  );
  if (!current) return null;

  const nextStatus = input.status ?? current.status;
  if (input.status && !NEXT_STATUS[current.status].includes(input.status)) return null;

  const assignedTo =
    input.assignedTo !== undefined
      ? input.assignedTo?.trim().slice(0, 120) || null
      : current.assigned_to;
  if (nextStatus === "assigned" && !assignedTo) return null;

  const priority = input.priority ?? current.priority;
  if (input.status === undefined && input.assignedTo === undefined && input.priority === undefined) {
    return null;
  }

  // Optimistické zamykání: UPDATE projde, jen když řádek nikdo mezitím
  // nezměnil. Jinak vrátíme `null` a API z toho udělá 409, ne tiché přepsání.
  const row = await one<HandoffRow>(
    q,
    `UPDATE crm_handoffs
        SET status = $3,
            assigned_to = $4,
            priority = $5,
            closed_at = CASE WHEN $3 = 'closed' THEN now() ELSE NULL END,
            version = version + 1,
            updated_at = now()
      WHERE id = $1 AND client_id = $2 AND version = $6
      RETURNING ${COLUMNS}`,
    [input.id, input.clientId, nextStatus, assignedTo, priority, input.expectedVersion ?? current.version],
  );
  if (!row) return null;

  const detail =
    input.status && input.status !== current.status
      ? input.status === "closed"
        ? "Handoff uzavřen."
        : `Stav změněn na ${statusLabel(input.status)}.`
      : input.assignedTo !== undefined
        ? `Přiřazeno: ${assignedTo ?? "nepřiřazeno"}.`
        : `Priorita změněna na ${priority === "high" ? "vysokou" : "normální"}.`;

  await addEvent(q, {
    clientId: input.clientId,
    handoffId: row.id,
    status: row.status,
    note: detail,
    actor: input.actor,
  });
  return row;
}

export function statusLabel(status: HandoffStatus): string {
  switch (status) {
    case "new":
      return "nový";
    case "assigned":
      return "přiřazený";
    case "in_progress":
      return "v řešení";
    case "closed":
      return "uzavřený";
  }
}
