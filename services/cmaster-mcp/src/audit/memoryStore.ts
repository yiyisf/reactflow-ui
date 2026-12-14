import type { AuditRow, AuditStore, ChainHead } from './types.js';

/** 内存审计存储：测试与本地开发用 */
export class MemoryAuditStore implements AuditStore {
  readonly rows: AuditRow[] = [];
  /** 故障注入：为 true 时 append 失败 */
  failing = false;

  async loadHead(writer: string): Promise<ChainHead | null> {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const r = this.rows[i]!;
      if (r.writer === writer) return { writerSeq: r.writerSeq, hash: r.hash };
    }
    return null;
  }

  async append(rows: AuditRow[]): Promise<void> {
    if (this.failing) throw new Error('模拟：审计存储不可用');
    this.rows.push(...structuredClone(rows));
  }
}
