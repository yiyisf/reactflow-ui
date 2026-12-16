import type { Pool } from 'pg';
import type { MemoryAuditStore } from './memoryStore.js';
import type { AuditRow } from './types.js';

/**
 * 审计查询（设计 11.6）：「我授权过哪些智能体、它们替我做了什么」与管理员视图都读审计库的只读副本。
 * 只读 tool_call 一类事件，返回打码后已入库的字段，不含参数明文。
 */
export interface ActivityRow {
  at: string;
  tool?: string;
  capabilityId?: string;
  workflowId?: string;
  outcome?: string;
  decision?: string;
  reasonCode?: string;
  detail?: Record<string, unknown>;
}

export interface AuditReader {
  activityByGrant(grantId: string, page: { cursor?: string; limit: number }): Promise<{ items: ActivityRow[]; nextCursor?: string }>;
  /** 每个授权记录最近一次工具调用的时间（ISO） */
  lastUsedByGrants(grantIds: string[]): Promise<Map<string, string>>;
  /** 每个客户端最近一次工具调用的时间（ISO） */
  lastUsedByClients(clientIds: string[]): Promise<Map<string, string>>;
}

type Cursor = [string, string, number];

function encode(c: Cursor) {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decode(s?: string): Cursor | undefined {
  if (!s) return undefined;
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' && typeof v[2] === 'number') return v as Cursor;
  } catch {
    /* 无效游标按第一页处理 */
  }
  return undefined;
}

function toActivity(r: AuditRow): ActivityRow {
  return {
    at: r.eventTime,
    tool: r.toolOrAction,
    capabilityId: r.capabilityId,
    workflowId: r.workflowId,
    outcome: r.outcome,
    decision: r.decision,
    reasonCode: r.reasonCode,
    detail: r.detail,
  };
}

/** 新的在前：(时间, 写入方, 序号) 降序 */
function newerFirst(a: AuditRow, b: AuditRow) {
  if (a.eventTime !== b.eventTime) return a.eventTime < b.eventTime ? 1 : -1;
  if (a.writer !== b.writer) return a.writer < b.writer ? 1 : -1;
  return b.writerSeq - a.writerSeq;
}

function olderThan(r: AuditRow, c: Cursor) {
  return newerFirst(r, { eventTime: c[0], writer: c[1], writerSeq: c[2] } as AuditRow) > 0;
}

export class MemoryAuditReader implements AuditReader {
  constructor(private readonly store: MemoryAuditStore) {}

  private calls() {
    return this.store.rows.filter((r) => r.eventType === 'tool_call');
  }

  async activityByGrant(grantId: string, page: { cursor?: string; limit: number }) {
    const after = decode(page.cursor);
    const rows = this.calls()
      .filter((r) => r.grantId === grantId && (!after || olderThan(r, after)))
      .sort(newerFirst);
    const items = rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return { items: items.map(toActivity), nextCursor: rows.length > page.limit && last ? encode([last.eventTime, last.writer, last.writerSeq]) : undefined };
  }

  private lastBy(key: 'grantId' | 'clientId', ids: string[]) {
    const want = new Set(ids);
    const m = new Map<string, string>();
    for (const r of this.calls()) {
      const id = r[key];
      if (id && want.has(id) && (!m.has(id) || m.get(id)! < r.eventTime)) m.set(id, r.eventTime);
    }
    return m;
  }

  async lastUsedByGrants(grantIds: string[]) {
    return this.lastBy('grantId', grantIds);
  }

  async lastUsedByClients(clientIds: string[]) {
    return this.lastBy('clientId', clientIds);
  }
}

export class PgAuditReader implements AuditReader {
  constructor(
    private readonly pool: Pool,
    private readonly table = 'public.t_orch_mcp_audit_event',
  ) {}

  async activityByGrant(grantId: string, page: { cursor?: string; limit: number }) {
    const params: unknown[] = [grantId];
    let where = `grant_id = $1 AND event_type = 'tool_call'`;
    const after = decode(page.cursor);
    if (after) {
      params.push(after[0], after[1], after[2]);
      where += ` AND (event_time, writer, writer_seq) < ($2::timestamptz, $3, $4::bigint)`;
    }
    params.push(page.limit + 1);
    const res = await this.pool.query(
      `SELECT event_time, writer, writer_seq, tool_or_action, capability_id, workflow_id, outcome, decision, reason_code, detail
       FROM ${this.table} WHERE ${where} ORDER BY event_time DESC, writer DESC, writer_seq DESC LIMIT $${params.length}`,
      params,
    );
    const rows = res.rows.map((r) => ({
      eventTime: (r.event_time as Date).toISOString(),
      writer: r.writer as string,
      writerSeq: Number(r.writer_seq),
      toolOrAction: r.tool_or_action ?? undefined,
      capabilityId: r.capability_id ?? undefined,
      workflowId: r.workflow_id ?? undefined,
      outcome: r.outcome ?? undefined,
      decision: r.decision ?? undefined,
      reasonCode: r.reason_code ?? undefined,
      detail: r.detail ?? undefined,
    })) as AuditRow[];
    const items = rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return { items: items.map(toActivity), nextCursor: rows.length > page.limit && last ? encode([last.eventTime, last.writer, last.writerSeq]) : undefined };
  }

  private async lastBy(column: 'grant_id' | 'client_id', ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const res = await this.pool.query(
      `SELECT ${column} AS id, max(event_time) AS at FROM ${this.table}
       WHERE ${column} = ANY($1) AND event_type = 'tool_call' AND event_time > now() - interval '90 days' GROUP BY ${column}`,
      [ids],
    );
    return new Map(res.rows.map((r) => [r.id as string, (r.at as Date).toISOString()]));
  }

  lastUsedByGrants(grantIds: string[]) {
    return this.lastBy('grant_id', grantIds);
  }

  lastUsedByClients(clientIds: string[]) {
    return this.lastBy('client_id', clientIds);
  }
}
