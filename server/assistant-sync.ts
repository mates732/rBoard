/**
 * Doručení rozpočtového pozastavení do Vapi.
 *
 * Pravidla:
 *  - Rozpočtová transakce jen zapíše, co se má stát (`desired_status`) a
 *    naplánuje úlohu. Nikdy nevolá síť pod zámkem klienta.
 *  - Doručení je idempotentní: `desired_status = applied_status` → hotovo.
 *  - Neúspěch se zapíše (`last_error`, `attempts`) a zkusí se znovu
 *    s exponenciálním odkladem. Interní `status = 'paused'` NENÍ důkaz, že je
 *    asistent pozastavený u Vapi – to říká jen `applied_status`.
 */
import { authPool, one, type QueryFn } from "./db";
import { pauseAssistantRemote, resumeAssistantRemote, vapiConfigured } from "./vapi";

const BACKOFF_SECONDS = [30, 120, 480, 1920, 7200] as const;
/** Kolik pokusů u trvalé chyby, než se to vzdá (stav zůstane nepotvrzený). */
const PERMANENT_ATTEMPTS = 3;

/**
 * Rozlišení trvalé a dočasné chyby:
 *  - `invalid` / `not_found` = špatné ID nebo číslo → opakování nepomůže,
 *  - `http` 4xx (kromě 429) = požadavek je špatně → nepomůže,
 *  - `network`, `timeout`, `http` 5xx, 429 = dočasné → opakovat.
 */
function isPermanent(kind: string, status?: number): boolean {
  if (kind === "invalid" || kind === "not_found") return true;
  if (kind === "http" && typeof status === "number") {
    return status >= 400 && status < 500 && status !== 429;
  }
  return false;
}

/**
 * Založí výchozí vzdálený stav pro nového asistenta.
 *
 * Důležité: nic se tím netvrdí o Vapi. `applied_status` je jen odhad stavu,
 * který jsme právě uložili, a `verified_at` zůstává NULL, takže pohled
 * `assistant_remote_status` vrátí `unknown` (ne „confirmed“). Teprve skutečné
 * ověření přes API (`syncAssistant` s klíčem) nastaví `verified_at`.
 *
 * Musí se volat uvnitř transakce, která zakládá asistenta.
 */
export async function initializeRemoteState(
  q: QueryFn,
  input: { assistantId: string; status: string; phoneNumberId?: string | null },
): Promise<void> {
  const desired = input.status === "active" ? "active" : "paused";
  await q(
    `INSERT INTO assistant_remote_state
       (assistant_id, desired_status, applied_status, phone_number_id)
     VALUES ($1, $2, $2, $3)
     ON CONFLICT (assistant_id) DO NOTHING`,
    [input.assistantId, desired, input.phoneNumberId || null],
  );
}

/** `one` nad sdíleným auth poolem (mimo transakci s RLS kontextem). */
async function oneRaw<R extends import("pg").QueryResultRow>(sql: string, params: unknown[] = []): Promise<R | null> {
  const { rows } = await authPool.query<R>(sql, params);
  return rows[0] ?? null;
}

/**
 * Naplánuje úlohu, která doručení skutečně provede.
 *
 * Tohle bylo dřív jen při vzniku požadavku: když doručení selhalo, zapsal se
 * `next_attempt_at`, ale žádná úloha už neexistovala a worker se k záznamu
 * nikdy nevrátil. Retry tak existoval jen na papíře.
 */
async function enqueueSync(assistantIds: string[], reason: string, runAt?: Date) {
  if (!assistantIds.length) return;
  await authPool.query(
    `INSERT INTO jobs (kind, payload, run_at, max_attempts)
     VALUES ('vapi.sync_assistant', $1, $2, 12)`,
    [JSON.stringify({ assistantIds, reason }), runAt ?? new Date()],
  );
}

async function audit(
  input: { action: string; assistantId: string; clientId: string | null; detail: unknown },
) {
  await authPool.query(
    `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
     VALUES (NULL, 'system:vapi', $1, 'assistant', $2, $3, $4)`,
    [input.action, input.assistantId, input.clientId, JSON.stringify(input.detail)],
  );
}

/**
 * Zapíše požadavek na vzdálené pozastavení pro všechny asistenty klienta,
 * které rozpočet právě pozastavil. Volá se uvnitř rozpočtové transakce.
 * Vrací ID asistentů, u kterých je potřeba doručit změnu.
 */
export async function requestRemotePause(q: QueryFn, clientId: string): Promise<string[]> {
  const assistants = await q<{ id: string; external_id: string; phone_number_id: string | null }>(
    `SELECT a.id, a.external_id, a.phone_number_id
       FROM assistants a
      WHERE a.client_id = $1 AND a.budget_paused = true`,
    [clientId],
  );

  const pending: string[] = [];
  for (const assistant of assistants) {
    const existing = await one<{ desired_status: string; applied_status: string; phone_number_id: string | null }>(
      q,
      `SELECT desired_status, applied_status, phone_number_id FROM assistant_remote_state WHERE assistant_id = $1 FOR UPDATE`,
      [assistant.id],
    );

    if (!existing) {
      await q(
        `INSERT INTO assistant_remote_state
           (assistant_id, desired_status, applied_status, phone_number_id, detached_assistant_id, next_attempt_at)
         VALUES ($1, 'paused', 'active', $2, $3, now())`,
        [assistant.id, assistant.phone_number_id, assistant.external_id],
      );
      pending.push(assistant.id);
      continue;
    }

    if (existing.desired_status === "paused") continue; // už požadováno
    await q(
      `UPDATE assistant_remote_state
          SET desired_status = 'paused', detached_assistant_id = coalesce(detached_assistant_id, $2),
              attempts = 0, next_attempt_at = now(), updated_at = now()
        WHERE assistant_id = $1`,
      [assistant.id, assistant.external_id],
    );
    pending.push(assistant.id);
  }

  if (pending.length) {
    await q(
      `INSERT INTO jobs (kind, payload, max_attempts)
       VALUES ('vapi.sync_assistant', $1, 6)`,
      [JSON.stringify({ assistantIds: pending, reason: "budget_paused" })],
    );
  }
  return pending;
}

/** Požadavek na obnovení asistenta (nové období / zapnutí post-budgetu). */
export async function requestRemoteResume(q: QueryFn, clientId: string): Promise<string[]> {
  const rows = await q<{ id: string }>(
    `UPDATE assistant_remote_state r
        SET desired_status = 'active', attempts = 0, next_attempt_at = now(), updated_at = now()
       FROM assistants a
      WHERE a.id = r.assistant_id
        AND a.client_id = $1
        AND a.budget_paused = false
        AND r.desired_status = 'paused'
      RETURNING a.id`,
    [clientId],
  );
  const ids = rows.map((row) => String(row.id));
  if (ids.length) {
    await q(
      `INSERT INTO jobs (kind, payload, max_attempts) VALUES ('vapi.sync_assistant', $1, 6)`,
      [JSON.stringify({ assistantIds: ids, reason: "budget_resumed" })],
    );
  }
  return ids;
}

export type SyncResult = {
  assistantId: string;
  status: "confirmed" | "skipped" | "failed" | "not_configured";
  detail: string;
};

/**
 * Doručí a ověří stav jednoho asistenta u Vapi.
 * Nikdy nehlásí „confirmed“, pokud API nepotvrdilo opačný stav.
 */
export async function syncAssistant(assistantId: string): Promise<SyncResult> {
  const row = await oneRaw<{
    assistant_id: string;
    client_id: string;
    external_id: string;
    status: string;
    desired_status: "paused" | "active";
    applied_status: "paused" | "active";
    phone_number_id: string | null;
    detached_assistant_id: string | null;
    attempts: number;
  }>(
    `SELECT r.assistant_id, a.client_id, a.external_id, a.status, r.desired_status, r.applied_status,
            r.phone_number_id, r.detached_assistant_id, r.attempts
       FROM assistant_remote_state r
       JOIN assistants a ON a.id = r.assistant_id
      WHERE r.assistant_id = $1`,
    [assistantId],
  );
  if (!row) return { assistantId, status: "skipped", detail: "Asistent nemá stav vzdálené synchronizace." };
  if (row.desired_status === row.applied_status) {
    return { assistantId, status: "confirmed", detail: "Stav už je potvrzený." };
  }

  if (!vapiConfigured()) {
    await authPool.query(
      `UPDATE assistant_remote_state
          SET last_error = $2, last_attempt_at = now(), updated_at = now()
        WHERE assistant_id = $1`,
      [assistantId, "VAPI_API_KEY není nastaven – vzdálené pozastavení se neprovedlo."],
    );
    await audit({
      action: "assistant.remote_not_configured",
      assistantId,
      clientId: row.client_id,
      detail: { desired: row.desired_status, reason: "missing VAPI_API_KEY" },
    });
    return { assistantId, status: "not_configured", detail: "VAPI_API_KEY není nastaven." };
  }

  const outcome =
    row.desired_status === "paused"
      ? await pauseAssistantRemote({
          vapiAssistantId: row.detached_assistant_id ?? row.external_id,
          phoneNumberId: row.phone_number_id,
        })
      : row.phone_number_id
        ? await resumeAssistantRemote({ vapiAssistantId: row.external_id, phoneNumberId: row.phone_number_id })
        : {
            ok: false as const,
            kind: "invalid" as const,
            message: "Není známé telefonní číslo pro obnovení asistenta.",
          };

  if (outcome.ok) {
    await authPool.query(
      `UPDATE assistant_remote_state
          SET applied_status = $2, phone_number_id = $3, attempts = 0, last_error = NULL,
              verified_at = now(), last_attempt_at = now(), updated_at = now()
        WHERE assistant_id = $1`,
      [assistantId, row.desired_status, outcome.phoneNumberId],
    );
    await audit({
      action: row.desired_status === "paused" ? "assistant.remote_paused" : "assistant.remote_resumed",
      assistantId,
      clientId: row.client_id,
      detail: { phoneNumberId: outcome.phoneNumberId, detail: outcome.detail },
    });
    return { assistantId, status: "confirmed", detail: outcome.detail };
  }

  const attempts = row.attempts + 1;
  // `uncertain` = požadavek mohl dorazit, ale odpověď nedorazila. Chová se jako
  // běžné selhání (stav se nepotvrdí), jen se to zapíše do auditu, aby se
  // nepletlo „Vapi to odmítlo“ s „nevíme, co se stalo“.
  const uncertain = "uncertain" in outcome ? Boolean(outcome.uncertain) : false;
  const delay = BACKOFF_SECONDS[Math.min(attempts - 1, BACKOFF_SECONDS.length - 1)];
  await authPool.query(
    `UPDATE assistant_remote_state
        SET attempts = $2, last_error = $3, last_attempt_at = now(),
            next_attempt_at = now() + ($4 || ' seconds')::interval, updated_at = now()
      WHERE assistant_id = $1`,
    [assistantId, attempts, outcome.message.slice(0, 500), String(delay)],
  );
  await audit({
    action: "assistant.remote_sync_failed",
    assistantId,
    clientId: row.client_id,
    detail: {
      desired: row.desired_status,
      kind: outcome.kind,
      error: outcome.message,
      attempts,
      retryInSeconds: delay,
      uncertain,
    },
  });

  // Trvalé chyby (asistent bez čísla, cizí číslo) nemá smysl opakovat do
  // nekonečna – zůstává viditelný nepotvrzený stav a zkouší se jen omezeně.
  if (isPermanent(outcome.kind, outcome.status) && attempts >= PERMANENT_ATTEMPTS) {
    await audit({
      action: "assistant.remote_sync_gave_up",
      assistantId,
      clientId: row.client_id,
      detail: { kind: outcome.kind, attempts, error: outcome.message },
    });
    return { assistantId, status: "failed", detail: outcome.message };
  }

  // Naplánovat skutečné opakování, jinak by se retry nikdy nespustil.
  await enqueueSync([assistantId], `retry:${outcome.kind}`, new Date(Date.now() + delay * 1000));
  return { assistantId, status: "failed", detail: outcome.message };
}

/**
 * Doručí všechny požadavky, jejichž čas nastal (volá worker).
 *
 * Výběr je atomický přes `FOR UPDATE SKIP LOCKED`: dva workery nemohou vzít
 * stejný záznam a poslat dvě protichůdné PATCH volání současně. Záznam se
 * posouvá o `next_attempt_at` dopředu, takže se v krátkém okně nezopakuje.
 */
export async function syncDueRemote(limit = 10): Promise<SyncResult[]> {
  const due = await authPool.query<{ assistant_id: string }>(
    `WITH picked AS (
       SELECT r.assistant_id
         FROM assistant_remote_state r
        WHERE r.desired_status <> r.applied_status AND r.next_attempt_at <= now()
        ORDER BY r.next_attempt_at
        FOR UPDATE SKIP LOCKED
        LIMIT $1
     )
     UPDATE assistant_remote_state s
        SET next_attempt_at = now() + interval '60 seconds', updated_at = now()
       FROM picked
      WHERE s.assistant_id = picked.assistant_id
      RETURNING s.assistant_id`,
    [limit],
  );
  const results: SyncResult[] = [];
  for (const row of due.rows) {
    results.push(await syncAssistant(row.assistant_id));
  }
  return results;
}
