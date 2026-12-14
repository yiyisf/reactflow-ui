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
