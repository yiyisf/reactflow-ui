import type { CallerContext, GovernanceClient, KillSwitchState } from './types.js';
import type { Logger } from '../log.js';

export type KillSwitchVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'global' | 'client' | 'user' | 'capability' | 'unknown_state' };

/**
 * 急停状态缓存（设计 7.4）：每 5 秒从治理服务拉取。
 *
 * 状态超过 staleAfterMs 没有刷新成功时视为未知：写操作拒绝（失败时关闭），只读放行
 * （治理服务的内部接口对只读也会再判断一次）。
 */
export class KillSwitchCache {
  private state: KillSwitchState | null = null;
  private fetchedAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly governance: GovernanceClient,
    private readonly options: { intervalMs: number; staleAfterMs: number; now?: () => number; logger?: Logger },
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  start() {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.options.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const next = await this.governance.getKillSwitches();
        if (this.state?.version !== next.version) {
          this.options.logger?.info('kill_switch_state', {
            version: next.version,
            global: next.global.active,
            clients: next.clientIds.length,
            users: next.userIds.length,
            capabilities: next.capabilityIds.length,
          });
        }
        this.state = next;
        this.fetchedAt = this.now();
      } catch (err) {
        this.options.logger?.warn('kill_switch_refresh_failed', { error: String(err) });
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** 当前是否可信（拉取成功且未过期） */
  get fresh(): boolean {
    return this.state !== null && this.now() - this.fetchedAt <= this.options.staleAfterMs;
  }

  check(ctx: CallerContext, write: boolean, capabilityId?: string): KillSwitchVerdict {
    if (!this.fresh || !this.state) {
      return write ? { allowed: false, reason: 'unknown_state' } : { allowed: true };
    }
    const s = this.state;
    if (s.global.active && (write || !s.global.keepReadOnly)) return { allowed: false, reason: 'global' };
    if (s.clientIds.includes(ctx.clientId)) return { allowed: false, reason: 'client' };
    if (s.userIds.includes(ctx.userId)) return { allowed: false, reason: 'user' };
    if (capabilityId && write && s.capabilityIds.includes(capabilityId)) return { allowed: false, reason: 'capability' };
    return { allowed: true };
  }
}
