/**
 * Odchozí hovory – požadavek, životní cyklus a deterministický simulátor.
 *
 * ---------------------------------------------------------------------------
 * Co je co
 * ---------------------------------------------------------------------------
 *   požadavek   `outbound_calls` – vznikl u nás: kam volat, proč, kdy.
 *   hovor       tentýž řádek, jak prochází stavy initiated → ringing → …
 *   skutečný
 *   hovor       `calls` od poskytovatele, propojený přes `call_id`.
 *               Ve Fázi 2C nevzniká; patří do reálné integrace.
 *
 * `calls` zůstává nedotčené: příchozí hovory z Vapi se nemění. Odchozí
 * požadavek se do `calls` nezapisuje, dokud neexistuje skutečný hovor –
 * jinak by v Activity Center vznikl druhý řádek za totéž.
 *
 * ---------------------------------------------------------------------------
 * Deterministický simulátor
 * ---------------------------------------------------------------------------
 * Žádné časovače ani `sleep`. Jeden krok = jeden přechod, scénář rozhoduje
 * jen to, jak hovor skončí. Stejný vstup (klient, hovor, pokus) dá vždy
 * stejnou délku i stejný výsledek, takže testy nejsou náhodné.
 *
 * `resolveOutboundCallProvider(false)` vrací `null` – stejná konvence jako
 * u SMS a WhatsApp. Bez poskytovatele se hovor nikdy netváří jako uskutečněný.
 */
import { createHash, randomUUID } from "node:crypto";
import { one, type QueryFn } from "./db";

export const OUTBOUND_CALL_STATUSES = [
  "queued",
  "scheduled",
  "initiated",
  "ringing",
  "answered",
  "completed",
  "no_answer",
  "busy",
  "failed",
  "cancelled",
] as const;

export type OutboundCallStatus = (typeof OUTBOUND_CALL_STATUSES)[number];

/** Scénáře, které simulátor umí. Určují jen koncový stav hovoru. */
export const OUTBOUND_CALL_SCENARIOS = [
  "completed",
  "answered",
  "no_answer",
  "busy",
  "failed",
] as const;

export type OutboundCallScenario = (typeof OUTBOUND_CALL_SCENARIOS)[number];

export type OutboundCallActor = "system" | "client" | "admin";

/** Koncové stavy – dál se z nich nepostupuje. */
const TERMINAL: readonly OutboundCallStatus[] = [
  "completed",
  "no_answer",
  "busy",
  "failed",
  "cancelled",
];

/** Stavy, ze kterých se dá hovor zrušit. */
const CANCELLABLE: readonly OutboundCallStatus[] = [
  "queued",
  "scheduled",
  "initiated",
  "ringing",
  "answered",
];

/** Stavy, které smí klient zkusit znovu. */
const RETRYABLE: readonly OutboundCallStatus[] = ["no_answer", "busy", "failed"];

export const MAX_OUTBOUND_ATTEMPTS = 3;

export function isTerminalOutboundStatus(status: OutboundCallStatus): boolean {
  return TERMINAL.includes(status);
}

/** Chyba ve vstupu – route z ní udělá 400, ne 500. */
export class OutboundCallValidationError extends Error {}

/* ------------------------------ poskytovatel ------------------------------ */

export type OutboundCallProviderRequest = {
  clientId: string;
  callId: string;
  current: OutboundCallStatus;
  scenario: OutboundCallScenario;
  attempt: number;
};

/**
 * Jeden přechod, který poskytovatel navrhuje.
 *
 * `null` znamená „hovor v tomto stavu končí nebo čeká na vnější událost“ –
 * služba pak nic nemění a vrátí `stays`.
 */
export type OutboundCallStep = {
  status: OutboundCallStatus;
  note: string;
  providerCallId?: string | null;
  outcome?: "answered" | "missed" | null;
  durationSeconds?: number;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export interface OutboundCallProvider {
  readonly name: string;
  /** `true` = data jsou ukázková a UI je musí označit jako „Simulováno“. */
  readonly simulated: boolean;
  step(request: OutboundCallProviderRequest): Promise<OutboundCallStep | null>;
}

/** Naše věty pro známé chyby. Nikdy nepropouštíme text poskytovatele. */
export function safeOutboundError(code: string): string {
  switch (code) {
    case "unavailable":
      return "Hlasová brána je dočasně nedostupná.";
    case "rejected":
      return "Operátor hovor odmítl.";
    case "invalid_number":
      return "Číslo příjemce není platné.";
    case "budget":
      return "Hovor byl zastaven kvůli rozpočtu.";
    default:
      return "Hovor se nepodařilo uskutečnit.";
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const digestInt = (value: string) => parseInt(digest(value).slice(0, 8), 16);

/**
 * Deterministický simulátor.
 *
 * Scénář se předává explicitně, nikdy se neodhaduje z textu. Délka hovoru
 * vzniká z otisku klienta, hovoru a pokusu – je stabilní mezi běhy i testy.
 */
export class SimulatorProvider implements OutboundCallProvider {
  readonly name = "simulator";
  readonly simulated = true;

  async step(request: OutboundCallProviderRequest): Promise<OutboundCallStep | null> {
    const providerCallId = `sim_oc_${digest(
      `${request.clientId}:${request.callId}:${request.attempt}`,
    ).slice(0, 24)}`;

    switch (request.current) {
      case "queued":
        return { status: "initiated", note: "Hovor se zahajuje.", providerCallId };
      case "scheduled":
        return { status: "queued", note: "Naplánovaný hovor se zařadil do fronty." };
      case "initiated":
        return { status: "ringing", note: "Vyvolávání u příjemce." };
      case "ringing":
        switch (request.scenario) {
          case "no_answer":
            return { status: "no_answer", note: "Volaný nezvedl telefon.", outcome: "missed" };
          case "busy":
            return { status: "busy", note: "Linka je obsazená.", outcome: "missed" };
          case "failed":
            return {
              status: "failed",
              note: "Hovor selhal.",
              errorCode: "unavailable",
              errorMessage: safeOutboundError("unavailable"),
            };
          default:
            return { status: "answered", note: "Volaný zvedl telefon.", outcome: "answered" };
        }
      case "answered":
        // Délka je odvozená z otisku, ne z hodin – testy nikdy nespí.
        return {
          status: "completed",
          note: "Hovor ukončen.",
          outcome: "answered",
          durationSeconds: 45 + (digestInt(`${request.clientId}:${request.callId}:${request.attempt}`) % 195),
        };
      default:
        return null;
    }
  }
}

const simulator = new SimulatorProvider();

/**
 * Výběr poskytovatele.
 *
 * V této fázi existuje jen simulátor. Živý režim by potřeboval adaptér, který
 * zatím není – a proto vrací `null`, ne „něco, co se tváří jako hovor“.
 */
export function resolveOutboundCallProvider(simulated: boolean): OutboundCallProvider | null {
  return simulated ? simulator : null;
}

/* -------------------------------- validace -------------------------------- */

/** Číslo ukládáme bez mezer a závorek; povolujeme jen číslice a úvodní +. */
export function normalizeRecipientPhone(raw: unknown): string {
  const text = String(raw ?? "").trim();
  const cleaned = text.replace(/[\s()/-]/g, "");
  if (!/^\+?\d{6,18}$/.test(cleaned)) {
    throw new OutboundCallValidationError("Číslo příjemce není platné.");
  }
  return cleaned;
}

export function normalizePurpose(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (text.length < 3) {
    throw new OutboundCallValidationError("Účel hovoru musí mít alespoň 3 znaky.");
  }
  if (text.length > 500) {
    throw new OutboundCallValidationError("Účel hovoru může mít nejvýš 500 znaků.");
  }
  return text;
}

export function normalizeContactName(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.length > 120) {
    throw new OutboundCallValidationError("Jméno kontaktu může mít nejvýš 120 znaků.");
  }
  return text;
}

export function normalizeOutboundIdempotencyKey(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) return randomUUID();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(text)) {
    throw new OutboundCallValidationError("Neplatný idempotency klíč.");
  }
  return text;
}

/** Naplánování: buď nic, nebo platné budoucí datum. */
export function parseScheduledFor(raw: unknown): Date | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const text = String(raw).trim();
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    throw new OutboundCallValidationError("Neplatné datum naplánování.");
  }
  if (date.getTime() <= Date.now()) {
    throw new OutboundCallValidationError("Naplánování musí být v budoucnosti.");
  }
  if (date.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) {
    throw new OutboundCallValidationError("Naplánování může být nejvýš rok dopředu.");
  }
  return date;
}

export function parseOutboundStatus(raw: unknown): OutboundCallStatus {
  const text = String(raw ?? "").trim();
  if (!(OUTBOUND_CALL_STATUSES as readonly string[]).includes(text)) {
    throw new OutboundCallValidationError("Neznámý stav hovoru.");
  }
  return text as OutboundCallStatus;
}

export function outboundScenarioOrDefault(raw: unknown): OutboundCallScenario {
  if (raw === undefined || raw === null || raw === "") return "completed";
  const text = String(raw);
  if (!(OUTBOUND_CALL_SCENARIOS as readonly string[]).includes(text)) {
    throw new OutboundCallValidationError("Neznámý scénář hovoru.");
  }
  return text as OutboundCallScenario;
}

/** Oprávnění klienta na daný stav – zda smí hovor zrušit a podobně. */
export function canCancelOutbound(status: OutboundCallStatus): boolean {
  return CANCELLABLE.includes(status);
}

export function canRetryOutbound(status: OutboundCallStatus): boolean {
  return RETRYABLE.includes(status);
}

/* ---------------------------------- DTO ----------------------------------- */

export type OutboundCallDto = {
  id: string;
  client_id?: string;
  client_name?: string;
  assistant_id: string | null;
  assistant_name?: string | null;
  recipient_phone: string;
  contact_name: string | null;
  purpose: string;
  status: OutboundCallStatus;
  outcome: string | null;
  duration_seconds: number;
  attempts: number;
  error_code: string | null;
  error_message: string | null;
  result_note: string | null;
  scheduled_for: string | null;
  simulated: boolean;
  can_cancel: boolean;
  can_retry: boolean;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  answered_at: string | null;
  ended_at: string | null;
  cancelled_at: string | null;
};

export type OutboundCallEventDto = {
  status: OutboundCallStatus;
  note: string | null;
  actor: string;
  created_at: string;
};

type Row = Record<string, unknown>;

const iso = (value: unknown): string | null => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
};

/**
 * Portálový DTO.
 *
 * Nikdy neobsahuje `provider`, `provider_call_id`, `simulation_scenario`,
 * `data_origin`, `idempotency_key` ani `requested_by`. Klient vidí jen to,
 * co potřebuje k rozhodnutí; interní identifikátory poskytovatele jsou věc
 * administrace a nikdy se nedostanou ven.
 */
export function toOutboundCallDto(row: Row, options: { admin?: boolean } = {}): OutboundCallDto {
  const status = String(row.status) as OutboundCallStatus;
  const dto: OutboundCallDto = {
    id: String(row.id),
    assistant_id: row.assistant_id ? String(row.assistant_id) : null,
    recipient_phone: String(row.recipient_phone),
    contact_name: row.contact_name ? String(row.contact_name) : null,
    purpose: String(row.purpose),
    status,
    outcome: row.outcome ? String(row.outcome) : null,
    duration_seconds: Number(row.duration_seconds ?? 0),
    attempts: Number(row.attempts ?? 0),
    error_code: row.error_code ? String(row.error_code) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    result_note: row.result_note ? String(row.result_note) : null,
    scheduled_for: iso(row.scheduled_for),
    simulated: row.data_origin === "mock" || row.simulation_scenario !== null,
    can_cancel: canCancelOutbound(status),
    can_retry: canRetryOutbound(status),
    created_at: iso(row.created_at) ?? "",
    updated_at: iso(row.updated_at) ?? "",
    started_at: iso(row.started_at),
    answered_at: iso(row.answered_at),
    ended_at: iso(row.ended_at),
    cancelled_at: iso(row.cancelled_at),
  };
  if (options.admin) {
    dto.client_id = String(row.client_id);
    dto.client_name = row.client_name ? String(row.client_name) : undefined;
    dto.assistant_name = row.assistant_name ? String(row.assistant_name) : null;
  }
  return dto;
}

/* -------------------------------- zápis ----------------------------------- */

async function logEvent(
  q: QueryFn,
  input: {
    callId: string;
    clientId: string;
    status: OutboundCallStatus;
    note?: string | null;
    actor?: OutboundCallActor;
  },
): Promise<void> {
  await q(
    `INSERT INTO outbound_call_events (call_id, client_id, status, note, actor)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.callId, input.clientId, input.status, input.note ?? null, input.actor ?? "system"],
  );
}

async function findCall(
  q: QueryFn,
  input: { clientId: string | null; id: string },
): Promise<Row | null> {
  const params: unknown[] = [input.id];
  let where = `oc.id = $1`;
  if (input.clientId) {
    params.push(input.clientId);
    where += ` AND oc.client_id = $2`;
  }
  return one<Row>(
    q,
    `SELECT oc.*, c.company_name AS client_name, a.name AS assistant_name
       FROM outbound_calls oc
       JOIN clients c ON c.id = oc.client_id
       LEFT JOIN assistants a ON a.id = oc.assistant_id AND a.client_id = oc.client_id
      WHERE ${where}`,
    params,
  );
}

/** Telefon, ze kterého se volá: asistent, jinak klientský účet. */
async function resolveBusinessPhone(
  q: QueryFn,
  input: { clientId: string; assistantId: string | null },
): Promise<string> {
  if (input.assistantId) {
    const assistant = await one<{ phone_number: string | null; client_id: string }>(
      q,
      `SELECT phone_number, client_id FROM assistants WHERE id = $1`,
      [input.assistantId],
    );
    if (!assistant || assistant.client_id !== input.clientId) {
      throw new OutboundCallValidationError("Asistent nepatří tomuto klientovi.");
    }
    return assistant.phone_number?.trim() ?? "";
  }
  const client = await one<{ phone: string | null }>(
    q,
    `SELECT phone FROM clients WHERE id = $1`,
    [input.clientId],
  );
  return client?.phone?.trim() ?? "";
}

/* ------------------------------- vytvoření -------------------------------- */

export type CreateOutboundCallInput = {
  clientId: string;
  assistantId?: string | null;
  recipientPhone: unknown;
  contactName?: unknown;
  purpose: unknown;
  scheduledFor?: unknown;
  scenario?: unknown;
  idempotencyKey: string;
  simulated: boolean;
  actor: "client" | "admin" | "system";
  requestedBy?: string | null;
};

export type CreateOutboundCallResult =
  | { kind: "ok"; call: OutboundCallDto; duplicate: boolean }
  | { kind: "invalid"; message: string }
  | { kind: "not_configured" };

export async function createOutboundCall(
  q: QueryFn,
  input: CreateOutboundCallInput,
): Promise<CreateOutboundCallResult> {
  const recipientPhone = normalizeRecipientPhone(input.recipientPhone);
  const contactName = normalizeContactName(input.contactName);
  const purpose = normalizePurpose(input.purpose);
  const scheduledFor = parseScheduledFor(input.scheduledFor);
  const scenario = outboundScenarioOrDefault(input.scenario);
  const idempotencyKey = normalizeOutboundIdempotencyKey(input.idempotencyKey);

  // Živý režim bez poskytovatele nesmí založit hovor, který nikdo neuskuteční.
  if (!input.simulated && !resolveOutboundCallProvider(false)) {
    return { kind: "not_configured" };
  }

  const businessPhone = await resolveBusinessPhone(q, {
    clientId: input.clientId,
    assistantId: input.assistantId ?? null,
  });
  if (!businessPhone) {
    return { kind: "invalid", message: "Nemáte nastavené telefonní číslo pro odchozí hovory." };
  }

  const inserted = await one<{ id: string }>(
    q,
    `INSERT INTO outbound_calls
       (client_id, assistant_id, recipient_phone, contact_name, purpose, business_phone,
        status, scheduled_for, provider, simulation_scenario, data_origin,
        requested_by, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (client_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      input.clientId,
      input.assistantId ?? null,
      recipientPhone,
      contactName,
      purpose,
      businessPhone,
      scheduledFor ? "scheduled" : "queued",
      scheduledFor,
      input.simulated ? simulator.name : "unconfigured",
      input.simulated ? scenario : null,
      input.simulated ? "mock" : "production",
      input.requestedBy ?? null,
      idempotencyKey,
    ],
  );

  if (!inserted) {
    const existing = await one<Row>(
      q,
      `SELECT * FROM outbound_calls WHERE client_id = $1 AND idempotency_key = $2`,
      [input.clientId, idempotencyKey],
    );
    if (!existing) return { kind: "invalid", message: "Hovor se nepodařilo dohledat." };
    return { kind: "ok", call: toOutboundCallDto(existing), duplicate: true };
  }

  await logEvent(q, {
    callId: inserted.id,
    clientId: input.clientId,
    status: scheduledFor ? "scheduled" : "queued",
    note: scheduledFor ? "Hovor naplánován." : "Hovor zařazen do fronty.",
    actor: input.actor,
  });

  const row = await findCall(q, { clientId: input.clientId, id: inserted.id });
  if (!row) return { kind: "invalid", message: "Hovor se nepodařilo načíst." };
  return { kind: "ok", call: toOutboundCallDto(row), duplicate: false };
}

/* --------------------------------- čtení ---------------------------------- */

export type ListOutboundCallsInput = {
  clientId: string | null;
  status?: OutboundCallStatus | null;
  q?: string | null;
  /** Filtr asistenta – používá hlavně administrátorský simulátor. */
  assistantId?: string | null;
  /** Datum od / do ve tvaru `YYYY-MM-DD`, včetně obou krajů. */
  from?: string | null;
  to?: string | null;
  /**
   * Má odpověď obsahovat interní pole pro administraci (`client_name`,
   * `assistant_name`)?
   *
   * Dřív se to odvozovalo z `clientId === null`. Jenže administrátor může
   * filtrovat podle klienta – a pak by tabulka ztratila jméno klienta
   * i asistenta. Proto je to samostatný příznak; portál ho nikdy nezapne.
   */
  admin?: boolean;
  page: number;
  limit: number;
};

export async function listOutboundCalls(
  q: QueryFn,
  input: ListOutboundCallsInput,
): Promise<{ calls: OutboundCallDto[]; total: number; admin: boolean }> {
  const admin = input.admin ?? input.clientId === null;
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.clientId) {
    params.push(input.clientId);
    where.push(`oc.client_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    where.push(`oc.status = $${params.length}`);
  }
  if (input.assistantId) {
    params.push(input.assistantId);
    where.push(`oc.assistant_id = $${params.length}`);
  }
  if (input.from) {
    params.push(input.from);
    where.push(`oc.created_at >= $${params.length}::date`);
  }
  if (input.to) {
    params.push(input.to);
    // `to` je včetně celého dne – jinak by hovor ve 14:00 vypadl.
    where.push(`oc.created_at < ($${params.length}::date + interval '1 day')`);
  }
  const search = String(input.q ?? "").trim();
  if (search) {
    params.push(`%${search}%`);
    where.push(
      `(oc.contact_name ILIKE $${params.length}
        OR replace(oc.recipient_phone, ' ', '') ILIKE $${params.length})`,
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const [total] = await q<{ count: string }>(
    `SELECT count(*) AS count FROM outbound_calls oc ${whereSql}`,
    params,
  );
  const rows = await q<Row>(
    `SELECT oc.*, c.company_name AS client_name, a.name AS assistant_name
       FROM outbound_calls oc
       JOIN clients c ON c.id = oc.client_id
       LEFT JOIN assistants a ON a.id = oc.assistant_id AND a.client_id = oc.client_id
       ${whereSql}
      ORDER BY oc.created_at DESC, oc.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, input.limit, (input.page - 1) * input.limit],
  );
  return { calls: rows.map((row) => toOutboundCallDto(row, { admin })), total: Number(total?.count ?? 0), admin };
}

export type OutboundCallThread = {
  call: OutboundCallDto;
  events: OutboundCallEventDto[];
} | null;

/** Detail hovoru + historie stavů. Cizí hovor = null. */
export async function getOutboundCall(
  q: QueryFn,
  input: { clientId: string | null; id: string },
): Promise<OutboundCallThread> {
  const row = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!row) return null;

  const events = await q<{ status: string; note: string | null; actor: string; created_at: Date }>(
    `SELECT status, note, actor, created_at
       FROM outbound_call_events
      WHERE call_id = $1 AND client_id = $2
      ORDER BY created_at, id`,
    [input.id, row.client_id],
  );

  return {
    call: toOutboundCallDto(row, { admin: input.clientId === null }),
    events: events.map((event) => ({
      status: event.status as OutboundCallStatus,
      note: event.note,
      actor: event.actor,
      created_at: iso(event.created_at) ?? "",
    })),
  };
}

/* ------------------------------- posun stavu ------------------------------ */

export type AdvanceOutboundResult =
  | { kind: "ok"; call: OutboundCallDto; event: OutboundCallEventDto }
  | { kind: "missing" }
  | { kind: "terminal"; status: OutboundCallStatus }
  | { kind: "stays"; status: OutboundCallStatus }
  | { kind: "not_configured" };

/**
 * Jeden deterministický krok životního cyklu.
 *
 * Nikdy nečeká a nikdy neposouvá víc kroků najednou – UI i testy tak vidí
 * každý přechod zvlášť a historie odpovídá tomu, co se opravdu stalo.
 */
export async function advanceOutboundCall(
  q: QueryFn,
  input: { clientId: string; id: string; actor: "client" | "admin" | "system" },
): Promise<AdvanceOutboundResult> {
  const row = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!row) return { kind: "missing" };

  const current = String(row.status) as OutboundCallStatus;
  if (isTerminalOutboundStatus(current)) return { kind: "terminal", status: current };

  const simulated = row.data_origin === "mock" || row.simulation_scenario !== null;
  const provider = resolveOutboundCallProvider(simulated);
  if (!provider) return { kind: "not_configured" };

  const scenario = (row.simulation_scenario
    ? String(row.simulation_scenario)
    : "completed") as OutboundCallScenario;

  const step = await provider.step({
    clientId: input.clientId,
    callId: String(row.id),
    current,
    scenario,
    attempt: Number(row.attempts ?? 0),
  });
  if (!step) return { kind: "stays", status: current };

  const applied = await q<{ id: string }>(
    `UPDATE outbound_calls
        SET status = $2,
            outcome = coalesce($3, outcome),
            duration_seconds = coalesce($4, duration_seconds),
            error_code = $5,
            error_message = $6,
            result_note = $7,
            provider_call_id = coalesce(provider_call_id, $8),
            started_at = CASE WHEN $2 IN ('initiated','ringing','answered','completed',
                                          'no_answer','busy','failed') AND started_at IS NULL
                              THEN now() ELSE started_at END,
            answered_at = CASE WHEN $2 = 'answered' THEN coalesce(answered_at, now())
                               ELSE answered_at END,
            ended_at = CASE WHEN $2 IN ('completed','no_answer','busy','failed') THEN now()
                            ELSE ended_at END,
            updated_at = now()
      WHERE id = $1 AND status = $9
      RETURNING id`,
    [
      input.id,
      step.status,
      step.outcome ?? null,
      step.durationSeconds ?? null,
      step.errorCode ?? null,
      step.errorMessage ?? null,
      step.note,
      step.providerCallId ?? null,
      current,
    ],
  );

  /**
   * Přechod se povedl jen tehdy, když UPDATE skutečně našel řádek v očekávaném
   * stavu. Kdyby mezitím hovor posunul někdo jiný, druhý požadavek nesmí
   * přidat další událost – historie by tvrdila dva přechody, které se nestaly.
   */
  if (applied.length === 0) return { kind: "stays", status: current };

  await logEvent(q, {
    callId: input.id,
    clientId: input.clientId,
    status: step.status,
    note: step.note,
    actor: input.actor,
  });

  const updated = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!updated) return { kind: "missing" };
  return {
    kind: "ok",
    call: toOutboundCallDto(updated),
    event: {
      status: step.status,
      note: step.note,
      actor: input.actor,
      created_at: new Date().toISOString(),
    },
  };
}

/* -------------------------------- zrušení --------------------------------- */

export type CancelOutboundResult =
  | { kind: "ok"; call: OutboundCallDto }
  | { kind: "missing" }
  | { kind: "not_cancellable"; status: OutboundCallStatus };

export async function cancelOutboundCall(
  q: QueryFn,
  input: { clientId: string; id: string; actor: "client" | "admin" | "system" },
): Promise<CancelOutboundResult> {
  const row = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!row) return { kind: "missing" };

  const current = String(row.status) as OutboundCallStatus;
  if (!canCancelOutbound(current)) return { kind: "not_cancellable", status: current };

  const applied = await q<{ id: string }>(
    `UPDATE outbound_calls
        SET status = 'cancelled',
            cancelled_at = now(),
            ended_at = coalesce(ended_at, now()),
            result_note = 'Hovor zrušen.',
            updated_at = now()
      WHERE id = $1 AND status = $2
      RETURNING id`,
    [input.id, current],
  );
  // Stejný zámek jako u posunu: kdo prohraje souběh, nic nezapíše.
  if (applied.length === 0) return { kind: "not_cancellable", status: current };
  await logEvent(q, {
    callId: input.id,
    clientId: input.clientId,
    status: "cancelled",
    note: "Hovor zrušen.",
    actor: input.actor,
  });

  const updated = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!updated) return { kind: "missing" };
  return { kind: "ok", call: toOutboundCallDto(updated) };
}

/* -------------------------------- opakování ------------------------------- */

export type RetryOutboundResult =
  | { kind: "ok"; call: OutboundCallDto }
  | { kind: "missing" }
  | { kind: "not_retryable"; status: OutboundCallStatus }
  | { kind: "exhausted" }
  | { kind: "not_configured" };

/**
 * Nový pokus po nezvednutém, obsazeném nebo selhaném hovoru.
 *
 * Stejný řádek, stejné ID – jen se vrátí do fronty a `attempts` se zvedne.
 * Historie zůstává, takže je dohledatelné, kolik pokusů proběhlo.
 *
 * Scénář se při opakování nemění. Je to vlastnost požadavku, ne pokusu,
 * a klient ani admin ho přes retry nepřepisují – navíc na `simulation_scenario`
 * nemá aplikace UPDATE právo, takže by zápis skončil na oprávněních.
 */
export async function retryOutboundCall(
  q: QueryFn,
  input: { clientId: string; id: string; actor: "client" | "admin" | "system" },
): Promise<RetryOutboundResult> {
  const row = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!row) return { kind: "missing" };

  const current = String(row.status) as OutboundCallStatus;
  if (!canRetryOutbound(current)) return { kind: "not_retryable", status: current };

  const attempts = Number(row.attempts ?? 0);
  if (attempts >= MAX_OUTBOUND_ATTEMPTS) return { kind: "exhausted" };

  const simulated = row.data_origin === "mock" || row.simulation_scenario !== null;
  if (!resolveOutboundCallProvider(simulated)) return { kind: "not_configured" };

  const applied = await q<{ id: string }>(
    `UPDATE outbound_calls
        SET status = 'queued',
            outcome = NULL,
            duration_seconds = 0,
            attempts = attempts + 1,
            error_code = NULL,
            error_message = NULL,
            result_note = NULL,
            provider_call_id = NULL,
            started_at = NULL,
            answered_at = NULL,
            ended_at = NULL,
            cancelled_at = NULL,
            updated_at = now()
      WHERE id = $1 AND status = $2
      RETURNING id`,
    [input.id, current],
  );
  if (applied.length === 0) return { kind: "not_retryable", status: current };
  await logEvent(q, {
    callId: input.id,
    clientId: input.clientId,
    status: "queued",
    note: `Opakování hovoru (pokus ${attempts + 2}).`,
    actor: input.actor,
  });

  const updated = await findCall(q, { clientId: input.clientId, id: input.id });
  if (!updated) return { kind: "missing" };
  return { kind: "ok", call: toOutboundCallDto(updated) };
}
