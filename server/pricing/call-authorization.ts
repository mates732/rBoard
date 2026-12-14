/**
 * Pre-call autorizace hovoru přes Vapi `assistant-request`.
 *
 * Ověřeno v oficiální dokumentaci (docs.vapi.ai/server-url/events):
 *   * Když telefonní číslo nemá pevné assistantId, Vapi pošle na Server
 *     URL zprávu `assistant-request` a čeká odpověď do 7,5 s.
 *   * `{ assistantId }` → hovor pokračuje. `{ error: "..." }` → zpráva
 *     se volajícímu přehraje a hovor končí (endedReason
 *     `assistant-request-returned-error`). Bez odpovědi/Odpověď s chybou
 *     hovor rovněž končí – server je tedy v této cestě fail-closed.
 *   * Zpráva se neopakuje (no retry), takže rozhodnutí musí být rychlé
 *     a bez vedlejších peněžních zápisů – jen čtení + audit rozhodnutí.
 *
 * Aktivace je provozní krok mimo kód: číslo musí používat dynamické
 * přiřazení asistenta (bez pevného assistantId) se Server URL na tomto
 * endpointu. Bez toho Vapi `assistant-request` nikdy nepošle a platí
 * dosavadní post-call vynucení. Odpověď nikdy neprozrazuje finanční
 * stav (zůstatek, limity) – mluvená hláška je generická, důvod je jen
 * v auditu a logu.
 */
import { authPool, one, type QueryFn } from "../db";
import { assessCommercial, evaluateCommercialState } from "./commercial";
import { pragueToday } from "./billing";

const poolQuery: QueryFn = async (sql, params) => {
  const { rows } = await authPool.query(sql, params);
  return rows as never[];
};

const SPOKEN_REJECTION =
  "Omlouváme se, službu nyní nelze poskytnout. Kontaktujte prosím podporu.";

export type CallAuthorizationDecision = {
  authorized: boolean;
  reason: string;
  assistantId?: string;
  clientId?: string;
  callExternalId?: string;
  responseBody: Record<string, unknown>;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function normalizePhone(value: string): string {
  let digits = value.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  return digits;
}

export function samePhone(a: string, b: string): boolean {
  const da = normalizePhone(a);
  const db = normalizePhone(b);
  if (!da || !db) return false;
  if (da === db) return true;
  // Bez mezinárodní předvolby: shoda koncových 9 číslic.
  const suffix = (d: string) => d.slice(-9);
  return da.length >= 9 && db.length >= 9 && suffix(da) === suffix(db);
}

type AssistantRow = {
  id: string;
  client_id: string;
  name: string;
  external_id: string | null;
  phone_number: string | null;
  status: string;
  budget_paused: boolean;
};

async function auditDecision(decision: CallAuthorizationDecision, metadata: Record<string, unknown>) {
  try {
    await authPool.query(
      `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
       VALUES (NULL,'system:call-authorization',$1,'assistant',$2,$3,$4)`,
      [
        decision.authorized ? "commercial.call_authorized" : "commercial.call_rejected",
        decision.assistantId ?? null,
        decision.clientId ?? null,
        JSON.stringify({ reason: decision.reason, callExternalId: decision.callExternalId ?? null, ...metadata }),
      ],
    );
  } catch (error) {
    console.warn("[call-auth] audit se nepovedl:", (error as Error).message);
  }
}

function reject(reason: string, extra: Partial<CallAuthorizationDecision> = {}): CallAuthorizationDecision {
  return { authorized: false, reason, ...extra, responseBody: { error: SPOKEN_REJECTION } };
}

/**
 * Rozhodne o `assistant-request` zprávě. Nikdy nevyhazuje: chyba během
 * posouzení = zamítnutí (fail-closed), protože i neodpovězení hovor
 * u Vapi ukončí – lepší je řízené zamítnutí s auditem.
 */
export async function authorizeAssistantRequest(message: unknown): Promise<CallAuthorizationDecision> {
  const msg = asRecord(message);
  const call = asRecord(msg.call);
  const callExternalId = str(call.id) || undefined;
  const base: Partial<CallAuthorizationDecision> = { callExternalId };

  try {
    const assistantExternalId = str(asRecord(msg.assistant).id) || str(call.assistantId);
    const calledNumber =
      str(asRecord(msg.phoneNumber).number) || str(asRecord(call.phoneNumber).number);

    let assistant: AssistantRow | null = null;
    if (assistantExternalId) {
      assistant = await one<AssistantRow>(
        poolQuery,
        `SELECT id, client_id, name, external_id, phone_number, status, budget_paused
           FROM assistants WHERE external_id = $1`,
        [assistantExternalId],
      );
    }
    if (!assistant && calledNumber) {
      const digits = normalizePhone(calledNumber);
      const locked = digits.length >= 7;
      const rows = locked
        ? await poolQuery(
            `SELECT id, client_id, name, external_id, phone_number, status, budget_paused
               FROM assistants
              WHERE phone_number IS NOT NULL
                AND regexp_replace(phone_number, '[^0-9]', '', 'g') LIKE '%' || right($1, 9)`,
            [digits],
          ) as unknown as AssistantRow[]
        : [];
      const matches = rows.filter((r) => r.phone_number && samePhone(r.phone_number, calledNumber));
      if (matches.length === 1) assistant = matches[0];
      else if (matches.length > 1) {
        const decision = reject("ambiguous_assistant", base);
        await auditDecision(decision, {});
        return decision;
      }
    }
    if (!assistant) {
      const decision = reject("unknown_assistant", base);
      await auditDecision(decision, { assistantExternalId: assistantExternalId || null });
      return decision;
    }
    base.assistantId = assistant.id;
    base.clientId = assistant.client_id;

    if (
      calledNumber &&
      assistant.phone_number &&
      normalizePhone(assistant.phone_number).length >= 7 &&
      !samePhone(assistant.phone_number, calledNumber)
    ) {
      const decision = reject("assistant_mismatch", base);
      await auditDecision(decision, { calledNumber });
      return decision;
    }
    if (!assistant.external_id) {
      const decision = reject("assistant_not_linked", base);
      await auditDecision(decision, {});
      return decision;
    }
    if (assistant.status !== "active" || assistant.budget_paused) {
      const decision = reject("assistant_suspended", base);
      await auditDecision(decision, { status: assistant.status, budgetPaused: assistant.budget_paused });
      return decision;
    }

    const today = pragueToday();
    const assessment = await assessCommercial(poolQuery, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      dimension: "voice_minutes",
      onDate: today,
    });
    if (assessment.agreement && !assessment.line) {
      const decision = reject("missing_voice_line", base);
      await auditDecision(decision, {});
      return decision;
    }
    if (assessment.agreement) {
      const evaluation = evaluateCommercialState(assessment, {
        usedShared: assessment.usedShared,
        usedAssistant: assessment.usedAssistant,
        spentCents: assessment.spentBeforeCents,
        balanceCents: assessment.balanceCents,
      });
      if (evaluation.state === "LIMIT_REACHED") {
        const decision = reject(evaluation.reasons[0] ?? "limit_reached", base);
        await auditDecision(decision, {
          percent: evaluation.percent,
          reasons: evaluation.reasons,
        });
        return decision;
      }
    }

    const decision: CallAuthorizationDecision = {
      authorized: true,
      reason: "authorized",
      ...base,
      responseBody: { assistantId: assistant.external_id },
    };
    await auditDecision(decision, { allowanceMode: assessment.allowanceMode });
    return decision;
  } catch (error) {
    console.error("[call-auth] autorizace selhala, hovor zamítám (fail-closed):", (error as Error).message);
    const decision = reject("authorization_error", base);
    await auditDecision(decision, {});
    return decision;
  }
}
