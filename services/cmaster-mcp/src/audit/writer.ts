import { linkRow } from './chain.js';
import type { AuditEvent, AuditRow, AuditStore, ChainHead } from './types.js';
import type { Logger } from '../log.js';

export interface AuditWriterOptions {
  /** 链名：写入方 + 实例 ID，例如 cmaster-mcp:pod-7f9c（设计 11.4「多实例时按实例划分子链」） */
  writer: string;
  /** 批量写：满多少条刷一次 */
  batchSize?: number;
  /** 批量写：最长多久刷一次，毫秒 */
  flushIntervalMs?: number;
  /** 批量缓冲上限；超过时丢弃最早的并告警（磁盘缓冲在批次 3） */
  maxBuffered?: number;
  logger?: Logger;
  now?: () => Date;
}

export class AuditWriteError extends Error {
  constructor(cause: unknown) {
    super('审计写入失败', { cause });
    this.name = 'AuditWriteError';
  }
}

/**
 * 审计写入（设计 11.5）：
 * - 会产生影响的事件 `writeSync`：写入失败时抛错，调用方据此拒绝操作（失败时关闭）；
 * - 只读事件 `enqueue`：进程内缓冲，满 batchSize 条或 flushIntervalMs 刷一次；失败时留在缓冲里下次重试。
 *
 * 两条路径共用一个串行队列给事件分配 writerSeq 与哈希，保证链连续：
 * 只有存储确认写入后才推进链头，写入失败时链头不变。
 */
export class AuditWriter {
  private head: ChainHead | null = null;
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private buffer: AuditEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly batchSize: number;
  private readonly maxBuffered: number;
  dropped = 0;

  constructor(
    private readonly store: AuditStore,
    private readonly options: AuditWriterOptions,
  ) {
    this.batchSize = options.batchSize ?? 200;
    this.maxBuffered = options.maxBuffered ?? 20_000;
  }

  get writer() {
    return this.options.writer;
  }

  /** 读取链头；首次写入前自动调用，失败时下次再试 */
  init(): Promise<void> {
    if (!this.ready) {
      this.ready = this.store.loadHead(this.options.writer).then(
        (head) => {
          this.head = head;
        },
        (err) => {
          this.ready = null;
          throw err;
        },
      );
    }
    return this.ready;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush().catch(() => {}), this.options.flushIntervalMs ?? 1000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush().catch((err) => this.options.logger?.error('audit_flush_on_stop_failed', { error: String(err), pending: this.buffer.length }));
  }

  /** 同步写：失败时抛 AuditWriteError */
  async writeSync(event: AuditEvent): Promise<AuditRow> {
    const rows = await this.commit([event]);
    return rows[0]!;
  }

  /** 异步批量写 */
  enqueue(event: AuditEvent) {
    this.buffer.push(event);
    if (this.buffer.length > this.maxBuffered) {
      const over = this.buffer.length - this.maxBuffered;
      this.buffer.splice(0, over);
      this.dropped += over;
      this.options.logger?.error('audit_buffer_overflow', { dropped: over, totalDropped: this.dropped });
    }
    if (this.buffer.length >= this.batchSize) void this.flush().catch(() => {});
  }

  get pending() {
    return this.buffer.length;
  }

  /** 把缓冲刷到存储；失败时事件放回缓冲最前面 */
  async flush(): Promise<void> {
    while (this.buffer.length) {
      const batch = this.buffer.splice(0, this.batchSize);
      try {
        await this.commit(batch);
      } catch (err) {
        this.buffer.unshift(...batch);
        this.options.logger?.warn('audit_flush_failed', { error: String(err), pending: this.buffer.length });
        throw err;
      }
    }
  }

  private commit(events: AuditEvent[]): Promise<AuditRow[]> {
    const run = async () => {
      try {
        await this.init();
        const now = (this.options.now ?? (() => new Date()))();
        const rows: AuditRow[] = [];
        let head = this.head;
        for (const e of events) {
          const row = linkRow(head, this.options.writer, e, now);
          rows.push(row);
          head = { writerSeq: row.writerSeq, hash: row.hash };
        }
        await this.store.append(rows);
        this.head = head;
        return rows;
      } catch (err) {
        throw err instanceof AuditWriteError ? err : new AuditWriteError(err);
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
}
