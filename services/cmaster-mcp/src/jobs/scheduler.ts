import type { Logger } from '../log.js';
import { jobRuns } from '../telemetry.js';
import type { JobStatus, JobStore } from './store.js';

/**
 * 内置定时任务（2026-12-17：运维不手工执行脚本，清理、建分区、巡检都由服务自己做）。
 *
 * 每个实例每 tickMs 检查一次：任务到期且没有其他实例持有租约时取得租约并执行，结束后按结果推后下次到期时间。
 * 结果写结构化日志（job_completed / job_alert / job_failed）与指标 cmaster_mcp.job.runs；
 * 指标 cmaster_mcp.job.since_completed 给监控判断「任务是否长时间没有执行」（所有实例都停了也能发现）。
 */
export interface JobOutcome {
  /** alert：执行完成但发现了需要人处理的问题（如审计哈希链不一致） */
  status: Exclude<JobStatus, 'failed'>;
  /** 发现的问题，status 为 alert 时必填 */
  message?: string;
  /** 新的任务进度；不传时保留原值 */
  state?: Record<string, unknown>;
  /** 写进日志的摘要 */
  detail?: Record<string, unknown>;
}

export interface JobDefinition {
  name: string;
  intervalMs: number;
  /** 出错后多久重试 */
  retryMs: number;
  /** 租约时长，应大于任务最长执行时间 */
  leaseMs: number;
  run(state: Record<string, unknown>): Promise<JobOutcome>;
}

export interface JobSchedulerOptions {
  instanceId: string;
  logger: Logger;
  tickMs?: number;
  now?: () => number;
}

export class JobScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly firstSeen = new Map<string, number>();
  private readonly completed = new Map<string, number | null>();

  constructor(
    private readonly store: JobStore,
    private readonly jobs: JobDefinition[],
    private readonly o: JobSchedulerOptions,
  ) {}

  private get now() {
    return (this.o.now ?? Date.now)();
  }

  start() {
    const tickMs = this.o.tickMs ?? 60_000;
    // 启动后稍等再执行第一次，多实例同时启动时错开
    const first = setTimeout(() => void this.tick(), 5_000 + Math.floor(Math.random() * 10_000));
    first.unref();
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** 执行一轮检查；上一轮没结束时跳过 */
  tick(): Promise<void> {
    if (this.running || this.stopped) return this.running ?? Promise.resolve();
    this.running = this.runDue().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** 每个任务距最近一次完成的秒数（从未完成时按本进程第一次看到它起算） */
  secondsSinceCompleted(): Array<{ job: string; seconds: number }> {
    const now = this.now;
    return this.jobs.map((j) => {
      const at = this.completed.get(j.name) ?? this.firstSeen.get(j.name) ?? now;
      return { job: j.name, seconds: Math.max(0, Math.round((now - at) / 1000)) };
    });
  }

  private async runDue() {
    for (const job of this.jobs) {
      if (this.stopped) return;
      if (!this.firstSeen.has(job.name)) this.firstSeen.set(job.name, this.now);
      let claimed: { state: Record<string, unknown> } | null;
      try {
        claimed = await this.store.claim(job.name, this.o.instanceId, job.leaseMs);
      } catch (err) {
        this.o.logger.error('job_claim_failed', { job: job.name, error: String(err) });
        continue;
      }
      if (claimed) await this.execute(job, claimed.state);
    }
    try {
      for (const r of await this.store.list()) this.completed.set(r.jobName, r.lastCompletedAt);
    } catch (err) {
      this.o.logger.warn('job_list_failed', { error: String(err) });
    }
  }

  private async execute(job: JobDefinition, state: Record<string, unknown>) {
    const started = this.now;
    let status: JobStatus;
    let error: string | undefined;
    let outcome: JobOutcome | undefined;
    try {
      outcome = await job.run(state);
      status = outcome.status;
      error = outcome.status === 'alert' ? (outcome.message ?? '发现问题') : undefined;
    } catch (err) {
      status = 'failed';
      error = err instanceof Error ? err.message : String(err);
    }
    const durationMs = this.now - started;
    const fields = { job: job.name, durationMs, ...outcome?.detail };
    if (status === 'success') this.o.logger.info('job_completed', fields);
    else if (status === 'alert') this.o.logger.error('job_alert', { ...fields, message: error });
    else this.o.logger.error('job_failed', { ...fields, error });
    jobRuns.add(1, { job: job.name, status });
    try {
      const kept = await this.store.finish(job.name, this.o.instanceId, {
        status,
        error: error?.slice(0, 2000),
        state: outcome?.state,
        nextDueInMs: status === 'failed' ? job.retryMs : job.intervalMs,
      });
      if (!kept) this.o.logger.warn('job_lease_lost', { job: job.name, note: '执行时间超过租约，结果已丢弃，由接手的实例为准' });
    } catch (err) {
      this.o.logger.error('job_finish_failed', { job: job.name, error: String(err) });
    }
  }
}
