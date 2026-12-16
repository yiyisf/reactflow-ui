/**
 * 审计巡检（设计 11.4）：用只读账号重算每条哈希链，可选地与外送到 SIEM 的链头比对。
 *
 *   AUDIT_READ_DATABASE_URL=postgres://… npm run audit:verify -- [--writer cmaster-mcp:pod-1] [--expect cmaster-mcp:pod-1=1234:<hash>]…
 *
 * 发现问题时退出码为 1，并打印每个问题；同时检查 default 兜底分区里是否有数据（说明漏建了月分区）。
 */
import pg from 'pg';
import { verifyChain } from '../src/audit/chain.js';
import { PgAuditStore } from '../src/audit/pgStore.js';
import type { ChainHead } from '../src/audit/types.js';

const args = process.argv.slice(2);
const all = (name: string) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1]!] : []));

const url = process.env.AUDIT_READ_DATABASE_URL;
if (!url) throw new Error('缺少 AUDIT_READ_DATABASE_URL');
const pool = new pg.Pool({ connectionString: url, max: 1 });
const store = new PgAuditStore(pool);

const expected = new Map<string, ChainHead>();
for (const e of all('expect')) {
  const [writer, rest] = [e.slice(0, e.lastIndexOf('=')), e.slice(e.lastIndexOf('=') + 1)];
  const [seq, hash] = rest.split(':');
  expected.set(writer, { writerSeq: Number(seq), hash: hash! });
}

let failed = false;
try {
  const writers = all('writer').length
    ? all('writer')
    : (await pool.query(`SELECT DISTINCT writer FROM public.t_orch_mcp_audit_event ORDER BY writer`)).rows.map((r) => r.writer as string);

  for (const writer of writers) {
    let head: ChainHead | null = null;
    let rows = 0;
    const problems: ReturnType<typeof verifyChain> = [];
    for (;;) {
      const chunk = await store.readChain(writer, (head?.writerSeq ?? 0) + 1, 5000);
      if (!chunk.length) break;
      problems.push(...verifyChain(chunk, head));
      const last = chunk[chunk.length - 1]!;
      head = { writerSeq: last.writerSeq, hash: last.hash };
      rows += chunk.length;
      if (chunk.length < 5000) break;
    }
    const exp = expected.get(writer);
    if (exp) {
      const rows2 = await store.readChain(writer, exp.writerSeq, 1);
      if (!rows2[0] || rows2[0].hash !== exp.hash) {
        problems.push({ writerSeq: exp.writerSeq, problem: 'hash_mismatch' });
        console.error(`${writer}：与外送链头不一致（seq ${exp.writerSeq}）`);
      }
    }
    console.log(`${writer}：${rows} 行，链头 ${head ? `${head.writerSeq}:${head.hash}` : '（空）'}，问题 ${problems.length} 个`);
    for (const p of problems) console.error(`  seq ${p.writerSeq}：${p.problem}`);
    if (problems.length) failed = true;
  }

  const def = await pool.query(`SELECT count(*)::int AS n FROM public.t_orch_mcp_audit_event_default`);
  if (def.rows[0].n > 0) {
    console.error(`default 兜底分区里有 ${def.rows[0].n} 行：请执行 SELECT public.t_orch_mcp_audit_ensure_partitions(3); 补建月分区`);
    failed = true;
  }
} finally {
  await pool.end();
}
process.exit(failed ? 1 : 0);
