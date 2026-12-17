import type { Pool } from 'pg';
import { type ChainProblem, verifyChain } from './chain.js';
import { PgAuditStore } from './pgStore.js';
import type { ChainHead } from './types.js';

/**
 * 审计巡检（设计 11.4）：重算每条哈希链。由内置定时任务 audit_verify 每天执行（src/jobs/tasks.ts），
 * 也可以手工执行 `npm run audit:verify`。
 *
 * - 增量：从上次核对到的链头（checkpoint）接着核对，先确认 checkpoint 那一行的 hash 没变；
 * - 全量：从每条链的第一行重算（默认每 7 天一次），能发现 checkpoint 之前的改动；
 * - 同时检查 default 兜底分区是否有数据（说明月分区没有预建）。
 *
 * 与外送到 SIEM 的链头比对暂不做（2026-12-17）：所以「改了数据又重算整条链」这种情况发现不了。
 */
export type VerifyProblem = { writer: string; writerSeq: number; problem: ChainProblem['problem'] | 'checkpoint_mismatch' };

export interface VerifyResult {
  full: boolean;
  writers: Array<{ writer: string; rowsChecked: number; head: ChainHead | null; problems: number }>;
  problems: VerifyProblem[];
  defaultPartitionRows: number;
  /** 下次增量核对的起点：没有问题的链推进到最新链头，有问题的链保持原来的 checkpoint，下次继续报 */
  checkpoints: Record<string, ChainHead>;
}

const TABLE = 'public.t_orch_mcp_audit_event';

export async function verifyAuditChains(
  pool: Pool,
  options: { checkpoints?: Record<string, ChainHead>; full?: boolean; chunk?: number } = {},
): Promise<VerifyResult> {
  const store = new PgAuditStore(pool);
  const chunk = options.chunk ?? 5000;
  const full = options.full === true || !options.checkpoints;
  const previous = full ? {} : { ...options.checkpoints };

  // 松散索引扫描取所有链名，避免在大表上 DISTINCT 全表扫描
  const res = await pool.query<{ writer: string }>(
    `WITH RECURSIVE w AS (
       SELECT min(writer) AS writer FROM ${TABLE}
       UNION ALL
       SELECT (SELECT min(writer) FROM ${TABLE} WHERE writer > w.writer) FROM w WHERE w.writer IS NOT NULL
     ) SELECT writer FROM w WHERE writer IS NOT NULL`,
  );
  const writers = [...new Set([...res.rows.map((r) => r.writer), ...Object.keys(previous)])].sort();

  const result: VerifyResult = { full, writers: [], problems: [], defaultPartitionRows: 0, checkpoints: {} };
  for (const writer of writers) {
    const problems: VerifyProblem[] = [];
    let head: ChainHead | null = previous[writer] ?? null;
    if (head) {
      const [row] = await store.readChain(writer, head.writerSeq, 1);
      if (!row || row.writerSeq !== head.writerSeq || row.hash !== head.hash) {
        problems.push({ writer, writerSeq: head.writerSeq, problem: 'checkpoint_mismatch' });
      }
    }
    let rowsChecked = 0;
    if (!problems.length) {
      for (;;) {
        const rows = await store.readChain(writer, (head?.writerSeq ?? 0) + 1, chunk);
        if (!rows.length) break;
        problems.push(...verifyChain(rows, head).map((p) => ({ writer, ...p })));
        const last = rows[rows.length - 1]!;
        head = { writerSeq: last.writerSeq, hash: last.hash };
        rowsChecked += rows.length;
        if (rows.length < chunk) break;
      }
    }
    result.writers.push({ writer, rowsChecked, head, problems: problems.length });
    result.problems.push(...problems);
    const keep = problems.length ? previous[writer] : head;
    if (keep) result.checkpoints[writer] = keep;
  }

  const def = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${TABLE} WHERE tableoid = 'public.t_orch_mcp_audit_event_default'::regclass`,
  );
  result.defaultPartitionRows = def.rows[0]?.n ?? 0;
  return result;
}
