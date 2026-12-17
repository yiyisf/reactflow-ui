import type { Pool } from 'pg';
import type { AuditRow, AuditStore, ChainHead } from './types.js';

/**
 * PostgreSQL 审计存储（设计 11.3）：表 public.t_orch_mcp_audit_event，见 migrations/001_audit.sql。
 * 写入账号只有 INSERT（与读链头所需的 SELECT），没有 UPDATE / DELETE / TRUNCATE。
 */
const COLUMNS = [
  'event_time',
  'writer',
  'writer_seq',
  'category',
  'event_type',
  'request_id',
  'trace_id',
  'principal_id',
  'client_id',
  'grant_id',
  'capability_id',
  'capability_ver',
  'tool_or_action',
  'plan_id',
  'approval_id',
  'workflow_id',
  'task_id',
  'resources',
  'params_digest',
  'decision',
  'reason_code',
  'policy_version',
  'outcome',
  'latency_ms',
  'detail',
  'prev_hash',
  'hash',
] as const;

export class PgAuditStore implements AuditStore {
  constructor(
    private readonly pool: Pool,
    private readonly table = 'public.t_orch_mcp_audit_event',
  ) {}

  async loadHead(writer: string): Promise<ChainHead | null> {
    const res = await this.pool.query<{ writer_seq: string; hash: Buffer }>(
      `SELECT writer_seq, hash FROM ${this.table} WHERE writer = $1 ORDER BY writer_seq DESC LIMIT 1`,
      [writer],
    );
    const row = res.rows[0];
    return row ? { writerSeq: Number(row.writer_seq), hash: row.hash.toString('hex') } : null;
  }

  async append(rows: AuditRow[]): Promise<void> {
    if (!rows.length) return;
    const values: unknown[] = [];
    const tuples = rows.map((r) => {
      const v = toDbValues(r);
      const start = values.length;
      values.push(...v);
      return `(${v.map((_, i) => `$${start + i + 1}`).join(',')})`;
    });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${this.table} (${COLUMNS.join(',')}) VALUES ${tuples.join(',')}`, values);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** 巡检用：按序读出一条链（需要只读账号） */
  async readChain(writer: string, fromSeq = 1, limit = 10_000): Promise<AuditRow[]> {
    const res = await this.pool.query(
      `SELECT ${COLUMNS.join(',')} FROM ${this.table} WHERE writer = $1 AND writer_seq >= $2 ORDER BY writer_seq ASC LIMIT $3`,
      [writer, fromSeq, limit],
    );
    return res.rows.map(fromDbRow);
  }
}

function toDbValues(r: AuditRow): unknown[] {
  return [
    r.eventTime,
    r.writer,
    r.writerSeq,
    r.category,
    r.eventType,
    r.requestId ?? null,
    r.traceId ?? null,
    r.principalId ?? null,
    r.clientId ?? null,
    r.grantId ?? null,
    r.capabilityId ?? null,
    r.capabilityVer ?? null,
    r.toolOrAction ?? null,
    r.planId ?? null,
    r.approvalId ?? null,
    r.workflowId ?? null,
    r.taskId ?? null,
    r.resources === undefined ? null : JSON.stringify(r.resources),
    r.paramsDigest ?? null,
    r.decision ?? null,
    r.reasonCode ?? null,
    r.policyVersion ?? null,
    r.outcome ?? null,
    r.latencyMs ?? null,
    r.detail === undefined ? null : JSON.stringify(r.detail),
    Buffer.from(r.prevHash, 'hex'),
    Buffer.from(r.hash, 'hex'),
  ];
}

/** 从库里读回的行还原成写入时的形状（NULL 列省略），以便重算哈希 */
export function fromDbRow(row: Record<string, unknown>): AuditRow {
  const pick = <T>(k: string) => (row[k] === null || row[k] === undefined ? undefined : (row[k] as T));
  const out: Record<string, unknown> = {
    eventTime: (row.event_time instanceof Date ? row.event_time : new Date(String(row.event_time))).toISOString(),
    writer: row.writer,
    writerSeq: Number(row.writer_seq),
    category: row.category,
    eventType: row.event_type,
    requestId: pick('request_id'),
    traceId: pick('trace_id'),
    principalId: pick('principal_id'),
    clientId: pick('client_id'),
    grantId: pick('grant_id'),
    capabilityId: pick('capability_id'),
    capabilityVer: pick('capability_ver'),
    toolOrAction: pick('tool_or_action'),
    planId: pick('plan_id'),
    approvalId: pick('approval_id'),
    workflowId: pick('workflow_id'),
    taskId: pick('task_id'),
    resources: pick('resources'),
    paramsDigest: pick('params_digest'),
    decision: pick('decision'),
    reasonCode: pick('reason_code'),
    policyVersion: pick('policy_version'),
    outcome: pick('outcome'),
    latencyMs: pick('latency_ms'),
    detail: pick('detail'),
    prevHash: (row.prev_hash as Buffer).toString('hex'),
    hash: (row.hash as Buffer).toString('hex'),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as unknown as AuditRow;
}
