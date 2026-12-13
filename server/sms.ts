/**
 * SMS modul – datový model, stavby stavů a poskytovatel.
 *
 * ---------------------------------------------------------------------------
 * Co je a co není hotové
 * ---------------------------------------------------------------------------
 * Tohle je interní základ (Fáze 2A). Neexistuje žádné volání reálného
 * poskytovatele: `SimulatorProvider` je deterministický a nikam se nepřipojuje.
 * Produkční adaptér přijde v integrační fázi; rozhraní je na něj připravené.
 *
 * Simulátor není důkaz, že integrace funguje. Proto se stav funkce počítá
 * z `client_services` s `data_origin = 'production'` (viz `server/features.ts`)
 * a simulace je samostatný režim, který se v produkci nezapne.
 *
 * ---------------------------------------------------------------------------
 * Idempotence
 * ---------------------------------------------------------------------------
 *   odchod:  UNIQUE (client_id, idempotency_key) – opakovaný požadavek
 *            neodešle druhou zprávu, vrátí existující.
 *   příchod: UNIQUE (provider, provider_message_id) – stejné doručení podruhé
 *            nevytvoří druhý řádek.
 *
 * Chybové kódy a texty jsou naše. Surová odpověď poskytovatele se nikdy
 * neukládá ani neposílá do portálu.
 */
import { createHash, randomUUID } from "node:crypto";
import { one, type QueryFn } from "./db";

export const SMS_DIRECTIONS = ["inbound", "outbound"] as const;
export const SMS_STATUSES = ["queued", "sent", "delivered", "failed", "received"] as const;
export const SIMULATION_SCENARIOS = ["delivered", "sent", "failed", "pending"] as const;

export type SmsDirection = (typeof SMS_DIRECTIONS)[number];
export type SmsStatus = (typeof SMS_STATUSES)[number];
export type SimulationScenario = (typeof SIMULATION_SCENARIOS)[number];
export type SmsActor = "system" | "client" | "admin";

/** Chyba ve vstupu – route z ní udělá 400, ne 500. */
export class SmsValidationError extends Error {}

/** Co poskytovatel dostane. `attempt` je pořadí pokusu (1 = první). */
export type SmsProviderRequest = {
  clientId: string;
  from: string;
  to: string;
  body: string;
  idempotencyKey: string;
  attempt: number;
  scenario?: SimulationScenario;
};

/**
 * Výsledek odeslání.
 *
 * `queued` znamená „přijato, ale stav zatím neznáme“ – zpráva zůstává
 * v `queued` a řeší se opakováním. `failed` nese náš kód a naši větu.
 */
export type SmsProviderResult =
  | {
      status: "sent" | "delivered";
      providerMessageId: string;
      sentAt: Date;
      deliveredAt: Date | null;
    }
  | { status: "queued"; providerMessageId: string | null }
  | { status: "failed"; providerMessageId: string | null; errorCode: string; errorMessage: string };

/** Rozhraní, které musí splnit živý i simulační poskytovatel. */
export interface SmsProvider {
  readonly name: string;
  /** `true` = data jsou ukázková a UI je musí označit jako „Simulováno“. */
  readonly simulated: boolean;
  send(request: SmsProviderRequest): Promise<SmsProviderResult>;
}

/** Naše věty pro známé chyby. Nikdy nepropouštíme text poskytovatele. */
export function safeSmsError(code: string): string {
  switch (code) {
    case "invalid_number":
      return "Číslo příjemce není platné.";
    case "rejected":
      return "Operátor zprávu odmítl.";
    case "timeout":
      return "Poskytovatel neodpověděl včas.";
    case "unavailable":
      return "SMS brána je dočasně nedostupná.";
    default:
      return "Zprávu se nepodařilo odeslat.";
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);

/**
 * Deterministický simulátor.
 *
 * Stejný vstup dá stejné ID i stejný výsledek, takže testy nejsou náhodné.
 * Scénář se předává explicitně (admin/test), nikdy se neodhaduje z textu.
 */
export class SimulatorProvider implements SmsProvider {
  readonly name = "simulator";
  readonly simulated = true;

  async send(request: SmsProviderRequest): Promise<SmsProviderResult> {
    const scenario = request.scenario ?? "delivered";
    const providerMessageId = `sim_${digest(`${request.clientId}:${request.idempotencyKey}`)}`;
    const now = new Date();

    switch (scenario) {
      case "failed":
        return {
          status: "failed",
          providerMessageId,
          errorCode: "rejected",
          errorMessage: safeSmsError("rejected"),
        };
      case "pending":
        // První pokus zůstane viset, druhý se dorovná. Deterministické a bez
        // čekání – testy nemusí spát.
        if (request.attempt < 2) return { status: "queued", providerMessageId: null };
        return { status: "delivered", providerMessageId, sentAt: now, deliveredAt: now };
      case "sent":
        return { status: "sent", providerMessageId, sentAt: now, deliveredAt: null };
      default:
        return { status: "delivered", providerMessageId, sentAt: now, deliveredAt: now };
    }
  }
}

const simulator = new SimulatorProvider();

/**
 * Výběr poskytovatele.
 *
 * V této fázi existuje jen simulátor. Živý režim by potřeboval adaptér, který
 * zatím není – a proto vrací `null`, ne „něco, co se tváří jako odeslání“.
 * Bez poskytovatele se zpráva uloží jako `failed` s kódem `unavailable`.
 */
export function resolveSmsProvider(simulated: boolean): SmsProvider | null {
  return simulated ? simulator : null;
}

/* ------------------------------- validace -------------------------------- */

/** Telefon uložíme bez mezer a závorek; povolujeme jen číslice a úvodní +. */
export function normalizePhone(raw: unknown): string {
  const text = String(raw ?? "").trim();
  const cleaned = text.replace(/[\s()/-]/g, "");
  if (!/^\+?\d{6,18}$/.test(cleaned)) {
    throw new SmsValidationError("Zadejte telefonní číslo v mezinárodním nebo národním tvaru.");
  }
  return cleaned;
}

export function normalizeBody(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) throw new SmsValidationError("Text zprávy nesmí být prázdný.");
  if (text.length > 1600) {
    throw new SmsValidationError("Text zprávy může mít nejvýše 1600 znaků.");
  }
  return text;
}

export function normalizeIdempotencyKey(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) return randomUUID();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(text)) {
    throw new SmsValidationError("Idempotency-Key musí mít 8–128 znaků (písmena, číslice, . _ : -).");
  }
  return text;
}

/* --------------------------------- DTO ----------------------------------- */

export type SmsMessageDto = {
  id: string;
  client_id?: string;
  client_name?: string;
  assistant_id: string | null;
  direction: SmsDirection;
  from: string;
  to: string;
  body: string;
  status: SmsStatus;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  /** Data jsou ukázková (simulátor). UI to musí označit. */
  simulated: boolean;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  failed_at: string | null;
  updated_at: string;
};

const iso = (value: unknown): string | null => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
};

type MessageRow = Record<string, unknown>;

export function toSmsDto(row: MessageRow, options: { admin?: boolean } = {}): SmsMessageDto {
  const dto: SmsMessageDto = {
    id: String(row.id),
    assistant_id: row.assistant_id ? String(row.assistant_id) : null,
    direction: String(row.direction) as SmsDirection,
    from: String(row.from_number),
    to: String(row.to_number),
    body: String(row.body),
    status: String(row.status) as SmsStatus,
    error_code: row.error_code ? String(row.error_code) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    attempts: Number(row.attempts ?? 0),
    simulated: row.data_origin === "mock" || row.simulation_scenario !== null,
    created_at: iso(row.created_at) ?? "",
    sent_at: iso(row.sent_at),
    delivered_at: iso(row.delivered_at),
    failed_at: iso(row.failed_at),
    updated_at: iso(row.updated_at) ?? "",
  };
  if (options.admin) {
    dto.client_id = String(row.client_id);
    if (row.client_name) dto.client_name = String(row.client_name);
  }
  return dto;
}

/* ------------------------------- zápis ----------------------------------- */

async function logEvent(
  q: QueryFn,
  input: {
    messageId: string;
    clientId: string;
    status: SmsStatus;
    note?: string | null;
    actor?: SmsActor;
  },
): Promise<void> {
  await q(
    `INSERT INTO sms_message_events (message_id, client_id, status, note, actor)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.messageId, input.clientId, input.status, input.note ?? null, input.actor ?? "system"],
  );
}

async function findByIdempotencyKey(q: QueryFn, clientId: string, key: string) {
  return one<MessageRow>(
    q,
    `SELECT * FROM sms_messages WHERE client_id = $1 AND idempotency_key = $2`,
    [clientId, key],
  );
}

export type SendSmsInput = {
  clientId: string;
  assistantId?: string | null;
  /** `unknown` záměrně: validaci dělá `normalizePhone`/`normalizeBody`. */
  from: unknown;
  to: unknown;
  body: unknown;
  idempotencyKey: string;
  /** Jen simulátor. Živý poskytovatel scénář ignoruje. */
  scenario?: SimulationScenario;
  /** Režim určuje route podle `smsAccess`; `simulated` nikdy neznamená živý provoz. */
  simulated: boolean;
  actor: "client" | "admin" | "system";
  dataOrigin?: "production" | "mock";
};

export type SendSmsResult =
  | { kind: "sent"; message: SmsMessageDto; duplicate: boolean }
  | { kind: "not_configured" }
  | { kind: "invalid"; message: string };

/**
 * Uloží a odešle zprávu.
 *
 * Pořadí je záměrné: nejdřív idempotentní INSERT, potom volání poskytovatele.
 * Kdyby se posílalo první, dva souběžné požadavky by mohly odeslat dvakrát.
 */
export async function sendSms(q: QueryFn, input: SendSmsInput): Promise<SendSmsResult> {
  const from = normalizePhone(input.from);
  const to = normalizePhone(input.to);
  const body = normalizeBody(input.body);
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);

  if (from === to) {
    return { kind: "invalid", message: "Příjemce se musí lišit od odesílatele." };
  }

  const inserted = await one<{ id: string }>(
    q,
    `INSERT INTO sms_messages
       (client_id, assistant_id, direction, from_number, to_number, body, status,
        idempotency_key, provider, attempts, simulation_scenario, data_origin)
     VALUES ($1,$2,'outbound',$3,$4,$5,'queued',$6,$7,0,$8,$9)
     ON CONFLICT (client_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      input.clientId,
      input.assistantId ?? null,
      from,
      to,
      body,
      idempotencyKey,
      input.simulated ? simulator.name : "unconfigured",
      input.simulated ? (input.scenario ?? "delivered") : null,
      input.dataOrigin ?? (input.simulated ? "mock" : "production"),
    ],
  );

  if (!inserted) {
    const existing = await findByIdempotencyKey(q, input.clientId, idempotencyKey);
    if (!existing) return { kind: "not_configured" };
    return { kind: "sent", message: toSmsDto(existing), duplicate: true };
  }

  const messageId = inserted.id;
  await logEvent(q, {
    messageId,
    clientId: input.clientId,
    status: "queued",
    note: "Zpráva přijata k odeslání.",
    actor: input.actor,
  });

  const provider = resolveSmsProvider(input.simulated);
  let result: SmsProviderResult;
  if (!provider) {
    result = {
      status: "failed",
      providerMessageId: null,
      errorCode: "unavailable",
      errorMessage: safeSmsError("unavailable"),
    };
  } else {
    result = await provider.send({
      clientId: input.clientId,
      from,
      to,
      body,
      idempotencyKey,
      attempt: 1,
      scenario: input.scenario,
    });
  }

  await applyResult(q, {
    messageId,
    clientId: input.clientId,
    direction: "outbound",
    result,
    attempts: 1,
    actor: input.actor,
  });

  const row = await one<MessageRow>(q, `SELECT * FROM sms_messages WHERE id = $1`, [messageId]);
  return row ? { kind: "sent", message: toSmsDto(row), duplicate: false } : { kind: "not_configured" };
}

/** Zapíše výsledek poskytovatele do zprávy a do historie. */
async function applyResult(
  q: QueryFn,
  input: {
    messageId: string;
    clientId: string;
    direction: SmsDirection;
    result: SmsProviderResult;
    attempts: number;
    actor: SmsActor;
  },
): Promise<void> {
  const { result } = input;
  if (result.status === "failed") {
    await q(
      `UPDATE sms_messages
          SET status = 'failed', attempts = $2, failed_at = now(), updated_at = now(),
              error_code = $3, error_message = $4, provider_message_id = coalesce(provider_message_id, $5)
        WHERE id = $1`,
      [input.messageId, input.attempts, result.errorCode, result.errorMessage, result.providerMessageId],
    );
    await logEvent(q, {
      messageId: input.messageId,
      clientId: input.clientId,
      status: "failed",
      note: result.errorMessage,
      actor: input.actor,
    });
    return;
  }

  if (result.status === "queued") {
    await q(
      `UPDATE sms_messages
          SET status = 'queued', attempts = $2, updated_at = now()
        WHERE id = $1`,
      [input.messageId, input.attempts],
    );
    await logEvent(q, {
      messageId: input.messageId,
      clientId: input.clientId,
      status: "queued",
      note: "Čeká na potvrzení od poskytovatele.",
      actor: input.actor,
    });
    return;
  }

  await q(
    `UPDATE sms_messages
        SET status = $2, attempts = $3,
            sent_at = coalesce($4::timestamptz, sent_at, now()),
            delivered_at = $5::timestamptz,
            updated_at = now(), provider_message_id = $6,
            error_code = NULL, error_message = NULL
      WHERE id = $1`,
    [
      input.messageId,
      result.status,
      input.attempts,
      result.sentAt,
      result.deliveredAt,
      result.providerMessageId,
    ],
  );
  if (result.status === "delivered") {
    await logEvent(q, {
      messageId: input.messageId,
      clientId: input.clientId,
      status: "delivered",
      note: "Zpráva doručena.",
      actor: input.actor,
    });
  } else {
    await logEvent(q, {
      messageId: input.messageId,
      clientId: input.clientId,
      status: "sent",
      note: "Zpráva předána operátorovi.",
      actor: input.actor,
    });
  }
}

export type RetrySmsResult =
  | { kind: "ok"; message: SmsMessageDto }
  | { kind: "missing" }
  | { kind: "not_retryable" }
  | { kind: "exhausted" }
  | { kind: "not_configured" };

/**
 * Opakování odeslání.
 *
 * Povoleno je jen pro `failed` a `queued`, maximálně tři pokusy. Zpráva se
 * neposílá znovu pod novým klíčem – zůstává stejná, mění se jen stav a
 * historie, takže je dohledatelné, co se stalo.
 */
export async function retrySms(
  q: QueryFn,
  input: { clientId: string; id: string; actor: "client" | "admin" | "system"; scenario?: SimulationScenario },
): Promise<RetrySmsResult> {
  const row = await one<MessageRow>(
    q,
    `SELECT * FROM sms_messages WHERE id = $1 AND client_id = $2`,
    [input.id, input.clientId],
  );
  if (!row) return { kind: "missing" };
  if (row.status !== "failed" && row.status !== "queued") return { kind: "not_retryable" };
  const attempts = Number(row.attempts ?? 0);
  if (attempts >= 3) return { kind: "exhausted" };

  const simulated = row.data_origin === "mock" || row.simulation_scenario !== null;
  const provider = resolveSmsProvider(simulated);
  if (!provider) return { kind: "not_configured" };

  const scenario =
    input.scenario ??
    (row.simulation_scenario ? (String(row.simulation_scenario) as SimulationScenario) : undefined);

  const result = await provider.send({
    clientId: input.clientId,
    from: String(row.from_number),
    to: String(row.to_number),
    body: String(row.body),
    idempotencyKey: String(row.idempotency_key),
    attempt: attempts + 1,
    scenario,
  });

  await applyResult(q, {
    messageId: input.id,
    clientId: input.clientId,
    direction: String(row.direction) as SmsDirection,
    result,
    attempts: attempts + 1,
    actor: input.actor,
  });

  const updated = await one<MessageRow>(q, `SELECT * FROM sms_messages WHERE id = $1`, [input.id]);
  return updated ? { kind: "ok", message: toSmsDto(updated) } : { kind: "missing" };
}

/* ------------------------------- příchozí --------------------------------- */

export type InboundSmsInput = {
  clientId: string;
  assistantId?: string | null;
  from: unknown;
  to: unknown;
  body: unknown;
  providerMessageId?: string;
  /** Simulace = demo data. Živý příjem by sem přišel z webhooku poskytovatele. */
  simulated: boolean;
};

export type InboundSmsResult = { kind: "ok"; message: SmsMessageDto; duplicate: boolean };

/**
 * Příchozí zpráva.
 *
 * Duplicitu drží `UNIQUE (provider, provider_message_id)`. Když poskytovatel
 * pošle stejné doručení dvakrát, druhý pokus vrátí existující řádek a nic
 * nového nevznikne.
 */
export async function receiveSms(q: QueryFn, input: InboundSmsInput): Promise<InboundSmsResult> {
  const from = normalizePhone(input.from);
  const to = normalizePhone(input.to);
  const body = normalizeBody(input.body);
  const provider = input.simulated ? simulator.name : "unconfigured";
  const providerMessageId =
    String(input.providerMessageId ?? "").trim() ||
    `in_${digest(`${input.clientId}:${from}:${to}:${body}`)}`;
  if (!/^[A-Za-z0-9._:-]{6,128}$/.test(providerMessageId)) {
    throw new SmsValidationError("Neplatný identifikátor zprávy poskytovatele.");
  }

  const inserted = await one<{ id: string }>(
    q,
    `INSERT INTO sms_messages
       (client_id, assistant_id, direction, from_number, to_number, body, status,
        idempotency_key, provider, provider_message_id, attempts, data_origin)
     VALUES ($1,$2,'inbound',$3,$4,$5,'received',$6,$7,$8,0,$9)
     ON CONFLICT (provider, provider_message_id) WHERE provider_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      input.clientId,
      input.assistantId ?? null,
      from,
      to,
      body,
      `inbound:${providerMessageId}`,
      provider,
      providerMessageId,
      input.simulated ? "mock" : "production",
    ],
  );

  if (!inserted) {
    const existing = await one<MessageRow>(
      q,
      `SELECT * FROM sms_messages WHERE provider = $1 AND provider_message_id = $2`,
      [provider, providerMessageId],
    );
    if (!existing) throw new Error("Příchozí SMS se nepodařilo dohledat.");
    return { kind: "ok", message: toSmsDto(existing), duplicate: true };
  }

  await logEvent(q, {
    messageId: inserted.id,
    clientId: input.clientId,
    status: "received",
    note: "Příchozí zpráva.",
  });
  const row = await one<MessageRow>(q, `SELECT * FROM sms_messages WHERE id = $1`, [inserted.id]);
  if (!row) throw new Error("Příchozí SMS se nepodařilo načíst.");
  return { kind: "ok", message: toSmsDto(row), duplicate: false };
}

/* -------------------------------- čtení ----------------------------------- */

export type ListSmsInput = {
  clientId: string | null;
  status?: SmsStatus | null;
  direction?: SmsDirection | null;
  page: number;
  limit: number;
};

export async function listSms(
  q: QueryFn,
  input: ListSmsInput,
): Promise<{ messages: SmsMessageDto[]; total: number; admin: boolean }> {
  const admin = input.clientId === null;
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.clientId) {
    params.push(input.clientId);
    where.push(`m.client_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    where.push(`m.status = $${params.length}`);
  }
  if (input.direction) {
    params.push(input.direction);
    where.push(`m.direction = $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const [total] = await q<{ count: string }>(
    `SELECT count(*) AS count FROM sms_messages m ${whereSql}`,
    params,
  );
  const rows = await q<MessageRow>(
    `SELECT m.*, c.company_name AS client_name
       FROM sms_messages m
       JOIN clients c ON c.id = m.client_id
       ${whereSql}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, input.limit, (input.page - 1) * input.limit],
  );
  return {
    messages: rows.map((row) => toSmsDto(row, { admin })),
    total: Number(total?.count ?? 0),
    admin,
  };
}

/** Detail zprávy + historie stavů. Cizí zpráva = `null`, ne 403. */
export async function getSms(
  q: QueryFn,
  input: { clientId: string | null; id: string },
): Promise<{
  message: SmsMessageDto;
  events: { status: string; note: string | null; actor: string; created_at: string }[];
} | null> {
  const admin = input.clientId === null;
  const params: unknown[] = [input.id];
  let where = `m.id = $1`;
  if (input.clientId) {
    params.push(input.clientId);
    where += ` AND m.client_id = $2`;
  }
  const row = await one<MessageRow>(
    q,
    `SELECT m.*, c.company_name AS client_name
       FROM sms_messages m JOIN clients c ON c.id = m.client_id
      WHERE ${where}`,
    params,
  );
  if (!row) return null;
  const events = await q<{ status: string; note: string | null; actor: string; created_at: Date }>(
    `SELECT status, note, actor, created_at FROM sms_message_events
      WHERE message_id = $1 ORDER BY created_at, id`,
    [input.id],
  );
  return {
    message: toSmsDto(row, { admin }),
    events: events.map((event) => ({
      status: event.status,
      note: event.note,
      actor: event.actor,
      created_at: iso(event.created_at) ?? "",
    })),
  };
}

/** Podporuje klient SMS vůbec? Používá admin UI pro nabídku simulace. */
export function smsScenarioOrDefault(raw: unknown): SimulationScenario | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const text = String(raw);
  if (!(SIMULATION_SCENARIOS as readonly string[]).includes(text)) {
    throw new SmsValidationError("Neznámý scénář simulace.");
  }
  return text as SimulationScenario;
}
