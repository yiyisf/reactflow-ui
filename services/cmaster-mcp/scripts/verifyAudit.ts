/**
 * 手工审计巡检（设计 11.4）。日常由服务内置的 audit_verify 任务每天执行，这个脚本用于排查：
 *
 *   AUDIT_READ_DATABASE_URL=postgres://… npm run audit:verify
 *
 * 全量重算每条哈希链，并检查 default 兜底分区是否有数据。发现问题时退出码为 1。
 */
import pg from 'pg';
import { verifyAuditChains } from '../src/audit/verify.js';

const url = process.env.AUDIT_READ_DATABASE_URL;
if (!url) throw new Error('缺少 AUDIT_READ_DATABASE_URL');
const pool = new pg.Pool({ connectionString: url, max: 1 });

let failed = false;
try {
  const r = await verifyAuditChains(pool, { full: true });
  for (const w of r.writers) {
    console.log(`${w.writer}：${w.rowsChecked} 行，链头 ${w.head ? `${w.head.writerSeq}:${w.head.hash}` : '（空）'}，问题 ${w.problems} 个`);
  }
  for (const p of r.problems) console.error(`  ${p.writer} seq ${p.writerSeq}：${p.problem}`);
  if (r.defaultPartitionRows > 0) console.error(`default 兜底分区里有 ${r.defaultPartitionRows} 行：月分区没有预建，检查 audit_partitions 任务`);
  failed = r.problems.length > 0 || r.defaultPartitionRows > 0;
} finally {
  await pool.end();
}
process.exit(failed ? 1 : 0);
