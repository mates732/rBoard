/**
 * Background job fronta v PostgreSQL (SKIP LOCKED).
 * Záměrně bez další stavové služby: fronta přežije restart a v případě potřeby
 * ji lze přesunout do Redis fronty bez změny volajícího kódu.
 */
import { authPool } from "./db";

export type JobKind =
  | "usage.recompute_limits"
  | "notifications.email"
  | "billing.generate_monthly"
  | "maintenance.retention"
  | "vapi.sync_assistant"
  | "vapi.ingest_webhook";

export type Job = {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
};

export async function enqueue(
  kind: JobKind | string,
  payload: Record<string, unknown> = {},
  options: { runAt?: Date; maxAttempts?: number } = {},
) {
  const { rows } = await authPool.query<{ id: number }>(
    `INSERT INTO jobs (kind, payload, run_at, max_attempts) VALUES ($1, $2, $3, $4) RETURNING id`,
    [kind, JSON.stringify(payload), options.runAt ?? new Date(), options.maxAttempts ?? 5],
  );
  return rows[0].id;
}

/** Atomické vyzvednutí jedné úlohy více workery najednou. */
export async function claimJob(): Promise<Job | null> {
  const { rows } = await authPool.query<Job>(
    `WITH next AS (
       SELECT id FROM jobs
        WHERE status = 'pending' AND run_at <= now()
        ORDER BY run_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE jobs j
        SET status = 'running', locked_at = now(), attempts = j.attempts + 1
       FROM next
      WHERE j.id = next.id
      RETURNING j.id, j.kind, j.payload, j.attempts, j.max_attempts`,
  );
  return rows[0] ?? null;
}

export async function completeJob(id: number) {
  await authPool.query(`UPDATE jobs SET status = 'done', finished_at = now(), last_error = null WHERE id = $1`, [id]);
}

export async function failJob(job: Job, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const retry = job.attempts < job.max_attempts;
  // Exponenciální odklad: 30 s, 2 min, 8 min, 32 min…
  const delaySeconds = 30 * Math.pow(4, Math.max(0, job.attempts - 1));
  await authPool.query(
    `UPDATE jobs
        SET status = $2,
            last_error = $3,
            finished_at = CASE WHEN $2 = 'failed' THEN now() ELSE NULL END,
            run_at = CASE WHEN $2 = 'pending' THEN now() + ($4 || ' seconds')::interval ELSE run_at END
      WHERE id = $1`,
    [job.id, retry ? "pending" : "failed", message.slice(0, 1000), String(delaySeconds)],
  );
}

/** Úklid starých úloh – volá se z workeru nebo cronu. */
export async function pruneJobs(olderThanDays = 30) {
  const { rowCount } = await authPool.query(
    `DELETE FROM jobs WHERE status IN ('done','failed') AND created_at < now() - ($1 || ' days')::interval`,
    [String(olderThanDays)],
  );
  return rowCount ?? 0;
}

export async function queueStats() {
  const { rows } = await authPool.query(
    `SELECT status, count(*)::int AS count FROM jobs GROUP BY status`,
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.count])) as Record<string, number>;
}
