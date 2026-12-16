/**
 * Durable, recoverable background jobs on Postgres. A worker leases one job
 * at a time (FOR UPDATE SKIP LOCKED); if it dies, the lease expires and
 * another worker runs the job again. Transactional handlers commit their work
 * with job success. Handlers with external effects checkpoint under the lease
 * and recover from those checkpoints when another worker takes over.
 */
import { hostname } from "node:os";
import type pg from "pg";
import { getPool, withTx } from "../db/pool";
import { clipText } from "../text";

export type JobKind = "plan_sourcing_run" | "dispatch_outbox" | "evaluate_sourcing_run";

export interface JobContext {
  jobId: string;
  orgId: string;
  runId: string;
  kind: JobKind;
  attempt: number;
}

export type WithJobLease = <T>(fn: (tx: pg.PoolClient) => Promise<T>) => Promise<T>;

export type JobDefinition = ({
  run(tx: pg.PoolClient, job: JobContext): Promise<void>;
  runExternal?: never;
} | {
  run?: never;
  runExternal(lease: WithJobLease, job: JobContext): Promise<void>;
}) & {
  /** Runs in the transaction that marks the job failed for good, to surface the failure on its run. */
  onFinalFailure?(tx: pg.PoolClient, job: JobContext, message: string): Promise<void>;
};

export type JobDefinitions = Record<JobKind, JobDefinition>;

export const JOB_LEASE_SECONDS = 120;
/** Exponential backoff between attempts, capped at five minutes. */
export const retryDelaySeconds = (attempt: number) => Math.min(300, 5 * 2 ** Math.max(0, attempt - 1));

export async function enqueueJob(
  tx: pg.PoolClient,
  job: { orgId: string; runId: string; kind: JobKind; idempotencyKey: string; maxAttempts?: number },
): Promise<{ id: string; created: boolean }> {
  const { rows } = await tx.query(
    `insert into workflow_jobs (org_id, run_id, kind, idempotency_key, max_attempts)
     values ($1, $2, $3, $4, $5)
     on conflict (org_id, idempotency_key) do nothing
     returning id`,
    [job.orgId, job.runId, job.kind, job.idempotencyKey, job.maxAttempts ?? 5],
  );
  if (rows[0]) return { id: rows[0].id, created: true };
  const existing = await tx.query(`select id from workflow_jobs where org_id = $1 and idempotency_key = $2`, [
    job.orgId,
    job.idempotencyKey,
  ]);
  return { id: existing.rows[0].id, created: false };
}

interface ClaimedJob extends JobContext {
  maxAttempts: number;
}

async function claimNextJob(workerId: string): Promise<ClaimedJob | null> {
  const { rows } = await getPool().query(
    `update workflow_jobs j
        set status = 'running', attempts = j.attempts + 1, locked_by = $1,
            locked_until = now() + make_interval(secs => $2), updated_at = now()
      where j.id = (
        select id from workflow_jobs
         where (status = 'queued' and run_after <= now())
            or (status = 'running' and locked_until < now())
         order by run_after, id
         for update skip locked
         limit 1)
      returning j.id, j.org_id, j.run_id, j.kind, j.attempts, j.max_attempts`,
    [workerId, JOB_LEASE_SECONDS],
  );
  const r = rows[0];
  if (!r) return null;
  return { jobId: r.id, orgId: r.org_id, runId: r.run_id, kind: r.kind, attempt: r.attempts, maxAttempts: r.max_attempts };
}

class LeaseLost extends Error {}

/** Locks the job row and checks this worker still holds this attempt's lease. */
async function holdLease(tx: pg.PoolClient, job: ClaimedJob, workerId: string): Promise<boolean> {
  const { rows } = await tx.query(`select status, locked_by, attempts from workflow_jobs where id = $1 for update`, [job.jobId]);
  const r = rows[0];
  return !!r && r.status === "running" && r.locked_by === workerId && r.attempts === job.attempt;
}

export type JobOutcome = "succeeded" | "retry" | "failed" | "lease_lost";

async function runClaimed(job: ClaimedJob, workerId: string, definitions: JobDefinitions): Promise<JobOutcome> {
  const definition = definitions[job.kind];
  let error: unknown = null;
  if (job.attempt > job.maxAttempts) {
    error = new Error("The worker stopped during the last allowed attempt");
  } else {
    try {
      const lease: WithJobLease = (fn) => withTx(async (tx) => {
        if (!(await holdLease(tx, job, workerId))) throw new LeaseLost();
        const result = await fn(tx);
        await tx.query(
          "update workflow_jobs set locked_until = clock_timestamp() + make_interval(secs => $2) where id = $1",
          [job.jobId, JOB_LEASE_SECONDS],
        );
        return result;
      });
      if (definition.runExternal) await definition.runExternal(lease, job);
      await withTx(async (tx) => {
        if (!(await holdLease(tx, job, workerId))) throw new LeaseLost();
        await definition.run?.(tx, job);
        await tx.query(
          `update workflow_jobs
              set status = 'succeeded', locked_by = null, locked_until = null, last_error = null,
                  finished_at = now(), updated_at = now()
            where id = $1`,
          [job.jobId],
        );
      });
      return "succeeded";
    } catch (caught) {
      if (caught instanceof LeaseLost) return "lease_lost";
      error = caught;
    }
  }
  const message = clipText(error instanceof Error ? error.message : String(error), 1000) || "Unknown error";
  const final = job.attempt >= job.maxAttempts;
  const recorded = await withTx(async (tx) => {
    if (!(await holdLease(tx, job, workerId))) return false;
    await tx.query(
      `update workflow_jobs
          set status = $2, locked_by = null, locked_until = null, last_error = $3, updated_at = now(),
              run_after = case when $2 = 'queued' then now() + make_interval(secs => $4) else run_after end,
              finished_at = case when $2 = 'failed' then now() else null end
        where id = $1`,
      [job.jobId, final ? "failed" : "queued", message, retryDelaySeconds(job.attempt)],
    );
    if (final) await definition.onFinalFailure?.(tx, job, message);
    return true;
  });
  if (!recorded) return "lease_lost";
  return final ? "failed" : "retry";
}

export const defaultWorkerId = () => `${hostname()}:${process.pid}`;

/** Runs due jobs until none are left or maxJobs is reached. Safe to run from several workers at once. */
export async function drainJobs(
  definitions: JobDefinitions,
  options: { workerId?: string; maxJobs?: number } = {},
): Promise<Record<JobOutcome, number>> {
  const workerId = options.workerId ?? defaultWorkerId();
  const counts: Record<JobOutcome, number> = { succeeded: 0, retry: 0, failed: 0, lease_lost: 0 };
  for (let i = 0; i < (options.maxJobs ?? 1000); i++) {
    const job = await claimNextJob(workerId);
    if (!job) break;
    counts[await runClaimed(job, workerId, definitions)]++;
  }
  return counts;
}
