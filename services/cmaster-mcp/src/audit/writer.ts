import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  /** 内存缓冲上限；配置了磁盘缓冲时超过即落盘，否则丢弃最早的并告警 */
  maxBuffered?: number;
  /**
   * 磁盘缓冲（设计 11.5）：PG 暂时不可用、内存里积压超过 spillAt 条时写到本地 JSONL 文件，
   * 恢复后按顺序补写，补写的行照常进入哈希链。目录应在持久卷上，只有服务账号可读写。
   */
  spool?: { dir: string; spillAt: number };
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
  private spillSeq = 0;
  private flushChain: Promise<void> = Promise.resolve();
  private replaying = false;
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

  /** 当前链头（已确认写入的最后一行），用于链头外送 */
  get currentHead(): ChainHead | null {
    return this.head;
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
    this.timer = setInterval(() => void this.tick(), this.options.flushIntervalMs ?? 1000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush().catch((err) => {
      this.options.logger?.error('audit_flush_on_stop_failed', { error: String(err), pending: this.buffer.length });
      // 停机时写不进去：有磁盘缓冲就落盘，下次启动补写
      if (this.options.spool) this.spill();
    });
  }

  /** 定时任务：刷缓冲，成功后补写磁盘缓冲 */
  async tick(): Promise<void> {
    try {
      await this.flush();
      await this.replaySpool();
    } catch {
      /* 已在 flush / replaySpool 里记日志，下次再试 */
    }
  }

  /** 同步写：失败时抛 AuditWriteError */
  async writeSync(event: AuditEvent): Promise<AuditRow> {
    const rows = await this.commit([event]);
    return rows[0]!;
  }

  /** 异步批量写 */
  enqueue(event: AuditEvent) {
    this.buffer.push(event);
    if (this.buffer.length > this.maxBuffered && this.options.spool) {
      this.spill();
    } else if (this.buffer.length > this.maxBuffered) {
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

  /**
   * 把缓冲刷到存储；失败时事件放回缓冲最前面。
   * 多次调用串行执行（同一时刻只有一批在途），失败放回时才能保持事件顺序。
   */
  flush(): Promise<void> {
    const next = this.flushChain.catch(() => {}).then(() => this.drain());
    this.flushChain = next;
    return next;
  }

  private async drain(): Promise<void> {
    while (this.buffer.length) {
      const batch = this.buffer.splice(0, this.batchSize);
      try {
        await this.commit(batch);
      } catch (err) {
        this.buffer.unshift(...batch);
        this.options.logger?.warn('audit_flush_failed', { error: String(err), pending: this.buffer.length });
        if (this.options.spool && this.buffer.length >= this.options.spool.spillAt) this.spill();
        throw err;
      }
    }
  }

  /** 磁盘缓冲里还有多少个文件 */
  spoolFiles(): string[] {
    const sp = this.options.spool;
    if (!sp) return [];
    const prefix = `${encodeURIComponent(this.options.writer)}.`;
    try {
      return readdirSync(sp.dir)
        .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
        .sort();
    } catch {
      return [];
    }
  }

  /** 把内存缓冲整体写到磁盘（还没进哈希链，补写时再链接） */
  private spill() {
    const sp = this.options.spool!;
    if (!this.buffer.length) return;
    const events = this.buffer.splice(0, this.buffer.length);
    try {
      mkdirSync(sp.dir, { recursive: true, mode: 0o700 });
      const name = `${encodeURIComponent(this.options.writer)}.${String(Date.now()).padStart(15, '0')}.${String(this.spillSeq++).padStart(6, '0')}.jsonl`;
      writeFileSync(join(sp.dir, name), events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
      this.options.logger?.warn('audit_spilled_to_disk', { events: events.length, file: name });
    } catch (err) {
      this.buffer.unshift(...events);
      this.options.logger?.error('audit_spill_failed', { error: String(err), pending: this.buffer.length });
    }
  }

  /** 按文件名顺序补写磁盘缓冲；补写一部分后失败时，把剩下的写回同一个文件 */
  async replaySpool(): Promise<void> {
    const sp = this.options.spool;
    if (!sp || this.replaying) return;
    this.replaying = true;
    try {
      for (const name of this.spoolFiles()) {
        const path = join(sp.dir, name);
        const events = readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as AuditEvent);
        let done = 0;
        try {
          while (done < events.length) {
            const batch = events.slice(done, done + this.batchSize);
            await this.commit(batch);
            done += batch.length;
          }
          unlinkSync(path);
          this.options.logger?.info('audit_spool_replayed', { events: events.length, file: name });
        } catch (err) {
          if (done > 0) writeFileSync(path, events.slice(done).map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
          this.options.logger?.warn('audit_spool_replay_failed', { error: String(err), remaining: events.length - done, file: name });
          throw err;
        }
      }
    } finally {
      this.replaying = false;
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
