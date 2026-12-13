/**
 * Append-only kroky spuštění.
 *
 * `seq` se počítá v SQL, aby na něm nezáviselo pořadí volání z JavaScriptu.
 * Jeden běžící krok má vždy právě jeden worker (claim), takže max+1 je bez
 * závodu. `ON CONFLICT DO NOTHING` je pojistka: když se stejný výstup zapisuje
 * dvakrát, druhý krok nevznikne a nespadne to na unikátním indexu.
 */
import type { QueryFn } from "../db";

export type StepKind =
  | "trigger"
  | "condition"
  | "schedule"
  | "action"
  | "result"
  | "retry"
  | "cancel"
  | "skip"
  | "error";

export type StepStatus = "ok" | "skipped" | "failed";

export type OutputKind = "sms" | "whatsapp" | "outbound_call" | "appointment" | "crm_handoff";

export async function addStep(
  q: QueryFn,
  input: {
    runId: string;
    clientId: string;
    kind: StepKind;
    status?: StepStatus;
    detail: string;
    outputKind?: OutputKind | null;
    outputId?: string | null;
  },
): Promise<void> {
  const outputKind = input.outputKind ?? null;
  const outputId = input.outputId ?? null;
  // Dvojice musí být vyplněná celá, nebo vůbec – hlídá i CHECK v databázi.
  if ((outputKind === null) !== (outputId === null)) {
    throw new Error("Výstup kroku musí mít druh i ID.");
  }
  await q(
    `INSERT INTO automation_run_steps (run_id, client_id, seq, kind, status, detail, output_kind, output_id)
     SELECT $1, $2, coalesce(max(seq), 0) + 1, $3, $4, $5, $6, $7
       FROM automation_run_steps WHERE run_id = $1
     ON CONFLICT DO NOTHING`,
    [input.runId, input.clientId, input.kind, input.status ?? "ok", input.detail.slice(0, 1000), outputKind, outputId],
  );
}
