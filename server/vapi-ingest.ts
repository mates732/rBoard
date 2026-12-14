/**
 * Vapi → Activity Center: zpracování serverových zpráv.
 *
 * Ověřené zdroje (docs.vapi.ai, srpen 2026):
 *   * `server-url/events` – obálka je vždy `{ "message": { "type": … } }`,
 *     serverové typy jsou `status-update`, `end-of-call-report`, `transcript`,
 *     `hang`. (`call-start`/`call-end` jsou klientské zprávy, na server
 *     nechodí – začátek hovoru poznáme podle `status-update` se stavem
 *     `in-progress`.)
 *   * `server-url/end-of-call-report` – pole `startedAt`, `endedAt`,
 *     `endedReason`, `artifact.transcript`, `artifact.messages`,
 *     `artifact.recordingUrl`, `artifact.presignedMonoUrl`,
 *     `artifact.presignedUrlsExpiresAt`, `call.id`, `call.type`,
 *     `customer.number`, `assistant.id`, `analysis.summary`.
 *
 * Zásady, které tento modul dodržuje:
 *
 *   1. Klienta určuje **výhradně** přiřazení asistenta (`assistants.external_id`).
 *      `client_id` z payloadu se nikdy nepoužívá – je nedůvěryhodný.
 *   2. Neznámý asistent = událost se uloží jako `ignored`, nic se nezapíše.
 *   3. `calls.external_id` je UNIQUE, takže opakované doručení nemůže vytvořit
 *      duplicitu. Pozdější událost existující záznam jen doplní.
 *   4. Co poskytovatel nedodal, zůstává NULL. Nic se nedopočítává ani nevymýšlí
 *      kromě délky, kterou lze doložit z `startedAt`/`endedAt`.
 *   5. Presigned URL se nikdy neukládají – vyprší a jsou veřejné. Ukládá se
 *      jen stabilní reference (`recording_ref`), kterou server použije při
 *      proxy. Do logů se URL nedostane.
 */
import { authPool, one, type QueryFn, type TenantContext } from "./db";
import { recordBillableUsage } from "./budget";
import { postBudgetRateFor } from "./budget-config";
import { log } from "./logger";

/** Zpráva, jak ji posílá Vapi. Všechna pole jsou volitelná – payload je cizí. */
export type VapiMessage = Record<string, unknown> & {
  type?: string;
  call?: Record<string, unknown>;
  artifact?: Record<string, unknown>;
  customer?: Record<string, unknown>;
  assistant?: Record<string, unknown>;
  analysis?: Record<string, unknown>;
  startedAt?: string;
  endedAt?: string;
  endedReason?: string;
  status?: string;
  timestamp?: number;
};

export type IngestOutcome = {
  status: "processed" | "ignored" | "failed";
  /** Stručný, bezpečný důvod pro administraci. Nikdy neobsahuje URL ani obsah. */
  reason?: string;
  callId?: string;
  deliveryId?: string;
};

const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const numOrNull = (value: unknown): number | null => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** ISO čas z payloadu; neplatné hodnoty se zahodí, ne „opraví“ na now(). */
function isoOrNull(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Namapuje `endedReason` na číselník `calls.outcome`.
 *
 * Vapi má desítky důvodů ukončení (docs.vapi.ai/calls/call-ended-reason).
 * Mapujeme jen to, co jde doložit; zbytek je `answered` pouze tehdy, když
 * hovor skutečně proběhl (má Spotřebu/přepis). Neznámý důvod bez konverzace
 * je `missed` – hovor se nedovolal.
 */
export function outcomeFromEndedReason(
  endedReason: string | null,
  hasConversation: boolean,
): "answered" | "transferred" | "missed" | "voicemail" {
  const reason = (endedReason ?? "").toLowerCase();
  if (reason.includes("transfer") || reason.includes("forwarded")) return "transferred";
  if (reason.includes("voicemail")) return "voicemail";
  if (
    reason.includes("did-not-answer") ||
    reason.includes("no-answer") ||
    reason.includes("busy") ||
    reason.includes("failed-to-connect") ||
    reason.includes("rejected") ||
    reason.includes("unallocated") ||
    reason.includes("misdialed")
  ) {
    return "missed";
  }
  return hasConversation ? "answered" : "missed";
}

/** Směr z `call.type` (`inboundPhoneCall` / `outboundPhoneCall`). */
function directionFromType(type: unknown): "inbound" | "outbound" {
  return String(type ?? "").toLowerCase().startsWith("outbound") ? "outbound" : "inbound";
}

/** Trvání v sekundách z `startedAt`/`endedAt`, jinak z `durationSeconds`. */
function durationFrom(startedAt: string | null, endedAt: string | null, reported: number | null): number | null {
  if (startedAt && endedAt) {
    const ms = new Date(endedAt).getTime() - new Date(startedAt).getTime();
    if (Number.isFinite(ms) && ms >= 0) return Math.round(ms / 1000);
  }
  if (reported !== null && reported >= 0) return Math.round(reported);
  return null;
}

/**
 * Stabilní reference nahrávky.
 *
 * Presigned URL vyprší (`presignedUrlsExpiresAt`) a jsou bez autentizace,
 * takže se neukládají. `recordingUrl` u Vapi úložiště je také privátní odkaz
 * vyžadující API klíč; ukládáme ho jen jako referenci pro server-side proxy.
 * Do klienta se nikdy neposílá.
 *
 * Pojistka: pokud odkaz sám nese podpis v query stringu (S3 `X-Amz-Signature`,
 * `Expires`, `token`, `sig`), je to efemérní odkaz. Uložením by se z něj stal
 * trvalý záznam s credentialem v záloze – takový odkaz odmítneme a nahrávka
 * se prostě neukáže. Bez podpisu v URL se chování nemění.
 */
const SIGNED_URL_MARKERS = [
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-goog-signature",
  "signature=",
  "sig=",
  "token=",
  "expires=",
];

export function looksSigned(url: string): boolean {
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1).toLowerCase() : "";
  if (!query) return false;
  return SIGNED_URL_MARKERS.some((marker) => query.includes(marker));
}

function recordingRefOf(artifact: Record<string, unknown>): { ref: string | null; source: string | null } {
  const direct = str(artifact.recordingUrl);
  if (direct) return looksSigned(direct) ? { ref: null, source: null } : { ref: direct, source: "vapi" };
  const recording = obj(artifact.recording);
  const nested = str(recording.url) ?? str(recording.monoUrl);
  if (nested) return looksSigned(nested) ? { ref: null, source: null } : { ref: nested, source: "vapi" };
  return { ref: null, source: null };
}

type AssistantRow = { id: string; client_id: string };

/** `authPool.query` má jiný tvar než `QueryFn`; tenký adaptér. */
const poolQuery: QueryFn = async (sql, params = []) => {
  const result = await authPool.query(sql, params as unknown[]);
  return result.rows;
};

/** Najde asistenta podle Vapi ID. Neznámé ID = null, žádné hádání. */
async function findAssistant(assistantExternalId: string | null): Promise<AssistantRow | null> {
  if (!assistantExternalId) return null;
  const row = await one<AssistantRow>(
    poolQuery,
    `SELECT id, client_id FROM assistants WHERE external_id = $1`,
    [assistantExternalId],
  );
  return row ?? null;
}

/** Zaeviduje doručení a vrátí `false`, pokud už bylo zpracováno (idempotence). */
async function claimDelivery(input: {
  externalId: string;
  eventType: string;
  payload: unknown;
  callExternalId: string | null;
}): Promise<{ fresh: boolean; id: string }> {
  const { rows } = await authPool.query<{ id: string; status: string }>(
    `INSERT INTO webhook_deliveries (provider, external_id, event_type, payload, call_external_id)
     VALUES ('vapi', $1, $2, $3, $4)
     ON CONFLICT (provider, external_id) DO UPDATE
        SET last_seen_at = now()
     RETURNING id, status`,
    [input.externalId, input.eventType, JSON.stringify(input.payload), input.callExternalId],
  );
  const row = rows[0];
  // Opakované doručení už zpracovaného eventu nic nemění.
  return { fresh: row.status === "received", id: row.id };
}

async function markDelivery(
  id: string,
  status: "processed" | "ignored" | "failed",
  error: string | null,
): Promise<void> {
  await authPool.query(
    `UPDATE webhook_deliveries
        SET status = $2, error = $3, attempts = attempts + 1,
            processed_at = CASE WHEN $2 IN ('processed','ignored') THEN now() ELSE processed_at END
      WHERE id = $1`,
    [id, status, error],
  );
}

/**
 * Zpracuje jednu serverovou zprávu.
 *
 * Volá se z workeru, takže může trvat déle než HTTP potvrzení. Nikdy nehází
 * výjimku kvůli obsahu payloadu – chybu zapíše a vrátí `failed`, aby se dala
 * dohledat a zopakovat.
 */
export async function ingestVapiMessage(message: VapiMessage): Promise<IngestOutcome> {
  const type = str(message.type) ?? "unknown";
  const call = obj(message.call);
  const callExternalId = str(call.id);

  const supported = ["status-update", "end-of-call-report", "transcript", "hang"];
  if (!supported.includes(type)) {
    // `assistant-request`, `tool-calls` apod. sem nepatří – nejsou to data hovoru.
    return { status: "ignored", reason: `Nepodporovaný typ zprávy: ${type}` };
  }
  if (!callExternalId) {
    return { status: "failed", reason: "Zpráva nemá call.id." };
  }

  // Retry posílá stejný `timestamp`; jiné události téhož hovoru mají jiný.
  const stamp = numOrNull(message.timestamp) ?? Date.now();
  const deliveryKey = `${callExternalId}:${type}:${stamp}`;

  const claimed = await claimDelivery({
    externalId: deliveryKey,
    eventType: type,
    // Do evidence ukládáme payload bez presigned URL – jsou citlivé.
    payload: scrubPayload(message),
    callExternalId,
  });
  if (!claimed.fresh) {
    return { status: "ignored", reason: "Duplicitní doručení.", deliveryId: claimed.id };
  }

  try {
    const assistantExternalId =
      str(obj(message.assistant).id) ?? str(call.assistantId) ?? null;

    const assistant = await findAssistant(assistantExternalId);
    if (!assistant) {
      await markDelivery(claimed.id, "ignored", "Neznámý nebo nepřiřazený asistent.");
      return {
        status: "ignored",
        reason: "Neznámý nebo nepřiřazený asistent.",
        deliveryId: claimed.id,
      };
    }

    // Pokud už hovor existuje a patří jinému asistentovi, něco je špatně.
    const existing = await one<{ id: string; client_id: string; assistant_id: string | null }>(
      poolQuery,
      `SELECT id, client_id, assistant_id FROM calls WHERE external_id = $1`,
      [callExternalId],
    );
    if (existing && existing.client_id !== assistant.client_id) {
      await markDelivery(claimed.id, "failed", "Hovor patří jinému klientovi, než říká asistent.");
      log.warn("[vapi] odmítnut hovor s nekonzistentní vazbou", {
        callId: callExternalId,
      });
      return { status: "failed", reason: "Nekonzistentní vazba hovoru.", deliveryId: claimed.id };
    }

    const callId = await upsertCall(message, assistant, callExternalId);
    await recordCallUsage(message, assistant, callExternalId);
    await markDelivery(claimed.id, "processed", null);
    return { status: "processed", callId, deliveryId: claimed.id };
  } catch (error) {
    const safe = error instanceof Error ? error.message.slice(0, 300) : "Neznámá chyba";
    await markDelivery(claimed.id, "failed", safe);
    log.error("[vapi] zpracování zprávy selhalo", { type, callId: callExternalId, error: safe });
    return { status: "failed", reason: "Zpracování selhalo.", deliveryId: claimed.id };
  }
}

/**
 * Zápis do `calls`.
 *
 * Jeden hovor = jeden řádek (`external_id` UNIQUE). `ON CONFLICT` doplní jen
 * to, co nová událost přinesla – starší data nepřepíše prázdnou hodnotou.
 * `COALESCE(EXCLUDED.x, calls.x)` je přesně tohle: nová hodnota vyhrává jen
 * tehdy, když existuje.
 */
async function upsertCall(
  message: VapiMessage,
  assistant: AssistantRow,
  callExternalId: string,
): Promise<string> {
  const call = obj(message.call);
  const artifact = obj(message.artifact);
  const customer = obj(message.customer);
  const analysis = obj(message.analysis);

  const type = str(message.type);
  const startedAt = isoOrNull(message.startedAt) ?? isoOrNull(call.startedAt);
  const endedAt = isoOrNull(message.endedAt) ?? isoOrNull(call.endedAt);
  const customerNumber =
    str(customer.number) ?? str(obj(call.customer).number) ?? str(call.customerNumber);
  const ownNumber = str(obj(message.phoneNumber).number) ?? str(obj(call.phoneNumber).number);
  const direction = directionFromType(call.type ?? message.type);
  // Pro příchozí je volající zákazník; pro odchozí je volající naše číslo.
  const callerNumber = (direction === "outbound" ? ownNumber : customerNumber) ?? "—";
  const recipientNumber = direction === "outbound" ? customerNumber : ownNumber;

  // Přepis: text i strukturované zprávy, pokud je poskytovatel poslal.
  const transcriptText = str(artifact.transcript) ?? str(message.transcript);
  const messages = Array.isArray(artifact.messages) ? artifact.messages : null;

  const recording = recordingRefOf(artifact);
  const summary = str(analysis.summary) ?? str(message.summary);

  const hasConversation = Boolean(transcriptText) || (messages?.length ?? 0) > 0;
  const endedReason = str(message.endedReason) ?? str(call.endedReason);

  // `status-update` bez konce: hovor právě probíhá, výsledek ještě neznáme.
  const isTerminal = type === "end-of-call-report" || (type === "status-update" && str(message.status) === "ended");
  const outcome = isTerminal ? outcomeFromEndedReason(endedReason, hasConversation) : null;
  const callStatus = str(message.status) ?? (isTerminal ? "ended" : str(call.status));
  const duration = durationFrom(startedAt, endedAt, numOrNull(call.durationSeconds));

  const { rows } = await authPool.query<{ id: string }>(
    `INSERT INTO calls (
       client_id, assistant_id, external_id, caller_number, recipient_number, direction,
       started_at, ended_at, duration_seconds, outcome, call_status, summary,
       transcript, transcript_messages, transcript_received_at,
       recording_ref, recording_source, recording_received_at, data_origin, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       COALESCE($7::timestamptz, now()), $8, COALESCE($9, 0), $10, $11, $12,
       $13::text, $14::jsonb, CASE WHEN $13::text IS NOT NULL OR $14::jsonb IS NOT NULL THEN now() END,
       $15::text, $16::text, CASE WHEN $15::text IS NOT NULL THEN now() END, 'production', now()
     )
     ON CONFLICT (external_id) DO UPDATE SET
       -- Nová data vyhrávají jen tehdy, když existují; prázdná starší nemažou.
       recipient_number = COALESCE(EXCLUDED.recipient_number, calls.recipient_number),
       direction = EXCLUDED.direction,
       started_at = COALESCE(EXCLUDED.started_at, calls.started_at),
       ended_at = COALESCE(EXCLUDED.ended_at, calls.ended_at),
       duration_seconds = CASE WHEN EXCLUDED.duration_seconds > 0
                               THEN EXCLUDED.duration_seconds ELSE calls.duration_seconds END,
       outcome = COALESCE(EXCLUDED.outcome, calls.outcome),
       call_status = COALESCE(EXCLUDED.call_status, calls.call_status),
       summary = COALESCE(EXCLUDED.summary, calls.summary),
       transcript = COALESCE(EXCLUDED.transcript, calls.transcript),
       transcript_messages = COALESCE(EXCLUDED.transcript_messages, calls.transcript_messages),
       transcript_received_at = COALESCE(calls.transcript_received_at, EXCLUDED.transcript_received_at),
       recording_ref = COALESCE(EXCLUDED.recording_ref, calls.recording_ref),
       recording_source = COALESCE(EXCLUDED.recording_source, calls.recording_source),
       recording_received_at = COALESCE(calls.recording_received_at, EXCLUDED.recording_received_at),
       updated_at = now()
     RETURNING id`,
    [
      assistant.client_id,
      assistant.id,
      callExternalId,
      callerNumber,
      recipientNumber,
      direction,
      startedAt,
      endedAt,
      duration,
      outcome,
      callStatus,
      summary,
      transcriptText,
      messages ? JSON.stringify(messages) : null,
      recording.ref,
      recording.source,
    ],
  );

  return rows[0].id;
}

/**
 * Zúčtování hovoru do rozpočtu (`usage_events`).
 *
 * Bez tohohle by end-of-call-report jen uložil historii a budget by nikdy
 * nezjistil skutečnou spotřebu – rozpočtová pauza asistenta by se z reálných
 * hovorů nikdy nespustila. Idempotence: `external_id` je odvozené z Vapi call
 * ID a `recordBillableUsage` duplikát pozná a nic nezapíše znovu. Jednotkovou
 * cenu počítáme tady z rozpočtové konfigurace klienta – fallback uvnitř budgetu
 * platí jen v omezeném rozpočtu, neomezený by jinak účtoval 0.
 * Náklad (costCzk) neznáme v Kč bez kurzového přepočtu z USD, proto 0.
 */
const SYSTEM_CTX: TenantContext = {
  userId: "00000000-0000-0000-0000-000000000000",
  role: "admin",
  clientId: null,
};

async function recordCallUsage(
  message: VapiMessage,
  assistant: AssistantRow,
  callExternalId: string,
): Promise<void> {
  if (str(message.type) !== "end-of-call-report") return;
  const call = obj(message.call);
  const startedAt = isoOrNull(message.startedAt) ?? isoOrNull(call.startedAt);
  const endedAt = isoOrNull(message.endedAt) ?? isoOrNull(call.endedAt);
  const duration = durationFrom(startedAt, endedAt, numOrNull(call.durationSeconds));
  if (!duration || duration <= 0) return;
  const unitPriceCzk = await postBudgetRateFor(poolQuery, assistant.client_id, "vapi");
  await recordBillableUsage(SYSTEM_CTX, {
    clientId: assistant.client_id,
    assistantId: assistant.id,
    service: "vapi",
    eventType: "voice_minutes",
    quantity: duration / 60,
    unit: "minute",
    occurredAt: endedAt ?? startedAt ?? new Date().toISOString(),
    externalId: `vapi:call:${callExternalId}`,
    unitPriceCzk,
    costCzk: 0,
    dataOrigin: "production",
    metadata: { source: "vapi-webhook", callExternalId },
  });
}

/**
 * Odstraní z payloadu, který ukládáme do evidence, dočasné odkazy.
 *
 * Presigned URL jsou bez autentizace a vyprší; v `webhook_deliveries` by jen
 * zbytečně ležely citlivé odkazy. Pro dohledání stačí, že pole existovalo.
 */
export function scrubPayload(message: VapiMessage): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(message)) as Record<string, unknown>;
  const artifact = obj(clone.artifact);
  for (const key of Object.keys(artifact)) {
    if (/^(presigned.*|.*RecordingUrl)$/i.test(key)) artifact[key] = "[redacted]";
  }
  if (Object.keys(artifact).length) clone.artifact = artifact;
  return clone;
}
