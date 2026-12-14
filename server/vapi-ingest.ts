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
import { pauseAssistantsForLimit, recordBillableUsage, type BudgetOutcome } from "./budget";
import { postBudgetRateFor } from "./budget-config";
import { log } from "./logger";
import { fromCents, toCents } from "./money";
import { convertAmountToCzkCents, estimateAssistantVariableCost } from "./pricing/service";
import {
  CUSTOMER_SCOPE_ASSISTANT,
  addClientCredit,
  assessCommercial,
  deductClientCredit,
  evaluateCommercialState,
  notifyThresholdCrossings,
  upsertLimitState,
  withCommercialLock,
  writeLedger,
  type CommercialAssessment,
} from "./pricing/commercial";
import { extractActualCost } from "./pricing/provider-cost";
import { decToString, fromCents as decFromCents } from "./pricing/decimal";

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
  const occurredAt = endedAt ?? startedAt ?? new Date().toISOString();

  await withCommercialLock(assistant.client_id, async () => {
    let unitPriceCzk = await postBudgetRateFor(poolQuery, assistant.client_id, "vapi");
    let pricing: CallPricing | null = null;
    try {
      pricing = await resolveCallPricing(assistant, duration, occurredAt);
      if (pricing.unitPriceCzk !== null) unitPriceCzk = pricing.unitPriceCzk;
    } catch (error) {
      log.warn("[vapi] cenový engine nedostupný, účtuje se legacy sazba", {
        callId: callExternalId,
        error: error instanceof Error ? error.message.slice(0, 200) : "neznámá chyba",
      });
      pricing = null;
    }

    const outcome = await recordBillableUsage(SYSTEM_CTX, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      service: "vapi",
      eventType: "voice_minutes",
      quantity: duration / 60,
      unit: "minute",
      occurredAt,
      externalId: `vapi:call:${callExternalId}`,
      unitPriceCzk,
      costCzk: 0,
      dataOrigin: "production",
      metadata: { source: "vapi-webhook", callExternalId },
      tariffId: pricing?.tariffId ?? null,
      agreementId: pricing?.agreementId ?? null,
      // Aktivní dohoda → komerční rozhodnutí je autoritativní cena (i když je 0
      // za included minuty); rozpočtový engine ji nesmí přebít legacy sazbou.
      commercialPriced: pricing?.agreementId != null,
      providerCostCzk: pricing?.providerCostCzk ?? null,
      pricingSnapshot: pricing?.snapshot ?? null,
    });

    if (!outcome.eventId) return;
    if (pricing) {
      try {
        await recordProviderCost(outcome.eventId, callExternalId, pricing, message, occurredAt, assistant);
      } catch (error) {
        log.warn("[vapi] záznam skutečných nákladů poskytovatele se nezapsal", {
          callId: callExternalId,
          error: error instanceof Error ? error.message.slice(0, 200) : "neznámá chyba",
        });
      }
      try {
        await applyCommercialOutcome(outcome, pricing, assistant, callExternalId, duration / 60, occurredAt);
      } catch (error) {
        log.warn("[vapi] komerční uplatnění (ledger/limity) se nezapsalo", {
          callId: callExternalId,
          error: error instanceof Error ? error.message.slice(0, 200) : "neznámá chyba",
        });
      }
    }
  });
}

type CallPricingDecision = {
  chargeCzkCents: number;
  billableQuantity: number;
  missingPrice: boolean;
  prepaid: boolean;
  cappedByBalance: boolean;
  cappedBySpending: boolean;
};

type CallPricing = {
  unitPriceCzk: number | null;
  tariffId: string | null;
  agreementId: string | null;
  providerCostCzk: number | null;
  estimateCzkCents: number | null;
  snapshot: Record<string, unknown>;
  assessment: CommercialAssessment | null;
  decision: CallPricingDecision | null;
};

function pragueDateAndPeriod(occurredAt: string): { date: string; period: string } {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Prague",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(occurredAt));
  return { date, period: date.slice(0, 7) };
}

async function resolveCallPricing(
  assistant: AssistantRow,
  durationSeconds: number,
  occurredAt: string,
): Promise<CallPricing> {
  const { date, period } = pragueDateAndPeriod(occurredAt);
  const quantityMinutes = durationSeconds / 60;
  const estimate = await estimateAssistantVariableCost(
    poolQuery,
    assistant.id,
    { minute: String(quantityMinutes), second: String(durationSeconds), call: "1" },
    date,
  );
  const snapshot: Record<string, unknown> = {
    source: "vapi-webhook",
    eventType: "voice_minutes",
    unit: "minute",
    quantityMinutes,
    durationSeconds,
    onDate: date,
    estimate: {
      profileId: estimate.profileId,
      profileVersion: estimate.profileVersion,
      assumption: estimate.assumption,
      totalCzkCents: estimate.totalCzkCents,
      lines: estimate.lines,
      errors: estimate.errors,
    },
  };
  const hasEstimate = estimate.profileId !== null || estimate.assumption !== null;
  const base: CallPricing = {
    unitPriceCzk: null,
    tariffId: null,
    agreementId: null,
    providerCostCzk: hasEstimate ? estimate.totalCzkCents / 100 : null,
    estimateCzkCents: hasEstimate ? estimate.totalCzkCents : null,
    snapshot,
    assessment: null,
    decision: null,
  };

  const assessment = await assessCommercial(poolQuery, {
    clientId: assistant.client_id,
    assistantId: assistant.id,
    dimension: "voice_minutes",
    onDate: date,
  });
  base.assessment = assessment;
  snapshot.commercial = {
    commercialModel: assessment.commercialModel,
    isPrepaid: assessment.isPrepaid,
    allowanceMode: assessment.allowanceMode,
    overageEnabled: assessment.overageEnabled,
    hardLimitQuantity: assessment.hardLimitQuantity,
    hybridAssistantCap: assessment.hybridAssistantCap,
    assistantLimit: assessment.assistantLimit,
    spendingLimitCents: assessment.spendingLimitCents,
    balanceCentsBefore: assessment.balanceCents,
    usedSharedBefore: assessment.usedShared,
    usedAssistantBefore: assessment.usedAssistant,
    includedQuantity: assessment.includedQuantity,
    warningThresholds: assessment.warningThresholds,
  };

  const agreement = assessment.agreement;
  if (!agreement && !assessment.isPrepaid) {
    snapshot.pricingModel = "legacy";
    snapshot.reason = "no_active_agreement";
    return base;
  }

  const line = assessment.line;
  const tariff = assessment.tariff;
  snapshot.pricingModel = line ? "agreement" : agreement ? "agreement_no_voice_line" : "legacy_prepaid";
  if (agreement) {
    snapshot.agreement = {
      id: agreement.id,
      tariffId: agreement.tariff_id,
      tariffVersion: agreement.tariff_version,
      discountPercent: assessment.discountPercent,
      fromTariffSnapshot: assessment.fromTariffSnapshot,
      allowanceMode: assessment.allowanceMode,
    };
    base.tariffId = agreement.tariff_id;
    base.agreementId = agreement.id;
  }
  snapshot.tariff = tariff;
  snapshot.tariffLine = line ?? null;
  snapshot.includedQuantity = assessment.includedQuantity;
  snapshot.hybridAssistantCap = assessment.hybridAssistantCap;

  const perAssistant = assessment.allowanceMode === "per_assistant";
  const scopeUsedBefore = perAssistant ? assessment.usedAssistant : assessment.usedShared;
  const scopeRemaining = Math.max(0, assessment.includedQuantity - scopeUsedBefore);
  let hardRemaining = Number.POSITIVE_INFINITY;
  if (assessment.hardLimitQuantity !== null) {
    const hardUsed = perAssistant ? assessment.usedAssistant : assessment.usedShared;
    hardRemaining = Math.min(hardRemaining, Math.max(0, assessment.hardLimitQuantity - hardUsed));
  }
  if (assessment.assistantLimit !== null) {
    hardRemaining = Math.min(
      hardRemaining,
      Math.max(0, assessment.assistantLimit - assessment.usedAssistant),
    );
  }
  // Hybrid: sdílený pool (výše) + individuální strop tohoto asistenta.
  if (assessment.hybridAssistantCap !== null) {
    hardRemaining = Math.min(
      hardRemaining,
      Math.max(0, assessment.hybridAssistantCap - assessment.usedAssistant),
    );
  }
  const freeRemaining = Math.min(scopeRemaining, hardRemaining);
  const quantityCappedByHardLimit = Math.min(quantityMinutes, hardRemaining);
  const excessBlockedQuantity = quantityMinutes - quantityCappedByHardLimit;
  const billableQuantity = Math.max(0, quantityCappedByHardLimit - scopeRemaining);

  snapshot.usedBeforeInPeriod = assessment.usedShared;
  snapshot.scopeUsedBefore = scopeUsedBefore;
  snapshot.freeRemainingBefore = freeRemaining;
  snapshot.excessBlockedQuantity = excessBlockedQuantity;
  snapshot.billableQuantity = billableQuantity;
  snapshot.period = period;

  let chargeCzkCents = 0;
  let discountedCentsPerUnit: number | null = null;
  let missingPrice = false;
  let cappedByBalance = false;
  let cappedBySpending = false;

  if (billableQuantity > 0) {
    if (!assessment.overageEnabled) {
      snapshot.blockReason = "overage_disabled";
    } else if (!line && agreement) {
      missingPrice = true;
      snapshot.blockReason = "missing_voice_line";
    } else {
      const priceNative = agreement || line ? assessment.overageUnitPriceNative : await postBudgetRateFor(poolQuery, assistant.client_id, "vapi");
      const currency = agreement || line ? assessment.unitCurrency : "CZK";
      if (!agreement && priceNative <= 0) {
        missingPrice = true;
        snapshot.blockReason = "missing_legacy_price";
      } else if (priceNative <= 0) {
        missingPrice = true;
        snapshot.blockReason = "missing_overage_price";
      } else {
        snapshot.overageUnitPriceNative = priceNative;
        snapshot.overageCurrency = currency;
        const converted = await convertAmountToCzkCents(poolQuery, priceNative, currency, date);
        if (!converted) {
          missingPrice = true;
          snapshot.blockReason = "missing_fx";
          snapshot.pricingErrors = [...(estimate.errors ?? []), `missing_fx:${currency}->CZK`];
        } else {
          discountedCentsPerUnit = Math.round((converted.cents * (100 - assessment.discountPercent)) / 100);
          chargeCzkCents = Math.round(billableQuantity * discountedCentsPerUnit);
        }
      }
    }
  }

  if (assessment.spendingLimitCents !== null && chargeCzkCents > 0) {
    const remainingSpend = Math.max(0, assessment.spendingLimitCents - assessment.spentBeforeCents);
    if (chargeCzkCents > remainingSpend) {
      chargeCzkCents = remainingSpend;
      cappedBySpending = true;
    }
  }
  if (assessment.isPrepaid && chargeCzkCents > 0) {
    const reserve = Math.max(assessment.minBalanceCents, assessment.suspensionThresholdCents);
    const spendable = Math.max(0, assessment.balanceCents - reserve);
    if (chargeCzkCents > spendable) {
      chargeCzkCents = spendable;
      cappedByBalance = true;
    }
  }

  snapshot.unitPriceCzkCents = discountedCentsPerUnit;
  snapshot.revenueCzkCents = chargeCzkCents;
  snapshot.missingPrice = missingPrice;
  snapshot.cappedByBalance = cappedByBalance;
  snapshot.cappedBySpending = cappedBySpending;
  snapshot.effectiveUnitPriceCzk = quantityMinutes > 0 ? chargeCzkCents / 100 / quantityMinutes : 0;
  base.unitPriceCzk = snapshot.effectiveUnitPriceCzk as number;
  base.decision = {
    chargeCzkCents,
    billableQuantity,
    missingPrice,
    prepaid: assessment.isPrepaid,
    cappedByBalance,
    cappedBySpending,
  };
  return base;
}

async function applyCommercialOutcome(
  outcome: BudgetOutcome,
  pricing: CallPricing,
  assistant: AssistantRow,
  callExternalId: string,
  quantityMinutes: number,
  occurredAt: string,
): Promise<void> {
  const assessment = pricing.assessment;
  if (!assessment || outcome.action === "duplicate") return;
  const eventId = outcome.eventId!;
  const amountCents = toCents(outcome.budgetAmount) + toCents(outcome.postBudgetAmount);
  const { period } = pragueDateAndPeriod(occurredAt);
  const decision = pricing.decision;
  const agreement = assessment.agreement;

  const ledgerBase = {
    clientId: assistant.client_id,
    assistantId: assistant.id,
    agreementId: agreement?.id ?? null,
    tariffId: agreement?.tariff_id ?? null,
    tariffVersion: agreement?.tariff_version ?? null,
    usageEventId: eventId,
    occurredAt,
    metadata: {
      callExternalId,
      quantityMinutes,
      billableQuantity: decision?.billableQuantity ?? null,
      missingPrice: decision?.missingPrice ?? false,
      unbilledCzkCents: decision ? Math.max(0, decision.chargeCzkCents - amountCents) : 0,
    },
  };
  if (amountCents > 0) {
    await writeLedger(poolQuery, {
      ...ledgerBase,
      type: "overage_charge",
      amountCzk: fromCents(amountCents),
      idempotencyKey: `usage:${eventId}:charge`,
    });
  } else {
    await writeLedger(poolQuery, {
      ...ledgerBase,
      type: "included_usage",
      amountCzk: 0,
      idempotencyKey: `usage:${eventId}:charge`,
    });
  }

  let balanceAfterCents = assessment.balanceCents;
  if (assessment.isPrepaid && amountCents > 0) {
    const deducted = await deductClientCredit(poolQuery, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      agreementId: agreement?.id ?? null,
      tariffId: agreement?.tariff_id ?? null,
      tariffVersion: agreement?.tariff_version ?? null,
      usageEventId: eventId,
      amountCents,
      idempotencyKey: `usage:${eventId}:credit-deduction`,
      metadata: { billedCzkCents: amountCents, callExternalId },
    });
    balanceAfterCents = deducted.balanceAfterCents;
    const rechargeThreshold =
      assessment.autoRechargeThresholdCents ?? assessment.suspensionThresholdCents;
    if (
      assessment.autoRechargeAmountCents !== null &&
      balanceAfterCents <= rechargeThreshold
    ) {
      const recharged = await addClientCredit(poolQuery, {
        clientId: assistant.client_id,
        amountCents: assessment.autoRechargeAmountCents,
        type: "prepaid_recharge_auto",
        idempotencyKey: `usage:${eventId}:auto-recharge`,
        agreementId: agreement?.id ?? null,
        tariffId: agreement?.tariff_id ?? null,
        tariffVersion: agreement?.tariff_version ?? null,
        source: "auto_recharge",
        metadata: { callExternalId, usageEventId: eventId },
      });
      balanceAfterCents = recharged.balanceCents;
    }
  }

  const evaluation = evaluateCommercialState(
    assessment,
    {
      usedShared: assessment.usedShared + quantityMinutes,
      usedAssistant: assessment.usedAssistant + quantityMinutes,
      spentCents: assessment.spentBeforeCents + amountCents,
      balanceCents: balanceAfterCents,
    },
    { missingPrice: decision?.missingPrice ?? false },
  );

  const dimension = "voice_minutes";
  const label = "Hovory";
  const shouldSuspend = evaluation.state === "LIMIT_REACHED";
  let finalState = evaluation.state;
  if (shouldSuspend) {
    await upsertLimitState(poolQuery, {
      clientId: assistant.client_id,
      assistantId: CUSTOMER_SCOPE_ASSISTANT,
      dimension,
      period,
      state: "SUSPENSION_PENDING",
      percent: evaluation.percent,
      reason: evaluation.reasons.join(","),
    });
    const assistantOnly =
      evaluation.reasons.length > 0 &&
      evaluation.reasons.every(
        (r) => r === "assistant_limit_reached" || r === "hybrid_assistant_cap_reached",
      );
    const paused = await pauseAssistantsForLimit(
      poolQuery,
      assistant.client_id,
      assistantOnly ? [assistant.id] : null,
    );
    await poolQuery(
      `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
       VALUES (NULL, 'system:commercial', 'commercial.limit_suspended', 'client', $1, $1, $2)`,
      [
        assistant.client_id,
        JSON.stringify({
          period,
          reasons: evaluation.reasons,
          paused: paused.paused,
          remote_pending: paused.remote,
          callExternalId,
        }),
      ],
    );
    finalState = "SUSPENDED";
  }

  const customerState = await upsertLimitState(poolQuery, {
    clientId: assistant.client_id,
    assistantId: CUSTOMER_SCOPE_ASSISTANT,
    dimension,
    period,
    state: finalState,
    percent: evaluation.percent,
    reason: evaluation.reasons.join(","),
  });
  await notifyThresholdCrossings(poolQuery, {
    clientId: assistant.client_id,
    dimension,
    label,
    percent: evaluation.percent,
    previousThresholdPercent: customerState.previousThresholdPercent,
    thresholds: assessment.warningThresholds,
    notifyCustomer: assessment.notifyCustomer,
  });

  if (
    assessment.assistantLimit !== null ||
    assessment.allowanceMode === "per_assistant" ||
    shouldSuspend
  ) {
    const assistantStateRow = await upsertLimitState(poolQuery, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      dimension,
      period,
      state: finalState,
      percent: evaluation.percent,
      reason: evaluation.reasons.join(","),
    });
    await notifyThresholdCrossings(poolQuery, {
      clientId: assistant.client_id,
      dimension,
      label,
      percent: evaluation.percent,
      previousThresholdPercent: assistantStateRow.previousThresholdPercent,
      thresholds: assessment.warningThresholds,
      notifyCustomer: assessment.notifyCustomer,
    });
  }

  if (
    assessment.isPrepaid &&
    assessment.lowBalanceThresholdCents !== null &&
    balanceAfterCents <= assessment.lowBalanceThresholdCents &&
    assessment.balanceCents > assessment.lowBalanceThresholdCents
  ) {
    const body = `Předplacený zůstatek klesl na ${fromCents(balanceAfterCents)} Kč.`;
    await poolQuery(
      `INSERT INTO notifications (audience, client_id, type, severity, title, body, link)
       VALUES ('admin',$1,'prepaid_low_balance','warning','Nízký předplacený zůstatek',$2,'/admin/cenovy-engine')`,
      [assistant.client_id, body],
    );
    if (assessment.notifyCustomer) {
      await poolQuery(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link)
         VALUES ('client',$1,'prepaid_low_balance','warning','Nízký předplacený zůstatek',$2,'/portal/rozpocet')`,
        [assistant.client_id, body],
      );
    }
  }
}

async function recordProviderCost(
  usageEventId: string,
  callExternalId: string,
  pricing: CallPricing,
  message: VapiMessage,
  occurredAt: string,
  assistant: AssistantRow,
): Promise<void> {
  const { date } = pragueDateAndPeriod(occurredAt);
  const actual = extractActualCost("vapi", message as Record<string, unknown>);
  let actualCzk: string | null = null;
  let fxRate: string | null = null;
  let status = pricing.estimateCzkCents !== null ? "estimated" : "unconverted";
  if (actual) {
    const converted = await convertAmountToCzkCents(poolQuery, actual.amount, actual.currency, date);
    if (converted) {
      actualCzk = decToString(decFromCents(converted.cents));
      fxRate = converted.rate;
      status = "actual";
    }
  }
  const estimatedCzk =
    pricing.estimateCzkCents !== null ? decToString(decFromCents(pricing.estimateCzkCents)) : null;

  const records = await poolQuery(
    `INSERT INTO provider_cost_records
       (usage_event_id, provider, external_ref, estimated_czk, actual_amount, actual_currency,
        actual_czk, fx_rate, fx_base, fx_quote, status, source, snapshot)
     VALUES ($1,'vapi',$2,$3,$4,$5,$6,$7,$8,'CZK',$9,'webhook',$10)
     ON CONFLICT (usage_event_id) DO UPDATE SET
       provider = EXCLUDED.provider,
       estimated_czk = COALESCE(EXCLUDED.estimated_czk, provider_cost_records.estimated_czk),
       actual_amount = COALESCE(EXCLUDED.actual_amount, provider_cost_records.actual_amount),
       actual_currency = COALESCE(EXCLUDED.actual_currency, provider_cost_records.actual_currency),
       actual_czk = COALESCE(EXCLUDED.actual_czk, provider_cost_records.actual_czk),
       fx_rate = COALESCE(EXCLUDED.fx_rate, provider_cost_records.fx_rate),
       status = EXCLUDED.status,
       snapshot = provider_cost_records.snapshot || EXCLUDED.snapshot,
       updated_at = now()`,
    [
      usageEventId,
      callExternalId,
      estimatedCzk,
      actual?.amount ?? null,
      actual?.currency ?? null,
      actualCzk,
      fxRate,
      actual?.currency ?? null,
      status,
      JSON.stringify(pricing.snapshot),
    ],
  );
  void records;

  const assessment = pricing.assessment;
  const ledgerBase = {
    clientId: assistant.client_id,
    assistantId: assistant.id,
    agreementId: assessment?.agreement?.id ?? null,
    tariffId: assessment?.agreement?.tariff_id ?? null,
    tariffVersion: assessment?.agreement?.tariff_version ?? null,
    usageEventId,
    occurredAt,
    source: "ingest",
  };
  if (estimatedCzk !== null) {
    await writeLedger(poolQuery, {
      ...ledgerBase,
      type: "provider_cost_estimated",
      amountCzk: estimatedCzk,
      idempotencyKey: `usage:${usageEventId}:provider-estimated`,
      metadata: { callExternalId },
    }).catch(() => {});
  }
  if (actualCzk !== null) {
    await writeLedger(poolQuery, {
      ...ledgerBase,
      type: "provider_cost_actual",
      amountCzk: actualCzk,
      idempotencyKey: `usage:${usageEventId}:provider-actual`,
      metadata: { callExternalId, actualAmount: actual?.amount ?? null, actualCurrency: actual?.currency ?? null },
    }).catch(() => {});
  }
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
