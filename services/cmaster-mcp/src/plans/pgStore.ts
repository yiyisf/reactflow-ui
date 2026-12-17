import type { Pool } from 'pg';
import type { ClaimResult, PlanRecord, PlanStore, RunKey, RunRecord } from './store.js';

/** PostgreSQL 实现：表结构见 migrations/003_plans.sql */
export class PgPlanStore implements PlanStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema = 'public',
  ) {}

  private t(name: string) {
    return `${this.schema}.t_orch_mcp_${name}`;
  }

  async insertPlan(plan: PlanRecord) {
    const { planId, userId, clientId, planDigest, createdAt, expiresAt, consumedAt: _c, ...body } = plan;
    await this.pool.query(
      `INSERT INTO ${this.t('plan')} (plan_id, user_id, client_id, plan_digest, body, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), to_timestamp($7 / 1000.0))`,
      [planId, userId, clientId, planDigest, JSON.stringify(body), createdAt, expiresAt],
    );
  }

  async findPlan(planId: string): Promise<PlanRecord | undefined> {
    const res = await this.pool.query(
      `SELECT plan_id, user_id, client_id, plan_digest, body,
              (extract(epoch FROM created_at) * 1000)::bigint AS created, (extract(epoch FROM expires_at) * 1000)::bigint AS expires,
              (extract(epoch FROM consumed_at) * 1000)::bigint AS consumed
       FROM ${this.t('plan')} WHERE plan_id = $1`,
      [planId],
    );
    const r = res.rows[0];
    if (!r) return undefined;
    return {
      ...(r.body as Omit<PlanRecord, 'planId' | 'userId' | 'clientId' | 'planDigest' | 'createdAt' | 'expiresAt' | 'consumedAt'>),
      planId: r.plan_id,
      userId: r.user_id,
      clientId: r.client_id,
      planDigest: r.plan_digest,
      createdAt: Number(r.created),
      expiresAt: Number(r.expires),
      consumedAt: r.consumed === null ? undefined : Number(r.consumed),
    };
  }

  async findRun(key: RunKey) {
    const res = await this.pool.query(`${RUN_SELECT(this.t('run'))} WHERE user_id = $1 AND client_id = $2 AND idempotency_key = $3`, [
      key.userId,
      key.clientId,
      key.idempotencyKey,
    ]);
    return res.rows[0] ? toRun(res.rows[0]) : undefined;
  }

  async findRunByWorkflowId(workflowId: string) {
    const res = await this.pool.query(`${RUN_SELECT(this.t('run'))} WHERE workflow_id = $1`, [workflowId]);
    return res.rows[0] ? toRun(res.rows[0]) : undefined;
  }

  async claimRun(run: RunRecord): Promise<ClaimResult> {
    const { userId, clientId, idempotencyKey, planId, correlationId, state, workflowId, attemptAt, createdAt, startedAt: _s, ...body } = run;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO ${this.t('run')} (user_id, client_id, idempotency_key, plan_id, correlation_id, state, workflow_id, body, attempt_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9 / 1000.0), to_timestamp($10 / 1000.0))
         ON CONFLICT (user_id, client_id, idempotency_key) DO NOTHING`,
        [userId, clientId, idempotencyKey, planId, correlationId, state, workflowId ?? null, JSON.stringify(body), attemptAt, createdAt],
      );
      if (ins.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'key_taken';
      }
      const upd = await client.query(`UPDATE ${this.t('plan')} SET consumed_at = to_timestamp($2 / 1000.0) WHERE plan_id = $1 AND consumed_at IS NULL`, [
        planId,
        createdAt,
      ]);
      if (upd.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'plan_consumed';
      }
      await client.query('COMMIT');
      return 'claimed';
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async markStarted(key: RunKey, workflowId: string, startedAt: number) {
    await this.pool.query(
      `UPDATE ${this.t('run')} SET state = 'started', workflow_id = $4, started_at = to_timestamp($5 / 1000.0)
       WHERE user_id = $1 AND client_id = $2 AND idempotency_key = $3`,
      [key.userId, key.clientId, key.idempotencyKey, workflowId, startedAt],
    );
  }

  async retakeRun(key: RunKey, expectedAttemptAt: number, now: number) {
    const res = await this.pool.query(
      `UPDATE ${this.t('run')} SET attempt_at = to_timestamp($5 / 1000.0)
       WHERE user_id = $1 AND client_id = $2 AND idempotency_key = $3 AND state = 'starting'
         AND (extract(epoch FROM attempt_at) * 1000)::bigint = $4`,
      [key.userId, key.clientId, key.idempotencyKey, expectedAttemptAt, now],
    );
    return res.rowCount === 1;
  }

  async abandonRun(key: RunKey) {
    await this.pool.query(`DELETE FROM ${this.t('run')} WHERE user_id = $1 AND client_id = $2 AND idempotency_key = $3 AND state = 'starting'`, [
      key.userId,
      key.clientId,
      key.idempotencyKey,
    ]);
  }
}

const RUN_SELECT = (table: string) =>
  `SELECT user_id, client_id, idempotency_key, plan_id, correlation_id, state, workflow_id, body,
          (extract(epoch FROM attempt_at) * 1000)::bigint AS attempt, (extract(epoch FROM created_at) * 1000)::bigint AS created,
          (extract(epoch FROM started_at) * 1000)::bigint AS started
   FROM ${table}`;

function toRun(r: Record<string, any>): RunRecord {
  return {
    ...(r.body as Omit<RunRecord, 'userId' | 'clientId' | 'idempotencyKey' | 'planId' | 'correlationId' | 'state' | 'workflowId' | 'attemptAt' | 'createdAt' | 'startedAt'>),
    userId: r.user_id,
    clientId: r.client_id,
    idempotencyKey: r.idempotency_key,
    planId: r.plan_id,
    correlationId: r.correlation_id,
    state: r.state,
    workflowId: r.workflow_id ?? undefined,
    attemptAt: Number(r.attempt),
    createdAt: Number(r.created),
    startedAt: r.started === null ? undefined : Number(r.started),
  };
}
