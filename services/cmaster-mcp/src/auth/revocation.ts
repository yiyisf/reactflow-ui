/**
 * 吊销检查（设计 4.3）：用户、授权记录、客户端三个维度。
 * 写操作每次都查存储；只读按 60 秒缓存。存储不可用时写操作拒绝，只读用缓存结果、没有缓存也拒绝。
 *
 * 批次 2 由授权服务器的 PG 存储实现 RevocationStore；批次 1 用内存实现。
 */
export interface RevocationSubject {
  userId: string;
  grantId: string;
  clientId: string;
  /** 访问令牌的 iat（秒）。用户维度按时间吊销：吊销时刻之前签发的令牌失效，之后重新授权的不受影响 */
  issuedAt: number;
}

export interface RevocationStore {
  /** 返回被吊销的维度；都没有被吊销时返回 null */
  check(subject: RevocationSubject): Promise<'user' | 'grant' | 'client' | null>;
}

export class RevocationUnavailableError extends Error {
  constructor(cause: unknown) {
    super('吊销状态查询失败', { cause });
    this.name = 'RevocationUnavailableError';
  }
}

export class RevocationChecker {
  private cache = new Map<string, { at: number; result: 'user' | 'grant' | 'client' | null }>();

  constructor(
    private readonly store: RevocationStore,
    private readonly options: { readCacheMs: number; now?: () => number; maxEntries?: number } = { readCacheMs: 60_000 },
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  async check(subject: RevocationSubject, write: boolean): Promise<'user' | 'grant' | 'client' | null> {
    const key = `${subject.userId}|${subject.grantId}|${subject.clientId}|${subject.issuedAt}`;
    const cached = this.cache.get(key);
    if (!write && cached && this.now() - cached.at <= this.options.readCacheMs) return cached.result;
    let result: 'user' | 'grant' | 'client' | null;
    try {
      result = await this.store.check(subject);
    } catch (err) {
      // 只读：存储暂时不可用时用上一次的结果（哪怕已过期）；没有结果或是写操作就拒绝
      if (!write && cached) return cached.result;
      throw new RevocationUnavailableError(err);
    }
    if (this.cache.size >= (this.options.maxEntries ?? 10_000)) this.cache.clear();
    this.cache.set(key, { at: this.now(), result });
    return result;
  }

  /** 本实例吊销后立即清掉缓存（其他实例最多延迟 readCacheMs） */
  forget(predicate: (subject: RevocationSubject) => boolean) {
    for (const key of this.cache.keys()) {
      const [userId, grantId, clientId, iat] = key.split('|');
      if (predicate({ userId: userId!, grantId: grantId!, clientId: clientId!, issuedAt: Number(iat) })) this.cache.delete(key);
    }
  }
}

export class MemoryRevocationStore implements RevocationStore {
  /** userId → 吊销时刻（秒） */
  readonly users = new Map<string, number>();
  readonly grants = new Set<string>();
  readonly clients = new Set<string>();
  unavailable = false;

  async check(s: RevocationSubject) {
    if (this.unavailable) throw new Error('模拟：吊销存储不可用');
    const userRevokedAt = this.users.get(s.userId);
    if (userRevokedAt !== undefined && s.issuedAt <= userRevokedAt) return 'user' as const;
    if (this.grants.has(s.grantId)) return 'grant' as const;
    if (this.clients.has(s.clientId)) return 'client' as const;
    return null;
  }
}
