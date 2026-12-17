import type { Pool } from 'pg';

/**
 * 内置定时任务的状态存储（migrations/004_jobs.sql）。多实例共享：claim 用租约保证同一时刻只有一个实例执行同一个任务。
 */
export type JobStatus = 'success' | 'alert' | 'failed';

export interface JobFinish {
  status: JobStatus;
  error?: string;
  /** 不传时保留原来的 state */
  state?: Record<string, unknown>;
  nextDueInMs: number;
}

export interface JobRow {
  jobName: string;
  lastStatus: JobStatus | null;
  lastCompletedAt: number | null;
}

export interface JobStore {
  /** 任务到期且没有其他实例持有租约时取得租约并返回任务的 state；否则返回 null */
  claim(jobName: string, owner: string, leaseMs: number): Promise<{ state: Record<string, unknown> } | null>;
  /** 只有仍持有租约时才写入（租约过期被其他实例接手后，本实例的结果丢弃） */
  finish(jobName: string, owner: string, r: JobFinish): Promise<boolean>;
  list(): Promise<JobRow[]>;
}

const T = 'public.t_orch_mcp_job';

export class PgJobStore implements JobStore {
  constructor(private readonly pool: Pool) {}

  async claim(jobName: string, owner: string, leaseMs: number) {
    await this.pool.query(`INSERT INTO ${T} (job_name) VALUES ($1) ON CONFLICT (job_name) DO NOTHING`, [jobName]);
    const res = await this.pool.query<{ state: Record<string, unknown> }>(
      `UPDATE ${T} SET lease_owner = $2, lease_until = now() + $3::bigint * interval '1 millisecond', last_started_at = now()
       WHERE job_name = $1 AND next_due_at <= now() AND (lease_until IS NULL OR lease_until < now())
       RETURNING state`,
      [jobName, owner, leaseMs],
    );
    return res.rows[0] ? { state: res.rows[0].state ?? {} } : null;
  }

  async finish(jobName: string, owner: string, r: JobFinish) {
    const res = await this.pool.query(
      `UPDATE ${T} SET lease_owner = NULL, lease_until = NULL, last_finished_at = now(),
         last_status = $3, last_error = $4,
         last_completed_at = CASE WHEN $3 = 'failed' THEN last_completed_at ELSE now() END,
         state = COALESCE($5::jsonb, state),
         next_due_at = now() + $6::bigint * interval '1 millisecond'
       WHERE job_name = $1 AND lease_owner = $2`,
      [jobName, owner, r.status, r.error ?? null, r.state === undefined ? null : JSON.stringify(r.state), r.nextDueInMs],
    );
    return res.rowCount === 1;
  }

  async list() {
    const res = await this.pool.query(
      `SELECT job_name, last_status, (extract(epoch FROM last_completed_at) * 1000)::bigint AS completed FROM ${T} ORDER BY job_name`,
    );
    return res.rows.map((r) => ({
      jobName: r.job_name as string,
      lastStatus: (r.last_status as JobStatus | null) ?? null,
      lastCompletedAt: r.completed === null ? null : Number(r.completed),
    }));
  }
}

/** 内存实现（测试用） */
export class MemoryJobStore implements JobStore {
  readonly rows = new Map<string, { nextDueAt: number; leaseOwner?: string; leaseUntil?: number; lastStatus: JobStatus | null; lastError?: string; lastCompletedAt: number | null; state: Record<string, unknown> }>();
  constructor(private readonly now: () => number = Date.now) {}

  async claim(jobName: string, owner: string, leaseMs: number) {
    const now = this.now();
    let row = this.rows.get(jobName);
    if (!row) {
      row = { nextDueAt: now, lastStatus: null, lastCompletedAt: null, state: {} };
      this.rows.set(jobName, row);
    }
    if (row.nextDueAt > now || (row.leaseUntil !== undefined && row.leaseUntil >= now)) return null;
    row.leaseOwner = owner;
    row.leaseUntil = now + leaseMs;
    return { state: structuredClone(row.state) };
  }

  async finish(jobName: string, owner: string, r: JobFinish) {
    const row = this.rows.get(jobName);
    if (!row || row.leaseOwner !== owner) return false;
    const now = this.now();
    row.leaseOwner = undefined;
    row.leaseUntil = undefined;
    row.lastStatus = r.status;
    row.lastError = r.error;
    if (r.status !== 'failed') row.lastCompletedAt = now;
    if (r.state !== undefined) row.state = structuredClone(r.state);
    row.nextDueAt = now + r.nextDueInMs;
    return true;
  }

  async list() {
    return [...this.rows].map(([jobName, r]) => ({ jobName, lastStatus: r.lastStatus, lastCompletedAt: r.lastCompletedAt }));
  }
}
