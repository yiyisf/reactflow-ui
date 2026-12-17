import { describe, expect, it } from 'vitest';
import { JobScheduler, type JobDefinition } from '../src/jobs/scheduler.js';
import { MemoryJobStore } from '../src/jobs/store.js';
import type { Logger } from '../src/log.js';

function captureLogger() {
  const lines: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
  const log = (level: string) => (event: string, fields?: Record<string, unknown>) => void lines.push({ level, event, fields });
  const logger: Logger = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  return { logger, lines };
}

function job(name: string, run: JobDefinition['run'], intervalMs = 3_600_000): JobDefinition & { calls: number } {
  const def = {
    name,
    intervalMs,
    retryMs: 300_000,
    leaseMs: 600_000,
    calls: 0,
    async run(state: Record<string, unknown>) {
      def.calls++;
      return run(state);
    },
  };
  return def;
}

describe('内置定时任务调度', () => {
  it('多个实例共享状态时，到期任务只执行一次；到下次周期才再执行', async () => {
    let now = 1_000_000;
    const store = new MemoryJobStore(() => now);
    const j = job('purge_expired', async () => ({ status: 'success', detail: { deleted: 3 } }));
    const { logger, lines } = captureLogger();
    const a = new JobScheduler(store, [j], { instanceId: 'pod-a', logger, now: () => now });
    const b = new JobScheduler(store, [j], { instanceId: 'pod-b', logger, now: () => now });

    await Promise.all([a.tick(), b.tick()]);
    expect(j.calls).toBe(1);
    expect(lines.find((l) => l.event === 'job_completed')?.fields).toMatchObject({ job: 'purge_expired', deleted: 3 });

    now += 1_800_000;
    await b.tick();
    expect(j.calls).toBe(1);
    now += 1_800_000;
    await b.tick();
    expect(j.calls).toBe(2);
    expect(b.secondsSinceCompleted()).toEqual([{ job: 'purge_expired', seconds: 0 }]);
  });

  it('出错时记 job_failed，按重试间隔再执行，不更新最近完成时间', async () => {
    let now = 0;
    const store = new MemoryJobStore(() => now);
    let fail = true;
    const j = job('audit_partitions', async () => {
      if (fail) throw new Error('permission denied for schema public');
      return { status: 'success' };
    });
    const { logger, lines } = captureLogger();
    const s = new JobScheduler(store, [j], { instanceId: 'pod-a', logger, now: () => now });

    await s.tick();
    expect(lines.find((l) => l.event === 'job_failed')?.fields).toMatchObject({ job: 'audit_partitions', error: 'permission denied for schema public' });
    expect(store.rows.get('audit_partitions')).toMatchObject({ lastStatus: 'failed', lastCompletedAt: null, nextDueAt: 300_000 });

    now = 300_000;
    fail = false;
    await s.tick();
    expect(j.calls).toBe(2);
    expect(store.rows.get('audit_partitions')).toMatchObject({ lastStatus: 'success', lastCompletedAt: 300_000 });
    now = 900_000;
    expect(s.secondsSinceCompleted()).toEqual([{ job: 'audit_partitions', seconds: 600 }]);
  });

  it('发现问题（alert）记错误日志、保存新的进度，仍算执行完成', async () => {
    const store = new MemoryJobStore(() => 0);
    const j = job('audit_verify', async (state) => ({
      status: 'alert',
      message: '哈希链有 1 处不一致',
      state: { runs: Number(state.runs ?? 0) + 1 },
    }));
    const { logger, lines } = captureLogger();
    await new JobScheduler(store, [j], { instanceId: 'pod-a', logger, now: () => 0 }).tick();
    expect(lines.find((l) => l.event === 'job_alert')).toMatchObject({ level: 'error', fields: { job: 'audit_verify', message: '哈希链有 1 处不一致' } });
    expect(store.rows.get('audit_verify')).toMatchObject({ lastStatus: 'alert', lastError: '哈希链有 1 处不一致', lastCompletedAt: 0, state: { runs: 1 } });
  });

  it('上一轮没结束时不会重叠执行；状态库不可用时跳过本轮', async () => {
    const store = new MemoryJobStore(() => 0);
    let release!: () => void;
    const j = job('slow', () => new Promise((r) => (release = () => r({ status: 'success' }))));
    const { logger } = captureLogger();
    const s = new JobScheduler(store, [j], { instanceId: 'pod-a', logger, now: () => 0 });
    const first = s.tick();
    const second = s.tick();
    await new Promise((r) => setTimeout(r, 0));
    release();
    await Promise.all([first, second]);
    expect(j.calls).toBe(1);

    const broken = new MemoryJobStore();
    broken.claim = async () => {
      throw new Error('connection refused');
    };
    const { logger: l2, lines } = captureLogger();
    await new JobScheduler(broken, [job('x', async () => ({ status: 'success' }))], { instanceId: 'pod-a', logger: l2 }).tick();
    expect(lines.map((l) => l.event)).toContain('job_claim_failed');
  });
});
