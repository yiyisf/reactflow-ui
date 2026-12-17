import type { Pool } from 'pg';
import type { ChainHead } from '../audit/types.js';
import { verifyAuditChains } from '../audit/verify.js';
import { auditVerifyProblems } from '../telemetry.js';
import type { JobDefinition } from './scheduler.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 每小时清理过期的授权数据、计划与 90 天前的运行记录（t_orch_mcp_purge_expired，业务账号） */
export function purgeExpiredJob(pool: Pool): JobDefinition {
  return {
    name: 'purge_expired',
    intervalMs: HOUR,
    retryMs: 5 * MINUTE,
    leaseMs: 10 * MINUTE,
    async run() {
      const res = await pool.query<{ n: number }>('SELECT public.t_orch_mcp_purge_expired() AS n');
      return { status: 'success', detail: { deleted: Number(res.rows[0]?.n ?? 0) } };
    },
  };
}

/**
 * 每天预建审计表当月与之后 monthsAhead 个月的分区（t_orch_mcp_audit_ensure_partitions，审计写入账号；
 * 函数是 SECURITY DEFINER，写入账号不需要建表权限）。每天执行而不是每月一次：漏掉几天也不影响。
 */
export function auditPartitionsJob(pool: Pool, monthsAhead = 3): JobDefinition {
  return {
    name: 'audit_partitions',
    intervalMs: DAY,
    retryMs: 15 * MINUTE,
    leaseMs: 10 * MINUTE,
    async run() {
      const res = await pool.query<{ n: number }>('SELECT public.t_orch_mcp_audit_ensure_partitions($1) AS n', [monthsAhead]);
      return { status: 'success', detail: { created: Number(res.rows[0]?.n ?? 0), monthsAhead } };
    },
  };
}

interface VerifyState {
  checkpoints?: Record<string, ChainHead>;
  lastFullAt?: number;
}

/**
 * 每天巡检审计哈希链（审计只读账号）：平时从上次的 checkpoint 增量核对，每 fullEveryMs 全量重算一次。
 * 发现问题（链不连续、哈希不符、checkpoint 那一行被改、default 兜底分区有数据）时结果为 alert。
 */
export function auditVerifyJob(readPool: Pool, options: { fullEveryMs?: number; now?: () => number } = {}): JobDefinition {
  const fullEveryMs = options.fullEveryMs ?? 7 * DAY;
  const now = options.now ?? Date.now;
  return {
    name: 'audit_verify',
    intervalMs: DAY,
    retryMs: 30 * MINUTE,
    leaseMs: 2 * HOUR,
    async run(raw) {
      const state = raw as VerifyState;
      const full = state.lastFullAt === undefined || now() - state.lastFullAt >= fullEveryMs;
      const r = await verifyAuditChains(readPool, { checkpoints: state.checkpoints, full });
      const nextState: VerifyState = { checkpoints: r.checkpoints, lastFullAt: full ? now() : state.lastFullAt };
      const detail = {
        full,
        writers: r.writers.length,
        rowsChecked: r.writers.reduce((n, w) => n + w.rowsChecked, 0),
        problems: r.problems.length,
        defaultPartitionRows: r.defaultPartitionRows,
      };
      const issues: string[] = [];
      if (r.problems.length) {
        auditVerifyProblems.add(r.problems.length);
        const sample = r.problems.slice(0, 10).map((p) => `${p.writer}#${p.writerSeq} ${p.problem}`);
        issues.push(`哈希链有 ${r.problems.length} 处不一致：${sample.join('，')}${r.problems.length > 10 ? ' 等' : ''}`);
      }
      if (r.defaultPartitionRows > 0) {
        issues.push(`default 兜底分区里有 ${r.defaultPartitionRows} 行：月分区没有预建，检查 audit_partitions 任务`);
      }
      if (issues.length) return { status: 'alert', message: issues.join('；'), state: { ...nextState }, detail };
      return { status: 'success', state: { ...nextState }, detail };
    },
  };
}
