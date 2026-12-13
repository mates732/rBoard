/**
 * WhatsApp modul – konverzace, zprávy, stavby stavů a poskytovatel.
 *
 * ---------------------------------------------------------------------------
 * Co je a co není hotové
 * ---------------------------------------------------------------------------
 * Tohle je interní základ (Fáze 2B). Neexistuje žádné volání reálného
 * poskytovatele: `SimulatorProvider` je deterministický a nikam se nepřipojuje.
 * Produkční adaptér přijde v integrační fázi; rozhraní je na něj připravené.
 *
 * Simulátor není důkaz, že integrace funguje. Proto se stav funkce počítá
 * z `client_services` s `data_origin = 'production'` (viz `server/features.ts`)
 * a simulace je samostatný režim, který se v produkci nezapne.
 *
 * ---------------------------------------------------------------------------
 * Proč konverzace
 * ---------------------------------------------------------------------------
 * WhatsApp zprávy nejsou izolované jako SMS. Patří do konverzace s jedním
 * kontaktem, která má stav (open / pending / closed), počet nepřečtených a
 * poslední aktivitu. Activity Center proto zobrazuje jednu řádku na
 * konverzaci, ne na každou bublinu.
 *
 * ---------------------------------------------------------------------------
 * Idempotence a duplicity
 * ---------------------------------------------------------------------------
 *   odchod:  UNIQUE (client_id, idempotency_key) – opakovaný požadavek
 *            neodešle druhou zprávu, vrátí existující.
 *   příchod: UNIQUE (provider, provider_message_id) – stejné doručení podruhé
 *            nevytvoří druhý řádek ani nezvedne počet nepřečtených.
 *
 * Chybové kódy a texty jsou naše. Surová odpověď poskytovatele se nikdy
 * neukládá ani neposílá do portálu.
 */
import { createHash, randomUUID } from "node:crypto";
import { one, type QueryFn } from "./db";

export const WHATSAPP_CONVERSATION_STATUSES = ["open", "pending", "closed"] as const;
export const WHATSAPP_MESSAGE_STATUSES = [
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
  "received",
] as const;
export const WHATSAPP_SCENARIOS = ["delivered", "sent", "read", "failed", "pending"] as const;

export type WhatsappConversationStatus = (typeof WHATSAPP_CONVERSATION_STATUSES)[number];
export type WhatsappMessageStatus = (typeof WHATSAPP_MESSAGE_STATUSES)[number];
export type WhatsappScenario = (typeof WHATSAPP_SCENARIOS)[number];
export type WhatsappDirection = "inbound" | "outbound";
export type WhatsappActor = "system" | "client" | "admin";

/** Chyba ve vstupu – route z ní udělá 400, ne 500. */
export class WhatsappValidationError extends Error {}

/* ------------------------------ poskytovatel ------------------------------ */

export type WhatsappProviderRequest = {
  clientId: string;
  conversationId: string;
  from: string;
  to: string;
  body: string;
  idempotencyKey: string;
  attempt: number;
  scenario?: WhatsappScenario;
};

/**
 * Výsledek odeslání.
 *
 * `queued` znamená „přijato, ale stav zatím neznáme“ – zpráva zůstává
 * v `queued` a řeší se opakováním. `failed` nese náš kód a naši větu.
 */
export type WhatsappProviderResult =
  | {
      status: "sent" | "delivered" | "read";
      providerMessageId: string;
      sentAt: Date;
      deliveredAt: Date | null;
      readAt: Date | null;
    }
  | { status: "queued"; providerMessageId: null }
  | { status: "failed"; providerMessageId: string | null; errorCode: string; errorMessage: string };

/** Rozhraní, které musí splnit živý i simulační poskytovatel. */
export interface WhatsappProvider {
  readonly name: string;
  /** `true` = data jsou ukázková a UI je musí označit jako „Simulováno“. */
  readonly simulated: boolean;
  send(request: WhatsappProviderRequest): Promise<WhatsappProviderResult>;
}

/** Naše věty pro známé chyby. Nikdy nepropouštíme text poskytovatele. */
export function safeWhatsappError(code: string): string {
  switch (code) {
    case "invalid_number":
      return "Číslo kontaktu není platné.";
    case "rejected":
      return "WhatsApp zprávu odmítl.";
    case "timeout":
      return "Poskytovatel neodpověděl včas.";
    case "unavailable":
      return "WhatsApp brána je dočasně nedostupná.";
    case "window_closed":
      return "Konverzace je uzavřená. Nejprve ji znovu otevřete.";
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
export class SimulatorProvider implements WhatsappProvider {
  readonly name = "simulator";
  readonly simulated = true;

  async send(request: WhatsappProviderRequest): Promise<WhatsappProviderResult> {
    const scenario = request.scenario ?? "delivered";
    const providerMessageId = `sim_wa_${digest(
      `${request.clientId}:${request.conversationId}:${request.idempotencyKey}`,
    )}`;
    const now = new Date();

    switch (scenario) {
      case "failed":
        return {
          status: "failed",
          providerMessageId,
          errorCode: "rejected",
          errorMessage: safeWhatsappError("rejected"),
        };
      case "pending":
        // První pokus zůstane viset, druhý se dorovná. Deterministické a bez
        // čekání – testy nemusí spát.
        if (request.attempt < 2) return { status: "queued", providerMessageId: null };
        return { status: "delivered", providerMessageId, sentAt: now, deliveredAt: now, readAt: null };
      case "sent":
        return { status: "sent", providerMessageId, sentAt: now, deliveredAt: null, readAt: null };
      case "read":
        return { status: "read", providerMessageId, sentAt: now, deliveredAt: now, readAt: now };
      default:
        return { status: "delivered", providerMessageId, sentAt: now, deliveredAt: now, readAt: null };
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
export function resolveWhatsappProvider(simulated: boolean): WhatsappProvider | null {
  return simulated ? simulator : null;
}

/* -------------------------------- validace -------------------------------- */

/** Telefon uložíme bez mezer a závorek; povolujeme jen číslice a úvodní +. */
export function normalizeWhatsappPhone(raw: unknown): string {
  const text = String(raw ?? "").trim();
  const cleaned = text.replace(/[\s()/-]/g, "");
  if (!/^\+?\d{6,18}$/.test(cleaned)) {
    throw new WhatsappValidationError(
      "Zadejte telefonní číslo v mezinárodním nebo národním tvaru.",
    );
  }
  return cleaned;
}

export function normalizeWhatsappBody(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) throw new WhatsappValidationError("Text zprávy nesmí být prázdný.");
  if (text.length > 4000) {
    throw new WhatsappValidationError("Text zprávy může mít nejvýše 4000 znaků.");
  }
  return text;
}

export function normalizeWhatsappName(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.length > 120) {
    throw new WhatsappValidationError("Jméno kontaktu může mít nejvýše 120 znaků.");
  }
  return text;
}

export function normalizeIdempotencyKey(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) return randomUUID();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(text)) {
    throw new WhatsappValidationError(
      "Idempotency-Key musí mít 8–128 znaků (písmena, číslice, . _ : -).",
    );
  }
  return text;
}

export function parseConversationStatus(raw: unknown): WhatsappConversationStatus {
  const text = String(raw ?? "").trim();
  if (!(WHATSAPP_CONVERSATION_STATUSES as readonly string[]).includes(text)) {
    throw new WhatsappValidationError("Neznámý stav konverzace.");
  }
  return text as WhatsappConversationStatus;
}

/** Scénář simulace. Prázdná hodnota = výchozí chování simulátoru. */
export function whatsappScenarioOrDefault(raw: unknown): WhatsappScenario | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const text = String(raw);
  if (!(WHATSAPP_SCENARIOS as readonly string[]).includes(text)) {
    throw new WhatsappValidationError("Neznámý scénář simulace.");
  }
  return text as WhatsappScenario;
}

/* ---------------------------------- DTO ----------------------------------- */

export type WhatsappMessageDto = {
  id: string;
  conversation_id: string;
  direction: WhatsappDirection;
  body: string;
  status: WhatsappMessageStatus;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  /** Data jsou ukázková (simulátor). UI to musí označit. */
  simulated: boolean;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
};

export type WhatsappConversationDto = {
  id: string;
  client_id?: string;
  client_name?: string;
  assistant_id: string | null;
  contact_phone: string;
  contact_name: string | null;
  business_phone: string;
  status: WhatsappConversationStatus;
  unread_count: number;
  simulated: boolean;
  created_at: string;
  updated_at: string;
  last_message_at: string;
  last_inbound_at: string | null;
  last_message: {
    body: string;
    direction: WhatsappDirection;
    status: WhatsappMessageStatus;
    created_at: string;
  } | null;
};

export type WhatsappEventDto = {
  message_id: string;
  status: WhatsappMessageStatus;
  note: string | null;
  actor: string;
  created_at: string;
};

type Row = Record<string, unknown>;

const iso = (value: unknown): string | null => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
};

export function toWhatsappMessageDto(row: Row): WhatsappMessageDto {
  return {
    id: String(row.id),
    conversation_id: String(row.conversation_id),
    direction: String(row.direction) as WhatsappDirection,
    body: String(row.body),
    status: String(row.status) as WhatsappMessageStatus,
    error_code: row.error_code ? String(row.error_code) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    attempts: Number(row.attempts ?? 0),
    simulated: row.data_origin === "mock" || row.simulation_scenario !== null,
    created_at: iso(row.created_at) ?? "",
    sent_at: iso(row.sent_at),
    delivered_at: iso(row.delivered_at),
    read_at: iso(row.read_at),
    failed_at: iso(row.failed_at),
  };
}

export function toWhatsappConversationDto(
  row: Row,
  options: { admin?: boolean } = {},
): WhatsappConversationDto {
  const dto: WhatsappConversationDto = {
    id: String(row.id),
    assistant_id: row.assistant_id ? String(row.assistant_id) : null,
    contact_phone: String(row.contact_phone),
    contact_name: row.contact_name ? String(row.contact_name) : null,
    business_phone: String(row.business_phone),
    status: String(row.status) as WhatsappConversationStatus,
    unread_count: Number(row.unread_count ?? 0),
    simulated: row.data_origin === "mock" || row.simulation_scenario !== null,
    created_at: iso(row.created_at) ?? "",
    updated_at: iso(row.updated_at) ?? "",
    last_message_at: iso(row.last_message_at) ?? "",
    last_inbound_at: iso(row.last_inbound_at),
    last_message: row.last_body
      ? {
          body: String(row.last_body),
          direction: String(row.last_direction) as WhatsappDirection,
          status: String(row.last_status) as WhatsappMessageStatus,
          created_at: iso(row.last_created_at) ?? "",
        }
      : null,
  };
  if (options.admin) {
    dto.client_id = String(row.client_id);
    dto.client_name = row.client_name ? String(row.client_name) : undefined;
  }
  return dto;
}

/* -------------------------------- zápis ----------------------------------- */

async function logEvent(
  q: QueryFn,
  input: {
    messageId: string;
    clientId: string;
    status: WhatsappMessageStatus;
    note?: string | null;
    actor?: WhatsappActor;
  },
): Promise<void> {
  await q(
    `INSERT INTO whatsapp_message_events (message_id, client_id, status, note, actor)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.messageId, input.clientId, input.status, input.note ?? null, input.actor ?? "system"],
  );
}

async function touchConversation(q: QueryFn, conversationId: string): Promise<void> {
  await q(
    `UPDATE whatsapp_conversations
        SET last_message_at = now(), updated_at = now()
      WHERE id = $1`,
    [conversationId],
  );
}

async function findConversation(
  q: QueryFn,
  input: { clientId: string | null; id: string },
): Promise<Row | null> {
  const params: unknown[] = [input.id];
  let where = `cv.id = $1`;
  if (input.clientId) {
    params.push(input.clientId);
    where += ` AND cv.client_id = $2`;
  }
  return one<Row>(
    q,
    `SELECT cv.*, c.company_name AS client_name,
            lm.body AS last_body, lm.direction AS last_direction,
            lm.status AS last_status, lm.created_at AS last_created_at
       FROM whatsapp_conversations cv
       JOIN clients c ON c.id = cv.client_id
       LEFT JOIN LATERAL (
         SELECT wm.body, wm.direction, wm.status, wm.created_at
           FROM whatsapp_messages wm
          WHERE wm.conversation_id = cv.id AND wm.client_id = cv.client_id
          ORDER BY wm.created_at DESC, wm.id DESC
          LIMIT 1
       ) lm ON true
      WHERE ${where}`,
    params,
  );
}

async function findMessage(q: QueryFn, input: { clientId: string; id: string }): Promise<Row | null> {
  return one<Row>(
    q,
    `SELECT * FROM whatsapp_messages WHERE id = $1 AND client_id = $2`,
    [input.id, input.clientId],
  );
}

export type EnsureConversationInput = {
  clientId: string;
  assistantId?: string | null;
  contactPhone: unknown;
  contactName?: unknown;
  businessPhone: unknown;
  simulated: boolean;
  dataOrigin?: "production" | "mock";
  /** Explicitní založení konverzace znovu otevře i uzavřenou. */
  reopen?: boolean;
};

/**
 * Najde nebo založí konverzaci pro kontakt.
 *
 * Unikátní klíč `(client_id, contact_phone)` drží jednu konverzaci na kontakt.
 * Při konfliktu se nemění číslo firmy ani historie, jen se doplní jméno a
 * případný asistent. Volající rozhoduje, zda se má uzavřená konverzace otevřít.
 */
export async function ensureConversation(
  q: QueryFn,
  input: EnsureConversationInput,
): Promise<Row> {
  const contactPhone = normalizeWhatsappPhone(input.contactPhone);
  const businessPhone = normalizeWhatsappPhone(input.businessPhone);
  const contactName = normalizeWhatsappName(input.contactName);

  const row = await one<Row>(
    q,
    `INSERT INTO whatsapp_conversations
       (client_id, assistant_id, contact_phone, contact_name, business_phone,
        status, simulation_scenario, data_origin)
     VALUES ($1,$2,$3,$4,$5,'open',$6,$7)
     ON CONFLICT (client_id, contact_phone) DO UPDATE
       SET updated_at = now(),
           contact_name = coalesce(EXCLUDED.contact_name, whatsapp_conversations.contact_name),
           assistant_id = coalesce(whatsapp_conversations.assistant_id, EXCLUDED.assistant_id)
     RETURNING *`,
    [
      input.clientId,
      input.assistantId ?? null,
      contactPhone,
      contactName,
      businessPhone,
      input.simulated ? "delivered" : null,
      input.dataOrigin ?? (input.simulated ? "mock" : "production"),
    ],
  );
  if (!row) throw new Error("Konverzaci se nepodařilo založit.");

  if (input.reopen && row.status !== "open") {
    const reopened = await one<Row>(
      q,
      `UPDATE whatsapp_conversations
          SET status = 'open', closed_at = NULL, updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [row.id],
    );
    if (reopened) return reopened;
  }
  return row;
}

/** Zapíše výsledek poskytovatele do zprávy a do historie. */
async function applyMessageResult(
  q: QueryFn,
  input: {
    messageId: string;
    clientId: string;
    result: WhatsappProviderResult;
    attempts: number;
    actor: WhatsappActor;
  },
): Promise<void> {
  const { result } = input;
  if (result.status === "failed") {
    await q(
      `UPDATE whatsapp_messages
          SET status = 'failed', attempts = $2, failed_at = now(), updated_at = now(),
              error_code = $3, error_message = $4,
              provider_message_id = coalesce(provider_message_id, $5)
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
      `UPDATE whatsapp_messages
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
    `UPDATE whatsapp_messages
        SET status = $2, attempts = $3,
            sent_at = coalesce($4::timestamptz, sent_at, now()),
            delivered_at = $5::timestamptz,
            read_at = $6::timestamptz,
            updated_at = now(), provider_message_id = $7,
            error_code = NULL, error_message = NULL
      WHERE id = $1`,
    [
      input.messageId,
      result.status,
      input.attempts,
      result.sentAt,
      result.deliveredAt,
      result.readAt,
      result.providerMessageId,
    ],
  );
  await logEvent(q, {
    messageId: input.messageId,
    clientId: input.clientId,
    status: result.status,
    note:
      result.status === "read"
        ? "Zpráva doručena a přečtena."
        : result.status === "delivered"
          ? "Zpráva doručena."
          : "Zpráva předána WhatsAppu.",
    actor: input.actor,
  });
}

export type SendWhatsappInput = {
  clientId: string;
  conversationId: string;
  body: unknown;
  idempotencyKey: string;
  scenario?: WhatsappScenario;
  simulated: boolean;
  actor: "client" | "admin" | "system";
  dataOrigin?: "production" | "mock";
};

export type SendWhatsappResult =
  | {
      kind: "ok";
      message: WhatsappMessageDto;
      conversation: WhatsappConversationDto;
      duplicate: boolean;
    }
  | { kind: "missing" }
  | { kind: "closed" }
  | { kind: "not_configured" }
  | { kind: "invalid"; message: string };

/**
 * Odešle zprávu do existující konverzace.
 *
 * Pořadí je záměrné: nejdřív idempotentní INSERT, potom volání poskytovatele.
 * Kdyby se posílalo první, dva souběžné požadavky by mohly odeslat dvakrát.
 */
export async function sendWhatsappMessage(
  q: QueryFn,
  input: SendWhatsappInput,
): Promise<SendWhatsappResult> {
  const body = normalizeWhatsappBody(input.body);
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const conversation = await findConversation(q, {
    clientId: input.clientId,
    id: input.conversationId,
  });
  if (!conversation) return { kind: "missing" };
  if (conversation.status === "closed") return { kind: "closed" };

  const inserted = await one<{ id: string }>(
    q,
    `INSERT INTO whatsapp_messages
       (conversation_id, client_id, direction, body, status, idempotency_key,
        provider, attempts, simulation_scenario, data_origin)
     VALUES ($1,$2,'outbound',$3,'queued',$4,$5,0,$6,$7)
     ON CONFLICT (client_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      input.conversationId,
      input.clientId,
      body,
      idempotencyKey,
      input.simulated ? simulator.name : "unconfigured",
      input.simulated ? (input.scenario ?? "delivered") : null,
      input.dataOrigin ?? (input.simulated ? "mock" : "production"),
    ],
  );

  if (!inserted) {
    const existing = await one<Row>(
      q,
      `SELECT * FROM whatsapp_messages WHERE client_id = $1 AND idempotency_key = $2`,
      [input.clientId, idempotencyKey],
    );
    if (!existing) return { kind: "missing" };
    const current = await findConversation(q, { clientId: input.clientId, id: input.conversationId });
    if (!current) return { kind: "missing" };
    return {
      kind: "ok",
      message: toWhatsappMessageDto(existing),
      conversation: toWhatsappConversationDto(current),
      duplicate: true,
    };
  }

  const messageId = inserted.id;
  await logEvent(q, {
    messageId,
    clientId: input.clientId,
    status: "queued",
    note: "Zpráva přijata k odeslání.",
    actor: input.actor,
  });

  const provider = resolveWhatsappProvider(input.simulated);
  let result: WhatsappProviderResult;
  if (!provider) {
    result = {
      status: "failed",
      providerMessageId: null,
      errorCode: "unavailable",
      errorMessage: safeWhatsappError("unavailable"),
    };
  } else {
    result = await provider.send({
      clientId: input.clientId,
      conversationId: input.conversationId,
      from: String(conversation.business_phone),
      to: String(conversation.contact_phone),
      body,
      idempotencyKey,
      attempt: 1,
      scenario: input.scenario,
    });
  }

  await applyMessageResult(q, {
    messageId,
    clientId: input.clientId,
    result,
    attempts: 1,
    actor: input.actor,
  });
  await touchConversation(q, input.conversationId);

  const [message, current] = await Promise.all([
    findMessage(q, { clientId: input.clientId, id: messageId }),
    findConversation(q, { clientId: input.clientId, id: input.conversationId }),
  ]);
  if (!message || !current) return { kind: "missing" };
  return {
    kind: "ok",
    message: toWhatsappMessageDto(message),
    conversation: toWhatsappConversationDto(current),
    duplicate: false,
  };
}

export type StartConversationInput = {
  clientId: string;
  assistantId?: string | null;
  contactPhone: unknown;
  contactName?: unknown;
  body: unknown;
  idempotencyKey: string;
  scenario?: WhatsappScenario;
  simulated: boolean;
  actor: "client" | "admin" | "system";
  dataOrigin?: "production" | "mock";
};

export type StartConversationResult =
  | {
      kind: "ok";
      conversation: WhatsappConversationDto;
      message: WhatsappMessageDto;
      duplicate: boolean;
    }
  | { kind: "invalid"; message: string }
  | { kind: "not_configured" };

/**
 * Založí konverzaci (nebo otevře existující) a hned odešle první zprávu.
 * Takhle se chová WhatsApp v praxi: nový chat vzniká prvním textem.
 */
export async function startConversation(
  q: QueryFn,
  input: StartConversationInput,
): Promise<StartConversationResult> {
  let businessPhone = "";
  if (input.assistantId) {
    const assistant = await one<{ phone_number: string | null }>(
      q,
      `SELECT phone_number FROM assistants WHERE id = $1 AND client_id = $2`,
      [input.assistantId, input.clientId],
    );
    businessPhone = assistant?.phone_number?.trim() ?? "";
  } else {
    const client = await one<{ phone: string | null }>(
      q,
      `SELECT phone FROM clients WHERE id = $1`,
      [input.clientId],
    );
    businessPhone = client?.phone?.trim() ?? "";
  }
  if (!businessPhone) {
    return { kind: "invalid", message: "Nemáte nastavené telefonní číslo pro WhatsApp." };
  }

  const conversation = await ensureConversation(q, {
    clientId: input.clientId,
    assistantId: input.assistantId,
    contactPhone: input.contactPhone,
    contactName: input.contactName,
    businessPhone,
    simulated: input.simulated,
    dataOrigin: input.dataOrigin,
    reopen: true,
  });

  const sent = await sendWhatsappMessage(q, {
    clientId: input.clientId,
    conversationId: String(conversation.id),
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    scenario: input.scenario,
    simulated: input.simulated,
    actor: input.actor,
    dataOrigin: input.dataOrigin,
  });
  if (sent.kind === "ok") {
    return {
      kind: "ok",
      conversation: sent.conversation,
      message: sent.message,
      duplicate: sent.duplicate,
    };
  }
  if (sent.kind === "invalid") return { kind: "invalid", message: sent.message };
  if (sent.kind === "not_configured") return { kind: "not_configured" };
  return { kind: "invalid", message: "Konverzaci se nepodařilo založit." };
}

export type RetryWhatsappResult =
  | { kind: "ok"; message: WhatsappMessageDto }
  | { kind: "missing" }
  | { kind: "not_retryable" }
  | { kind: "exhausted" }
  | { kind: "closed" }
  | { kind: "not_configured" };

/**
 * Opakování odeslání.
 *
 * Povoleno je jen pro `failed` a `queued`, maximálně tři pokusy. Zpráva se
 * neposílá znovu pod novým klíčem – zůstává stejná, mění se jen stav a
 * historie, takže je dohledatelné, co se stalo.
 */
export async function retryWhatsappMessage(
  q: QueryFn,
  input: {
    clientId: string;
    id: string;
    actor: "client" | "admin" | "system";
    scenario?: WhatsappScenario;
  },
): Promise<RetryWhatsappResult> {
  const row = await findMessage(q, { clientId: input.clientId, id: input.id });
  if (!row) return { kind: "missing" };

  const conversation = await findConversation(q, {
    clientId: input.clientId,
    id: String(row.conversation_id),
  });
  if (!conversation) return { kind: "missing" };
  if (conversation.status === "closed") return { kind: "closed" };

  if (row.status !== "failed" && row.status !== "queued") return { kind: "not_retryable" };
  const attempts = Number(row.attempts ?? 0);
  if (attempts >= 3) return { kind: "exhausted" };

  const simulated = row.data_origin === "mock" || row.simulation_scenario !== null;
  const provider = resolveWhatsappProvider(simulated);
  if (!provider) return { kind: "not_configured" };

  const scenario =
    input.scenario ??
    (row.simulation_scenario ? (String(row.simulation_scenario) as WhatsappScenario) : undefined);

  const result = await provider.send({
    clientId: input.clientId,
    conversationId: String(row.conversation_id),
    from: String(conversation.business_phone),
    to: String(conversation.contact_phone),
    body: String(row.body),
    idempotencyKey: String(row.idempotency_key),
    attempt: attempts + 1,
    scenario,
  });

  await applyMessageResult(q, {
    messageId: input.id,
    clientId: input.clientId,
    result,
    attempts: attempts + 1,
    actor: input.actor,
  });
  await touchConversation(q, String(row.conversation_id));

  const updated = await findMessage(q, { clientId: input.clientId, id: input.id });
  return updated ? { kind: "ok", message: toWhatsappMessageDto(updated) } : { kind: "missing" };
}

/* ------------------------------- příchozí --------------------------------- */

export type InboundWhatsappInput = {
  clientId: string;
  assistantId?: string | null;
  from: unknown;
  to: unknown;
  body: unknown;
  contactName?: unknown;
  providerMessageId?: string;
  simulated: boolean;
};

export type InboundWhatsappResult = {
  kind: "ok";
  message: WhatsappMessageDto;
  conversation: WhatsappConversationDto;
  duplicate: boolean;
};

/**
 * Příchozí zpráva.
 *
 * Duplicitu drží `UNIQUE (provider, provider_message_id)`. Když poskytovatel
 * pošle stejné doručení dvakrát, druhý pokus vrátí existující řádek a
 * **nezvedne** počet nepřečtených ani last_message_at.
 *
 * Příchozí zpráva znovu otevře i uzavřenou konverzaci – kontakt má právo
 * zahájit nové vlákno.
 */
export async function receiveWhatsapp(
  q: QueryFn,
  input: InboundWhatsappInput,
): Promise<InboundWhatsappResult> {
  const from = normalizeWhatsappPhone(input.from);
  const to = normalizeWhatsappPhone(input.to);
  const body = normalizeWhatsappBody(input.body);
  const provider = input.simulated ? simulator.name : "unconfigured";
  const providerMessageId =
    String(input.providerMessageId ?? "").trim() ||
    `in_${digest(`${input.clientId}:${from}:${to}:${body}`)}`;
  if (!/^[A-Za-z0-9._:-]{6,128}$/.test(providerMessageId)) {
    throw new WhatsappValidationError("Neplatný identifikátor zprávy poskytovatele.");
  }

  const conversation = await ensureConversation(q, {
    clientId: input.clientId,
    assistantId: input.assistantId,
    contactPhone: from,
    contactName: input.contactName,
    businessPhone: to,
    simulated: input.simulated,
    dataOrigin: input.simulated ? "mock" : "production",
  });

  const inserted = await one<{ id: string }>(
    q,
    `INSERT INTO whatsapp_messages
       (conversation_id, client_id, direction, body, status, idempotency_key,
        provider, provider_message_id, attempts, data_origin)
     VALUES ($1,$2,'inbound',$3,'received',$4,$5,$6,0,$7)
     ON CONFLICT (provider, provider_message_id)
       WHERE provider_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      conversation.id,
      input.clientId,
      body,
      `inbound:${providerMessageId}`,
      provider,
      providerMessageId,
      input.simulated ? "mock" : "production",
    ],
  );

  if (!inserted) {
    const existing = await one<Row>(
      q,
      `SELECT * FROM whatsapp_messages WHERE provider = $1 AND provider_message_id = $2`,
      [provider, providerMessageId],
    );
    if (!existing) throw new Error("Příchozí WhatsApp zprávu se nepodařilo dohledat.");
    const current = await findConversation(q, {
      clientId: input.clientId,
      id: String(conversation.id),
    });
    if (!current) throw new Error("Konverzaci se nepodařilo dohledat.");
    return {
      kind: "ok",
      message: toWhatsappMessageDto(existing),
      conversation: toWhatsappConversationDto(current),
      duplicate: true,
    };
  }

  await logEvent(q, {
    messageId: inserted.id,
    clientId: input.clientId,
    status: "received",
    note: "Příchozí zpráva.",
  });
  await q(
    `UPDATE whatsapp_conversations
        SET unread_count = unread_count + 1,
            last_message_at = now(),
            last_inbound_at = now(),
            updated_at = now(),
            status = 'open',
            closed_at = NULL
      WHERE id = $1`,
    [conversation.id],
  );

  const [message, current] = await Promise.all([
    findMessage(q, { clientId: input.clientId, id: inserted.id }),
    findConversation(q, { clientId: input.clientId, id: String(conversation.id) }),
  ]);
  if (!message || !current) throw new Error("Příchozí WhatsApp zprávu se nepodařilo načíst.");
  return {
    kind: "ok",
    message: toWhatsappMessageDto(message),
    conversation: toWhatsappConversationDto(current),
    duplicate: false,
  };
}

/* -------------------------------- čtení ----------------------------------- */

export type ListWhatsappInput = {
  clientId: string | null;
  status?: WhatsappConversationStatus | null;
  q?: string | null;
  page: number;
  limit: number;
};

export async function listWhatsappConversations(
  q: QueryFn,
  input: ListWhatsappInput,
): Promise<{ conversations: WhatsappConversationDto[]; total: number; admin: boolean }> {
  const admin = input.clientId === null;
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.clientId) {
    params.push(input.clientId);
    where.push(`cv.client_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    where.push(`cv.status = $${params.length}`);
  }
  const search = String(input.q ?? "").trim();
  if (search) {
    params.push(`%${search}%`);
    where.push(
      `(cv.contact_name ILIKE $${params.length}
        OR replace(cv.contact_phone, ' ', '') ILIKE $${params.length})`,
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const [total] = await q<{ count: string }>(
    `SELECT count(*) AS count FROM whatsapp_conversations cv ${whereSql}`,
    params,
  );
  const rows = await q<Row>(
    `SELECT cv.*, c.company_name AS client_name,
            lm.body AS last_body, lm.direction AS last_direction,
            lm.status AS last_status, lm.created_at AS last_created_at
       FROM whatsapp_conversations cv
       JOIN clients c ON c.id = cv.client_id
       LEFT JOIN LATERAL (
         SELECT wm.body, wm.direction, wm.status, wm.created_at
           FROM whatsapp_messages wm
          WHERE wm.conversation_id = cv.id AND wm.client_id = cv.client_id
          ORDER BY wm.created_at DESC, wm.id DESC
          LIMIT 1
       ) lm ON true
       ${whereSql}
      ORDER BY cv.last_message_at DESC, cv.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, input.limit, (input.page - 1) * input.limit],
  );
  return {
    conversations: rows.map((row) => toWhatsappConversationDto(row, { admin })),
    total: Number(total?.count ?? 0),
    admin,
  };
}

export type WhatsappThread = {
  conversation: WhatsappConversationDto;
  messages: WhatsappMessageDto[];
  events: WhatsappEventDto[];
} | null;

/** Detail konverzace + celá historie zpráv a stavů. Cizí konverzace = null. */
export async function getWhatsappConversation(
  q: QueryFn,
  input: { clientId: string | null; id: string },
): Promise<WhatsappThread> {
  const admin = input.clientId === null;
  const row = await findConversation(q, { clientId: input.clientId, id: input.id });
  if (!row) return null;

  const messages = await q<Row>(
    `SELECT id, conversation_id, direction, body, status, error_code, error_message,
            attempts, simulation_scenario, data_origin, created_at,
            sent_at, delivered_at, read_at, failed_at
       FROM whatsapp_messages
      WHERE conversation_id = $1 AND client_id = $2
      ORDER BY created_at, id
      LIMIT 500`,
    [input.id, row.client_id],
  );
  const events = await q<{
    message_id: string;
    status: string;
    note: string | null;
    actor: string;
    created_at: Date;
  }>(
    `SELECT e.message_id, e.status, e.note, e.actor, e.created_at
       FROM whatsapp_message_events e
       JOIN whatsapp_messages m ON m.id = e.message_id
      WHERE m.conversation_id = $1 AND m.client_id = $2
      ORDER BY e.created_at, e.id`,
    [input.id, row.client_id],
  );

  return {
    conversation: toWhatsappConversationDto(row, { admin }),
    messages: messages.map(toWhatsappMessageDto),
    events: events.map((event) => ({
      message_id: String(event.message_id),
      status: event.status as WhatsappMessageStatus,
      note: event.note,
      actor: event.actor,
      created_at: iso(event.created_at) ?? "",
    })),
  };
}

export type UpdateConversationResult =
  | { kind: "ok"; conversation: WhatsappConversationDto }
  | { kind: "missing" };

/** Změna životního cyklu. Uzavření nastaví closed_at, otevření ho zruší. */
export async function updateConversationStatus(
  q: QueryFn,
  input: {
    clientId: string | null;
    id: string;
    status: WhatsappConversationStatus;
  },
): Promise<UpdateConversationResult> {
  const existing = await findConversation(q, { clientId: input.clientId, id: input.id });
  if (!existing) return { kind: "missing" };
  await q(
    `UPDATE whatsapp_conversations
        SET status = $2,
            closed_at = CASE WHEN $2 = 'closed' THEN now() ELSE NULL END,
            updated_at = now()
      WHERE id = $1`,
    [input.id, input.status],
  );
  const row = await findConversation(q, { clientId: input.clientId, id: input.id });
  return row
    ? { kind: "ok", conversation: toWhatsappConversationDto(row, { admin: input.clientId === null }) }
    : { kind: "missing" };
}

/** Označí konverzaci za přečtenou (vynuluje nepřečtené příchozí). */
export async function markConversationRead(
  q: QueryFn,
  input: { clientId: string; id: string },
): Promise<WhatsappConversationDto | null> {
  await q(
    `UPDATE whatsapp_conversations
        SET unread_count = 0, updated_at = now()
      WHERE id = $1 AND client_id = $2`,
    [input.id, input.clientId],
  );
  const row = await findConversation(q, { clientId: input.clientId, id: input.id });
  return row ? toWhatsappConversationDto(row) : null;
}
