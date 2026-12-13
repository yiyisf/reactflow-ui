import { createHash } from 'node:crypto';
import { canonicalize } from './canonical.js';
import type { AuditEvent, AuditRow, ChainHead } from './types.js';

/** 链的起点：32 个零字节 */
export const GENESIS_HASH = '0'.repeat(64);

/** 参与哈希的内容：除 prevHash、hash 以外的全部字段（含 eventTime、writer、writerSeq） */
export function hashedContent(row: Omit<AuditRow, 'prevHash' | 'hash'>): string {
  const { eventTime, writer, writerSeq, ...event } = row;
  return canonicalize({ ...event, eventTime, writer, writerSeq });
}

/** hash = SHA-256(prev_hash ‖ 规范化后的本行内容)（设计 11.4） */
export function computeHash(prevHash: string, row: Omit<AuditRow, 'prevHash' | 'hash'>): string {
  return createHash('sha256').update(Buffer.from(prevHash, 'hex')).update(hashedContent(row), 'utf8').digest('hex');
}

export function linkRow(head: ChainHead | null, writer: string, event: AuditEvent, eventTime: Date): AuditRow {
  const prevHash = head?.hash ?? GENESIS_HASH;
  const writerSeq = (head?.writerSeq ?? 0) + 1;
  const base = { ...stripUndefined(event), eventTime: eventTime.toISOString(), writer, writerSeq };
  return { ...base, prevHash, hash: computeHash(prevHash, base) };
}

export type ChainProblem = { writerSeq: number; problem: 'seq_gap' | 'prev_mismatch' | 'hash_mismatch' };

/** 巡检：按 writerSeq 升序重算一条链（设计 11.4「每天重算一遍哈希链」） */
export function verifyChain(rows: AuditRow[], start: ChainHead | null = null): ChainProblem[] {
  const problems: ChainProblem[] = [];
  let expectedSeq = (start?.writerSeq ?? 0) + 1;
  let prev = start?.hash ?? GENESIS_HASH;
  for (const row of rows) {
    if (row.writerSeq !== expectedSeq) problems.push({ writerSeq: row.writerSeq, problem: 'seq_gap' });
    if (row.prevHash !== prev) problems.push({ writerSeq: row.writerSeq, problem: 'prev_mismatch' });
    const { prevHash: _p, hash: _h, ...content } = row;
    if (computeHash(row.prevHash, content) !== row.hash) problems.push({ writerSeq: row.writerSeq, problem: 'hash_mismatch' });
    prev = row.hash;
    expectedSeq = row.writerSeq + 1;
  }
  return problems;
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
