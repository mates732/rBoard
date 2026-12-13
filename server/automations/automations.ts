/**
 * Konfigurace workflow a čtení historie pro administraci.
 *
 * Zápis konfigurace je jen administrátorský (RLS to vynutí taky) a validuje
 * klíč proti registru. Neznámý workflow neskončí tichým zápisem do databáze.
 * Historie se nikdy nemaže – vypnutí workflow jen zastaví další spouštění.
 */
import { one, type QueryFn } from "../db";
import type { FeatureKey } from "../features";
import { WORKFLOWS, workflowFor, type ActionKind, type TriggerType } from "./registry";

export type WorkflowConfigDto = {
  key: string;
  label: string;
  description: string;
  ready: boolean;
  action: ActionKind;
  trigger_types: TriggerType[];
  requires_template: boolean;
  enabled: boolean;
  configured: boolean;
  delay_seconds: number;
  template: string | null;
  assistant_id: string | null;
  max_attempts: number;
  updated_at: string | null;
  updated_by_name: string | null;
};

type ConfigRow = {
  workflow_key: string;
  enabled: boolean;
  delay_seconds: number;
  template: string | null;
  assistant_id: string | null;
  max_attempts: number;
  updated_at: Date;
  updated_by_name: string | null;
};

/** Všech pět workflowů s tím, co je u klienta opravdu nastavené. */
export async function workflowConfigs(q: QueryFn, clientId: string): Promise<WorkflowConfigDto[]> {
  const rows = await q<ConfigRow>(
    `SELECT ca.workflow_key, ca.enabled, ca.delay_seconds, ca.template, ca.assistant_id,
            ca.max_attempts, ca.updated_at,
            coalesce(u.name, u.email) AS updated_by_name
       FROM client_automations ca
       LEFT JOIN users u ON u.id = ca.updated_by
      WHERE ca.client_id = $1`,
    [clientId],
  );
  const byKey = new Map(rows.map((row) => [row.workflow_key, row]));

  return WORKFLOWS.map((workflow) => {
    const row = byKey.get(workflow.key);
    return {
      key: workflow.key,
      label: workflow.label,
      description: workflow.description,
      ready: workflow.ready,
      action: workflow.action,
      trigger_types: workflow.triggerTypes,
      requires_template: workflow.requiresTemplate,
      enabled: row?.enabled ?? false,
      configured: Boolean(row?.enabled),
      delay_seconds: row?.delay_seconds ?? workflow.defaultDelaySeconds,
      template: row?.template ?? workflow.defaultTemplate,
      assistant_id: row?.assistant_id ?? null,
      max_attempts: row?.max_attempts ?? workflow.defaultMaxAttempts,
      updated_at: row ? row.updated_at.toISOString() : null,
      updated_by_name: row?.updated_by_name ?? null,
    };
  });
}

export type ConfigureWorkflowInput = {
  clientId: string;
  key: string;
  enabled: boolean;
  delaySeconds: number;
  template: string | null;
  assistantId: string | null;
  maxAttempts: number;
  actorId: string;
};

export async function configureWorkflow(
  q: QueryFn,
  input: ConfigureWorkflowInput,
): Promise<WorkflowConfigDto | null> {
  const workflow = workflowFor(input.key);
  if (!workflow) return null;

  if (input.assistantId) {
    const assistant = await one(q, `SELECT 1 FROM assistants WHERE id = $1 AND client_id = $2`, [
      input.assistantId,
      input.clientId,
    ]);
    if (!assistant) return null;
  }

  await q(
    `INSERT INTO client_automations
       (client_id, workflow_key, enabled, delay_seconds, template, assistant_id, max_attempts,
        updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
     ON CONFLICT (client_id, workflow_key) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       delay_seconds = EXCLUDED.delay_seconds,
       template = EXCLUDED.template,
       assistant_id = EXCLUDED.assistant_id,
       max_attempts = EXCLUDED.max_attempts,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [
      input.clientId,
      input.key,
      input.enabled,
      input.delaySeconds,
      input.template,
      input.assistantId,
      input.maxAttempts,
      input.actorId,
    ],
  );

  const configs = await workflowConfigs(q, input.clientId);
  return configs.find((config) => config.key === input.key) ?? null;
}

export type RunListItem = {
  id: string;
  workflow_key: string;
  workflow_label: string;
  status: string;
  trigger_type: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  created_at: string;
  finished_at: string | null;
  subject_phone: string | null;
  contact_name: string | null;
  reason: string | null;
  last_error: string | null;
  output_kind: string | null;
  output_id: string | null;
};

type RunRow = Omit<RunListItem, "workflow_label" | "run_at" | "created_at" | "finished_at"> & {
  run_at: Date;
  created_at: Date;
  finished_at: Date | null;
};

const RUN_COLUMNS = `r.id, r.workflow_key, r.status, r.trigger_type, r.attempts, r.max_attempts,
  r.run_at, r.created_at, r.finished_at, r.subject_phone, r.contact_name, r.reason,
  r.last_error, o.output_kind, o.output_id`;

const OUTPUT_JOIN = `LEFT JOIN LATERAL (
  SELECT s.output_kind, s.output_id
    FROM automation_run_steps s
   WHERE s.run_id = r.id AND s.output_id IS NOT NULL
   ORDER BY s.seq
   LIMIT 1
) o ON true`;

export async function listRuns(
  q: QueryFn,
  input: {
    clientId: string;
    limit?: number;
    workflowKey?: string | null;
    status?: string | null;
  },
): Promise<RunListItem[]> {
  const params: unknown[] = [input.clientId];
  const where = ["r.client_id = $1"];
  if (input.workflowKey) {
    params.push(input.workflowKey);
    where.push(`r.workflow_key = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    where.push(`r.status = $${params.length}`);
  }
  params.push(Math.min(input.limit ?? 50, 100));

  const rows = await q<RunRow>(
    `SELECT ${RUN_COLUMNS}
       FROM automation_runs r
       ${OUTPUT_JOIN}
      WHERE ${where.join(" AND ")}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows.map(toRunDto);
}

export async function getRun(
  q: QueryFn,
  clientId: string,
  runId: string,
): Promise<{ run: RunListItem; steps: RunStepDto[] } | null> {
  const row = await one<RunRow>(
    q,
    `SELECT ${RUN_COLUMNS}
       FROM automation_runs r
       ${OUTPUT_JOIN}
      WHERE r.client_id = $1 AND r.id = $2`,
    [clientId, runId],
  );
  if (!row) return null;

  const steps = await q<{
    seq: number;
    kind: string;
    status: string;
    detail: string | null;
    output_kind: string | null;
    output_id: string | null;
    created_at: Date;
  }>(
    `SELECT seq, kind, status, detail, output_kind, output_id, created_at
       FROM automation_run_steps
      WHERE client_id = $1 AND run_id = $2
      ORDER BY seq`,
    [clientId, runId],
  );

  return {
    run: toRunDto(row),
    steps: steps.map((step) => ({
      seq: step.seq,
      kind: step.kind,
      status: step.status,
      // Administrace vidí naši větu, nikdy surovou odpověď poskytovatele.
      detail: step.detail,
      output_kind: step.output_kind,
      output_id: step.output_id,
      created_at: step.created_at.toISOString(),
    })),
  };
}

export type RunStepDto = {
  seq: number;
  kind: string;
  status: string;
  detail: string | null;
  output_kind: string | null;
  output_id: string | null;
  created_at: string;
};

function toRunDto(row: RunRow): RunListItem {
  return {
    ...row,
    workflow_label: workflowFor(row.workflow_key)?.label ?? row.workflow_key,
    run_at: row.run_at.toISOString(),
    created_at: row.created_at.toISOString(),
    finished_at: row.finished_at ? row.finished_at.toISOString() : null,
  };
}

export type RunStats = {
  scheduled: number;
  running: number;
  succeeded: number;
  failed: number;
  skipped: number;
  cancelled: number;
};

export async function runStats(q: QueryFn, clientId: string): Promise<RunStats> {
  const rows = await q<{ status: string; count: number }>(
    `SELECT status, count(*)::int AS count
       FROM automation_runs
      WHERE client_id = $1
      GROUP BY status`,
    [clientId],
  );
  const stats: RunStats = { scheduled: 0, running: 0, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const row of rows) {
    if (row.status in stats) stats[row.status as keyof RunStats] = row.count;
  }
  return stats;
}

/** Poslední nedovolané hovory – jen pro ruční podnět v administraci. */
export async function recentMissedCalls(
  q: QueryFn,
  clientId: string,
): Promise<{ id: string; caller_number: string; started_at: string; already_triggered: boolean }[]> {
  const rows = await q<{ id: string; caller_number: string; started_at: Date; triggered: boolean }>(
    `SELECT c.id, c.caller_number, c.started_at,
            EXISTS (
              SELECT 1 FROM automation_runs r
               WHERE r.client_id = c.client_id AND r.source_id = c.id
                 AND r.source_channel = 'call'
            ) AS triggered
       FROM calls c
      WHERE c.client_id = $1 AND c.data_origin = 'mock'
        AND c.direction = 'inbound' AND c.outcome = 'missed'
      ORDER BY c.started_at DESC, c.id DESC
      LIMIT 8`,
    [clientId],
  );
  return rows.map((row) => ({
    id: row.id,
    caller_number: row.caller_number,
    started_at: row.started_at.toISOString(),
    already_triggered: row.triggered,
  }));
}

export type ManualTriggerInput = {
  clientId: string;
  key: FeatureKey;
  phone: string;
  contactName: string | null;
  sourceCallId: string | null;
};

/** Ověří, že klíč je automation workflow; jinak `null`. */
export function automationWorkflow(key: string) {
  return workflowFor(key);
}
