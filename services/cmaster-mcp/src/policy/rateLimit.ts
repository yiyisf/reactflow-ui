/**
 * 调用频率限制（设计 7.3）：每用户每分钟 60 次只读 / 10 次写，每客户端每分钟 600 次。
 *
 * 固定窗口计数，按实例统计：多实例部署时实际上限约为「上限 × 实例数」。
 * 写操作的权威配额与预算在治理服务（每个授权的每日写预算、能力并发），这里只挡突发流量。
 */
export interface RateLimitOptions {
  userReadPerMinute: number;
  userWritePerMinute: number;
  clientPerMinute: number;
  /** 系统账号（一个账号服务很多用户），替代上面三项；不填时与个人用户相同 */
  systemReadPerMinute?: number;
  systemWritePerMinute?: number;
  now?: () => number;
}

export type RateLimitVerdict = { allowed: true } | { allowed: false; scope: 'user' | 'client' | 'system'; retryAfterSeconds: number };

const WINDOW_MS = 60_000;

export class RateLimiter {
  private windowStart = 0;
  private counts = new Map<string, number>();

  constructor(private readonly options: RateLimitOptions) {}

  private tick(): number {
    const now = (this.options.now ?? Date.now)();
    const start = now - (now % WINDOW_MS);
    if (start !== this.windowStart) {
      this.windowStart = start;
      this.counts.clear();
    }
    return now;
  }

  /** 记一次调用；超限时不计数并返回拒绝 */
  hit(userId: string, clientId: string, write: boolean, system = false): RateLimitVerdict {
    const now = this.tick();
    const retryAfterSeconds = Math.max(1, Math.ceil((this.windowStart + WINDOW_MS - now) / 1000));
    if (system) {
      const key = `s:${write ? 'w' : 'r'}:${userId}`;
      const limit = write ? (this.options.systemWritePerMinute ?? this.options.userWritePerMinute) : (this.options.systemReadPerMinute ?? this.options.userReadPerMinute);
      const count = this.counts.get(key) ?? 0;
      if (count >= limit) return { allowed: false, scope: 'system', retryAfterSeconds };
      this.counts.set(key, count + 1);
      return { allowed: true };
    }
    const userKey = `u:${write ? 'w' : 'r'}:${userId}`;
    const clientKey = `c:${clientId}`;
    const userLimit = write ? this.options.userWritePerMinute : this.options.userReadPerMinute;
    const userCount = this.counts.get(userKey) ?? 0;
    const clientCount = this.counts.get(clientKey) ?? 0;
    if (userCount >= userLimit) return { allowed: false, scope: 'user', retryAfterSeconds };
    if (clientCount >= this.options.clientPerMinute) return { allowed: false, scope: 'client', retryAfterSeconds };
    this.counts.set(userKey, userCount + 1);
    this.counts.set(clientKey, clientCount + 1);
    return { allowed: true };
  }
}
