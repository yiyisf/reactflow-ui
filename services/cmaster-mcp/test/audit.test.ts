import { describe, expect, it } from 'vitest';
import { canonicalize, digestOf } from '../src/audit/canonical.js';
import { GENESIS_HASH, verifyChain } from '../src/audit/chain.js';
import { AuditWriteError, AuditWriter } from '../src/audit/writer.js';
import { MemoryAuditStore } from '../src/audit/memoryStore.js';

describe('RFC 8785 规范化', () => {
  it('键排序、无空白、数字按 ECMAScript 序列化', () => {
    expect(canonicalize({ b: 1, a: [true, null, 'x'], c: { z: 1e21, y: 0.1, x: -0 } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"x":0,"y":0.1,"z":1e+21}}');
  });
  it('键按 UTF-16 码元排序（RFC 8785 3.2.3 示例）', () => {
    const input = { '\u20ac': 1, '\r': 2, '\ufb33': 3, '1': 4, '\ud83d\ude00': 5, '\u0080': 6, '\u00f6': 7 };
    const keys = ['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'];
    const expected = `{${keys.map((k) => `${JSON.stringify(k)}:${input[k as keyof typeof input]}`).join(',')}}`;
    expect(canonicalize(input)).toBe(expected);
  });
  it('省略 undefined 成员，拒绝 NaN', () => {
    expect(canonicalize({ a: undefined, b: 2 })).toBe('{"b":2}');
    expect(() => canonicalize({ a: Number.NaN })).toThrow();
  });
  it('键顺序不同的对象摘要相同', () => {
    expect(digestOf({ x: 1, y: { b: 2, a: 1 } })).toBe(digestOf({ y: { a: 1, b: 2 }, x: 1 }));
  });
});

describe('审计哈希链与写入', () => {
  const event = (n: number) => ({ category: 'mcp_call' as const, eventType: 'tool_call', toolOrAction: `t${n}`, detail: { n } });

  it('同步与批量写共用一条连续的链，可重算校验', async () => {
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:a', batchSize: 3 });
    await w.writeSync(event(1));
    w.enqueue(event(2));
    w.enqueue(event(3));
    await w.writeSync(event(4));
    await w.flush();
    expect(store.rows.map((r) => r.writerSeq)).toEqual([1, 2, 3, 4]);
    expect(store.rows[0]!.prevHash).toBe(GENESIS_HASH);
    expect(verifyChain(store.rows)).toEqual([]);
  });

  it('改动、删除任何一行都能被发现', async () => {
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:a' });
    for (let i = 1; i <= 4; i++) await w.writeSync(event(i));
    const tampered = structuredClone(store.rows);
    tampered[1]!.principalId = 'someone-else';
    expect(verifyChain(tampered)).toContainEqual({ writerSeq: 2, problem: 'hash_mismatch' });
    const deleted = store.rows.filter((r) => r.writerSeq !== 3);
    expect(verifyChain(deleted).map((p) => p.problem)).toEqual(expect.arrayContaining(['seq_gap', 'prev_mismatch']));
  });

  it('同步写失败时抛错且链头不前进；恢复后继续接上', async () => {
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:a' });
    await w.writeSync(event(1));
    store.failing = true;
    await expect(w.writeSync(event(2))).rejects.toBeInstanceOf(AuditWriteError);
    store.failing = false;
    await w.writeSync(event(3));
    expect(store.rows.map((r) => r.writerSeq)).toEqual([1, 2]);
    expect(verifyChain(store.rows)).toEqual([]);
  });

  it('批量写失败时事件留在缓冲里，下次刷出', async () => {
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:a' });
    store.failing = true;
    w.enqueue(event(1));
    w.enqueue(event(2));
    await expect(w.flush()).rejects.toThrow();
    expect(w.pending).toBe(2);
    store.failing = false;
    await w.flush();
    expect(w.pending).toBe(0);
    expect(store.rows.map((r) => r.toolOrAction)).toEqual(['t1', 't2']);
  });

  it('重启后从存储读出链头继续', async () => {
    const store = new MemoryAuditStore();
    await new AuditWriter(store, { writer: 'cmaster-mcp:a' }).writeSync(event(1));
    await new AuditWriter(store, { writer: 'cmaster-mcp:b' }).writeSync(event(2));
    await new AuditWriter(store, { writer: 'cmaster-mcp:a' }).writeSync(event(3));
    const chainA = store.rows.filter((r) => r.writer === 'cmaster-mcp:a');
    expect(chainA.map((r) => r.writerSeq)).toEqual([1, 2]);
    expect(verifyChain(chainA)).toEqual([]);
  });

  it('缓冲超过上限时丢弃最早的并计数', () => {
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'x', maxBuffered: 2, batchSize: 100 });
    w.enqueue(event(1));
    w.enqueue(event(2));
    w.enqueue(event(3));
    expect(w.pending).toBe(2);
    expect(w.dropped).toBe(1);
  });
});

describe('审计磁盘缓冲（设计 11.5）', () => {
  const ev = (n: number) => ({ category: 'mcp_call' as const, eventType: 'tool_call', toolOrAction: `t${n}` });

  async function tmpDir() {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    return mkdtempSync(join(tmpdir(), 'cmaster-spool-'));
  }

  it('PG 不可用且积压超过阈值时落盘；恢复后按顺序补写，链连续，文件删除', async () => {
    const dir = await tmpDir();
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:spool', batchSize: 2, spool: { dir, spillAt: 3 } });
    await w.writeSync(ev(0));
    store.failing = true;
    for (let i = 1; i <= 4; i++) w.enqueue(ev(i));
    await w.flush().catch(() => {});
    expect(w.pending).toBe(0);
    expect(w.spoolFiles()).toHaveLength(1);

    // 重启后的新实例也能补写
    store.failing = false;
    const w2 = new AuditWriter(store, { writer: 'cmaster-mcp:spool', batchSize: 2, spool: { dir, spillAt: 3 } });
    await w2.tick();
    expect(w2.spoolFiles()).toHaveLength(0);
    expect(store.rows.map((r) => r.toolOrAction)).toEqual(['t0', 't1', 't2', 't3', 't4']);
    expect(verifyChain(store.rows)).toEqual([]);
  });

  it('补写到一半失败：已写的不重复，剩下的留在文件里', async () => {
    const dir = await tmpDir();
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'w', batchSize: 2, spool: { dir, spillAt: 1 } });
    store.failing = true;
    for (let i = 1; i <= 4; i++) w.enqueue(ev(i));
    await w.flush().catch(() => {});
    store.failing = false;
    let calls = 0;
    const orig = store.append.bind(store);
    store.append = async (rows) => {
      if (++calls === 2) throw new Error('second batch fails');
      return orig(rows);
    };
    await expect(w.replaySpool()).rejects.toThrow();
    expect(store.rows.map((r) => r.toolOrAction)).toEqual(['t1', 't2']);
    store.append = orig;
    await w.replaySpool();
    expect(store.rows.map((r) => r.toolOrAction)).toEqual(['t1', 't2', 't3', 't4']);
    expect(verifyChain(store.rows)).toEqual([]);
  });

  it('超过内存上限时有磁盘缓冲就落盘而不是丢弃', async () => {
    const dir = await tmpDir();
    const w = new AuditWriter(new MemoryAuditStore(), { writer: 'w', batchSize: 100, maxBuffered: 2, spool: { dir, spillAt: 1000 } });
    for (let i = 0; i < 3; i++) w.enqueue(ev(i));
    expect(w.dropped).toBe(0);
    expect(w.spoolFiles()).toHaveLength(1);
  });
});

describe('链头外送（设计 11.4）', () => {
  it('写结构化日志，并 POST 到 SIEM webhook', async () => {
    const { exportChainHead } = await import('../src/audit/export.js');
    const { createLogger } = await import('../src/log.js');
    const store = new MemoryAuditStore();
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:x' });
    await w.writeSync({ category: 'admin', eventType: 'x' });
    const lines: string[] = [];
    const posted: unknown[] = [];
    await exportChainHead(w, {
      intervalMs: 1000,
      logger: createLogger({ write: (l) => lines.push(l) }),
      webhookUrl: 'https://siem.example.internal/hook',
      fetch: (async (_u: string, init: RequestInit) => {
        posted.push(JSON.parse(init.body as string));
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    const head = store.rows[0]!;
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'audit_chain_head', writer: 'cmaster-mcp:x', writerSeq: 1, hash: head.hash });
    expect(posted[0]).toMatchObject({ writer: 'cmaster-mcp:x', writerSeq: 1, hash: head.hash });
  });
});
