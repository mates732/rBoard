/**
 * Skenování podnětů a zakládání spuštění.
 *
 * Scan je inkrementální a záměrně nudný: `watching_since` plus `last_scan_at`
 * s minutovým překryvem. Překryv může stejný hovor nabídnout dvakrát; unikátní
 * `(client_id, workflow_key, dedupe_key)` a pravidlo jednoho follow-upu na
 * interakci zajistí, že druhé založení nic neudělá.
 *
 * Napříč klienty se čte jen seznam zapnutých konfigurací (`authPool`). Samotný
 * sken i zápis běží v tenant kontextu, i když by worker mohl RLS obejít.
 */
import { authPool, one, withTenant, type QueryFn } from "../db";
import { addStep } from "./steps";
import {
  FOLLOWUP_WORKFLOW_KEYS,
  formatCzDateTime,
  readyWorkflows,
  type SourceChannel,
  type TriggerType,
  type WorkflowDefinition,
} from "./registry";

export type ScanSummary = {
  clients: number;
  workflows: number;
  created: number;
  duplicates: number;
  errors: number;
};

type ConfigRow = {
  client_id: string;
  workflow_key: string;
  delay_seconds: number;
  max_attempts: number;
  watching_since: Date;
  last_scan_at: Date | null;
};

type TriggerCandidate = {
  sourceId: string;
  dedupeKey: string;
  triggerType: TriggerType;
  sourceChannel: SourceChannel;
  phone: string;
  contactName: string | null;
  context: Record<string, unknown>;
  occurredAt: Date;
  /** Kdy má spuštění vzniknout. U připomínky termínu je to termín − offset. */
  runAt?: Date;
};

/** Strop na jeden průchod, aby velký import nezablokoval worker. */
const MAX_PER_WORKFLOW = 20;
const OVERLAP_MS = 60_000;

/** Kolik podnětů smí jeden scan navíc přečíst kvůli překryvu. */
function windowStart(config: ConfigRow): Date {
  const base = config.last_scan_at ?? config.watching_since;
  const withOverlap = new Date(base.getTime() - OVERLAP_MS);
  return withOverlap > config.watching_since ? withOverlap : config.watching_since;
}

/**
 * Založí spuštění. Vrací `null`, když už stejný podnět existuje nebo když
 * interakce už má follow-up. Nikdy nevyhazuje kvůli očekávanému konfliktu.
 */
export async function createRun(
  q: QueryFn,
  input: {
    clientId: string;
    workflowKey: string;
    triggerType: TriggerType;
    dedupeKey: string;
    sourceChannel: SourceChannel;
    sourceId: string | null;
    phone: string | null;
    contactName: string | null;
    context?: Record<string, unknown>;
    runAt: Date;
    maxAttempts: number;
  },
): Promise<{ id: string; created: true } | { created: false; reason: "duplicate" | "followup_exists" }> {
  if (input.sourceId) {
    // Jeden follow-up na zdrojovou interakci napříč A a B. Skončené
    // `skipped`/`cancelled` bez výstupu nic neblokuje – nic se neodeslalo.
    const existing = await one(
      q,
      `SELECT 1 FROM automation_runs
        WHERE client_id = $1 AND source_id = $2 AND source_channel = $3
          AND workflow_key = ANY($4::text[])
          AND status IN ('scheduled', 'running', 'succeeded')
        LIMIT 1`,
      [input.clientId, input.sourceId, input.sourceChannel, FOLLOWUP_WORKFLOW_KEYS],
    );
    if (existing) return { created: false, reason: "followup_exists" };
  }

  const row = await one<{ id: string }>(
    q,
    `INSERT INTO automation_runs
       (client_id, workflow_key, trigger_type, dedupe_key, status, run_at, max_attempts,
        source_channel, source_id, subject_phone, contact_name, context)
     VALUES ($1,$2,$3,$4,'scheduled',$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (client_id, workflow_key, dedupe_key) DO NOTHING
     RETURNING id`,
    [
      input.clientId,
      input.workflowKey,
      input.triggerType,
      input.dedupeKey,
      input.runAt,
      input.maxAttempts,
      input.sourceId ? input.sourceChannel : null,
      input.sourceId,
      input.phone,
      input.contactName,
      JSON.stringify(input.context ?? {}),
    ],
  );
  if (!row) return { created: false, reason: "duplicate" };

  // Historie vzniká už při založení, aby administrace viděla i spuštění,
  // které ještě čeká, a nemusela hádat, odkud přišlo.
  await addStep(q, {
    runId: row.id,
    clientId: input.clientId,
    kind: "trigger",
    detail: triggerDetail(input.triggerType, input.phone),
  });
  await addStep(q, {
    runId: row.id,
    clientId: input.clientId,
    kind: "schedule",
    detail:
      input.runAt.getTime() <= Date.now() + 1000
        ? "Provedení naplánováno hned."
        : `Provedení naplánováno na ${formatCzDateTime(input.runAt)}.`,
  });

  return { id: row.id, created: true };
}

/** Naše věta o podnětu. Nikdy neobsahuje text hovoru ani přepis. */
function triggerDetail(type: TriggerType, phone: string | null): string {
  const who = phone ? ` (${phone})` : "";
  switch (type) {
    case "call.missed":
      return `Nedovolaný hovor${who}.`;
    case "call.completed":
      return `Proběhlý hovor${who}.`;
    case "outbound.no_answer":
      return `Odchozí hovor bez odpovědi${who}.`;
    case "appointment.confirmed":
      return "Potvrzený termín.";
    case "manual":
      return "Ruční podnět administrátora.";
  }
}

/** Podněty z `calls` pro jedno workflow a jedno časové okno. */
async function callCandidates(
  q: QueryFn,
  workflow: WorkflowDefinition,
  config: ConfigRow,
  from: Date,
  to: Date,
): Promise<TriggerCandidate[]> {
  const outcomes = workflow.triggerTypes.includes("call.missed") ? ["missed"] : ["answered", "transferred"];
  const rows = await q<{
    id: string;
    caller_number: string;
    outcome: string;
    started_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, caller_number, outcome, started_at, updated_at
       FROM calls
      WHERE client_id = $1
        AND data_origin = 'mock'
        AND direction = 'inbound'
        AND outcome = ANY($2::text[])
        -- Historie se nechává být: bez podmínky na začátek hovoru by zapnutí
        -- workflow rozjelo follow-upy na všechny staré demo hovory, jejichž
        -- updated_at je z doby seedu.
        AND started_at >= $6
        AND updated_at > $3 AND updated_at <= $4
      ORDER BY updated_at, id
      LIMIT $5`,
    [config.client_id, outcomes, from, to, MAX_PER_WORKFLOW, config.watching_since],
  );

  return rows.map((row) => ({
    sourceId: row.id,
    dedupeKey: `call:${row.id}`,
    triggerType: row.outcome === "missed" ? "call.missed" : "call.completed",
    sourceChannel: "call",
    phone: row.caller_number,
    contactName: null,
    context: {
      call_id: row.id,
      outcome: row.outcome,
      started_at: row.started_at.toISOString(),
    },
    occurredAt: row.started_at,
  }));
}

/** Podněty z odchozích hovorů, které skončily bez spojení. */
async function outboundCandidates(
  q: QueryFn,
  config: ConfigRow,
  from: Date,
  to: Date,
): Promise<TriggerCandidate[]> {
  const rows = await q<{
    id: string;
    recipient_phone: string;
    contact_name: string | null;
    status: string;
    purpose: string;
  }>(
    `SELECT id, recipient_phone, contact_name, status, purpose
       FROM outbound_calls
      WHERE client_id = $1
        AND data_origin = 'mock'
        AND status IN ('no_answer', 'busy', 'failed')
        AND created_at >= $5
        AND updated_at > $2 AND updated_at <= $3
      ORDER BY updated_at, id
      LIMIT $4`,
    [config.client_id, from, to, MAX_PER_WORKFLOW, config.watching_since],
  );

  return rows.map((row) => ({
    sourceId: row.id,
    dedupeKey: `outbound:${row.id}`,
    triggerType: "outbound.no_answer",
    sourceChannel: "outbound",
    phone: row.recipient_phone,
    contactName: row.contact_name,
    context: {
      outbound_call_id: row.id,
      status: row.status,
      purpose: row.purpose.slice(0, 200),
    },
    occurredAt: new Date(),
  }));
}

/**
 * Podněty z potvrzených termínů. Používá je workflow D (handoff hned po
 * potvrzení) a E (připomínka před termínem). Zdroj je `appointments`, ne
 * historie stavů – potvrzený termín je jednoznačný stav.
 */
async function appointmentCandidates(
  q: QueryFn,
  workflow: WorkflowDefinition,
  config: ConfigRow,
  from: Date,
  to: Date,
  now: Date,
): Promise<TriggerCandidate[]> {
  const rows = await q<{
    id: string;
    contact_name: string | null;
    contact_phone: string;
    service: string;
    starts_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, contact_name, contact_phone, service, starts_at, updated_at
       FROM appointments
      WHERE client_id = $1
        AND data_origin = 'mock'
        AND status = 'confirmed'
        AND starts_at > $5
        AND updated_at > $2 AND updated_at <= $3
      ORDER BY updated_at, id
      LIMIT $4`,
    [config.client_id, from, to, MAX_PER_WORKFLOW, now],
  );

  return rows.map((row) => {
    // Připomínka má vzniknout před termínem, handoff hned po potvrzení.
    const planned =
      workflow.action === "outbound_call"
        ? new Date(row.starts_at.getTime() - config.delay_seconds * 1000)
        : now;
    return {
      sourceId: row.id,
      dedupeKey: `appointment:${row.id}:confirmed`,
      triggerType: "appointment.confirmed" as const,
      sourceChannel: "appointment" as const,
      phone: row.contact_phone,
      contactName: row.contact_name,
      context: {
        appointment_id: row.id,
        starts_at: row.starts_at.toISOString(),
        service: row.service,
      },
      occurredAt: row.updated_at,
      runAt: planned > now ? planned : now,
    };
  });
}

/**
 * Jeden sken pro jednoho klienta. Volá se z tickeru i z administrace
 * („Prohledat hovory“). `last_scan_at` posouvá až po úspěšném průchodu.
 */
export async function scanClient(
  q: QueryFn,
  input: { clientId: string; now?: Date },
): Promise<{ created: number; duplicates: number; conflicts: number }> {
  const now = input.now ?? new Date();
  /**
   * Horní hranice okna se bere z hodin aplikace, ale `updated_at` píše
   * databáze s mikrosekundovou přesností. Událost vzniká klidně ve stejné
   * milisekundě jako sken; bez malé rezervy by se do okna nevešla a scan by
   * ji minul. Rezerva nic nezdvojí – dedupe klíč i pravidlo jednoho
   * follow-upu platí dál.
   */
  const windowEnd = new Date(now.getTime() + 2_000);
  const configs = await q<ConfigRow>(
    `SELECT client_id, workflow_key, delay_seconds, max_attempts, watching_since, last_scan_at
       FROM client_automations
      WHERE client_id = $1 AND enabled
        AND workflow_key = ANY($2::text[])
      ORDER BY workflow_key`,
    [input.clientId, readyWorkflows().map((wf) => wf.key)],
  );

  let created = 0;
  let duplicates = 0;
  let conflicts = 0;

  for (const config of configs) {
    const workflow = readyWorkflows().find((wf) => wf.key === config.workflow_key);
    if (!workflow) continue;

    const from = windowStart(config);
    // Workflow A má oba zdroje: nedovolaný příchozí hovor i odchozí hovor
    // bez odpovědi. Zdroj se vybírá podle triggerů, ne podle jednoho pole.
    const candidates: TriggerCandidate[] = [];
    if (
      workflow.triggerTypes.includes("call.missed") ||
      workflow.triggerTypes.includes("call.completed")
    ) {
      candidates.push(...(await callCandidates(q, workflow, config, from, windowEnd)));
    }
    if (workflow.triggerTypes.includes("outbound.no_answer")) {
      candidates.push(...(await outboundCandidates(q, config, from, windowEnd)));
    }
    if (workflow.triggerTypes.includes("appointment.confirmed")) {
      candidates.push(
        ...(await appointmentCandidates(q, workflow, config, from, windowEnd, now)),
      );
    }

    const defaultRunAt = new Date(now.getTime() + config.delay_seconds * 1000);
    for (const candidate of candidates) {
      const runAt = candidate.runAt ?? defaultRunAt;
      const result = await createRun(q, {
        clientId: input.clientId,
        workflowKey: workflow.key,
        triggerType: candidate.triggerType,
        dedupeKey: candidate.dedupeKey,
        sourceChannel: candidate.sourceChannel,
        sourceId: candidate.sourceId,
        phone: candidate.phone,
        contactName: candidate.contactName,
        context: candidate.context,
        runAt,
        maxAttempts: config.max_attempts,
      });
      if (result.created) {
        created += 1;
      } else if (result.reason === "duplicate") {
        duplicates += 1;
      } else {
        conflicts += 1;
      }
    }

    /**
     * Postup skenu píše `authPool`, ne tenant spojení: RLS dovoluje měnit
     * konfiguraci jen administrátorovi, takže UPDATE pod rolí `client` tiše
     * zasáhne 0 řádků. Marker by se nikdy neposunul a scan by pořád začínal
     * od `watching_since`. Zapisují se jen dva sloupce a jen pro klienta,
     * kterého volající předal; nic z konfigurace se tím nemění.
     */
    await authPool.query(
      `UPDATE client_automations
          SET last_scan_at = $3, updated_at = now()
        WHERE client_id = $1 AND workflow_key = $2`,
      [input.clientId, workflow.key, now],
    );
  }

  return { created, duplicates, conflicts };
}

/**
 * Sken všech zapnutých konfigurací. Seznam klientů se čte pod `authPool`,
 * samotná práce je vždy tenant-scoped. Chyba jednoho klienta nesmí zastavit
 * ostatní; počítá se a loguje bez obsahu dat.
 */
export async function scanAll(now: Date = new Date()): Promise<ScanSummary> {
  const { rows } = await authPool.query<{ client_id: string }>(
    `SELECT DISTINCT client_id FROM client_automations
      WHERE enabled AND workflow_key = ANY($1::text[])`,
    [readyWorkflows().map((wf) => wf.key)],
  );

  const summary: ScanSummary = { clients: rows.length, workflows: 0, created: 0, duplicates: 0, errors: 0 };
  for (const row of rows) {
    try {
      const result = await withTenant(
        { userId: "00000000-0000-0000-0000-000000000000", role: "client", clientId: row.client_id },
        (q) => scanClient(q, { clientId: row.client_id, now }),
      );
      summary.created += result.created;
      summary.duplicates += result.duplicates;
      summary.workflows += result.created + result.duplicates + result.conflicts;
    } catch (error) {
      summary.errors += 1;
      console.error(
        `[automations] sken klienta selhal: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return summary;
}
