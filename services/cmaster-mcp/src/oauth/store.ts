import { isDeepStrictEqual } from 'node:util';

/**
 * 授权服务器的数据存储（设计 12.1「授权数据存储」，PG schema public，表名以 t_orch_mcp_ 开头）。
 *
 * oidc-provider 的各类模型（Client、Grant、Interaction、Session、AuthorizationCode、RefreshToken……）
 * 统一存成一行一个 JSON 载荷；另有客户端停用表与用户吊销表（急停与离职 / 调岗清理用，批次 3 提供写接口）。
 */
export interface StoredRecord {
  payload: Record<string, unknown>;
  /** 秒级 epoch；null 表示不过期 */
  expiresAt: number | null;
  consumedAt: number | null;
}

export interface UpsertIndexes {
  grantId?: string;
  uid?: string;
  userCode?: string;
  accountId?: string;
  clientId?: string;
}

export interface ListedRecord {
  key: string;
  payload: Record<string, unknown>;
  expiresAt: number | null;
  /** 秒级 epoch */
  createdAt: number;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

/** 游标：按（创建时间, ID）排序的键集分页 */
export function encodeCursor(createdAt: number, key: string): string {
  return Buffer.from(JSON.stringify([createdAt, key])).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): [number, string] | undefined {
  if (!cursor) return undefined;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'string') return [v[0], v[1]];
  } catch {
    /* 无效游标按第一页处理 */
  }
  return undefined;
}

export class AlreadyConsumedError extends Error {
  constructor() {
    super('already consumed');
    this.name = 'AlreadyConsumedError';
  }
}

export interface OidcStore {
  upsert(model: string, key: string, payload: Record<string, unknown>, expiresAt: number | null, idx: UpsertIndexes): Promise<void>;
  /** 只在不存在时写入；已存在时返回 false，不覆盖 */
  insert(model: string, key: string, payload: Record<string, unknown>, idx: Pick<UpsertIndexes, 'clientId'>): Promise<boolean>;
  /** 载荷与 expected 相同时才替换（防止并发修改互相覆盖）；已被别人改过或不存在时返回 false */
  replace(model: string, key: string, expected: Record<string, unknown>, payload: Record<string, unknown>): Promise<boolean>;
  find(model: string, key: string): Promise<StoredRecord | undefined>;
  findBy(model: string, field: 'uid' | 'userCode', value: string): Promise<{ key: string; record: StoredRecord } | undefined>;
  /** 原子地标记为已消费；已消费过时抛 AlreadyConsumedError（防并发重放） */
  consume(model: string, key: string, at: number): Promise<void>;
  destroy(model: string, key: string): Promise<void>;
  /** 删除某条授权（grant）下的全部令牌与授权码 */
  revokeByGrantId(grantId: string): Promise<void>;
  /** 某个用户的全部授权（未过期） */
  listGrantsByAccount(accountId: string): Promise<Array<{ grantId: string; payload: Record<string, unknown>; expiresAt: number | null }>>;
  /** 某个客户端名下的授权 ID */
  listGrantIdsByClient(clientId: string): Promise<string[]>;
  /** 某个模型的记录数（未过期），用于 DCR 全局上限 */
  count(model: string, filter?: { registration?: string }): Promise<number>;

  /** 某个模型的全部记录（未过期），用于管理员的客户端列表 */
  listModel(model: string): Promise<ListedRecord[]>;
  /** 授权记录分页查询（管理员视图），按创建时间升序 */
  listGrants(filter: { clientId?: string; accountId?: string }, page: { cursor?: string; limit: number }): Promise<Page<ListedRecord>>;
  /** 每个客户端名下的有效授权数 */
  countGrantsByClient(): Promise<Map<string, number>>;
  /** 全部停用的客户端 */
  listDisabledClients(): Promise<Map<string, { at: number; reason: string }>>;

  /** 客户端停用（急停 / 管理员停用）；对预注册、CIMD、DCR 客户端都适用 */
  getClientDisabled(clientId: string): Promise<{ at: number; reason: string } | null>;
  setClientDisabled(clientId: string, disabled: { by: string; reason: string } | null): Promise<void>;
  /** 用户维度吊销：这个时刻（秒）之前签发的令牌失效 */
  getUserRevokedAt(userId: string): Promise<number | null>;
  setUserRevokedAt(userId: string, at: number, reason: string): Promise<void>;
}

const now = () => Math.floor(Date.now() / 1000);

/** 内存实现：开发与测试用 */
export class MemoryOidcStore implements OidcStore {
  private rows = new Map<string, StoredRecord & { idx: UpsertIndexes; model: string; key: string; createdAt: number }>();
  private disabled = new Map<string, { at: number; reason: string }>();
  private userRevoked = new Map<string, number>();
  unavailable = false;
  /** 测试可替换时钟，便于构造不同的创建时间 */
  clock: () => number = now;

  private k(model: string, key: string) {
    return `${model}\u0000${key}`;
  }

  private live(r: StoredRecord) {
    return r.expiresAt === null || r.expiresAt > now();
  }

  private check() {
    if (this.unavailable) throw new Error('模拟：授权存储不可用');
  }

  /** 测试用：遍历全部原始记录（断言库里没有明文令牌） */
  dump() {
    return [...this.rows.values()];
  }

  async upsert(model: string, key: string, payload: Record<string, unknown>, expiresAt: number | null, idx: UpsertIndexes) {
    this.check();
    const prev = this.rows.get(this.k(model, key));
    this.rows.set(this.k(model, key), { model, key, payload: structuredClone(payload), expiresAt, consumedAt: prev?.consumedAt ?? null, idx, createdAt: prev?.createdAt ?? this.clock() });
  }

  async insert(model: string, key: string, payload: Record<string, unknown>, idx: Pick<UpsertIndexes, 'clientId'>) {
    this.check();
    if (this.rows.has(this.k(model, key))) return false;
    await this.upsert(model, key, payload, null, idx);
    return true;
  }

  async replace(model: string, key: string, expected: Record<string, unknown>, payload: Record<string, unknown>) {
    this.check();
    const r = this.rows.get(this.k(model, key));
    if (!r || !isDeepStrictEqual(r.payload, expected)) return false;
    r.payload = structuredClone(payload);
    return true;
  }

  async find(model: string, key: string) {
    this.check();
    const r = this.rows.get(this.k(model, key));
    if (!r || !this.live(r)) return undefined;
    return { payload: structuredClone(r.payload), expiresAt: r.expiresAt, consumedAt: r.consumedAt };
  }

  async findBy(model: string, field: 'uid' | 'userCode', value: string) {
    this.check();
    for (const r of this.rows.values()) {
      if (r.model === model && r.idx[field] === value && this.live(r)) {
        return { key: r.key, record: { payload: structuredClone(r.payload), expiresAt: r.expiresAt, consumedAt: r.consumedAt } };
      }
    }
    return undefined;
  }

  async consume(model: string, key: string, at: number) {
    this.check();
    const r = this.rows.get(this.k(model, key));
    if (!r || r.consumedAt !== null) throw new AlreadyConsumedError();
    r.consumedAt = at;
  }

  async destroy(model: string, key: string) {
    this.check();
    this.rows.delete(this.k(model, key));
  }

  async revokeByGrantId(grantId: string) {
    this.check();
    for (const [k, r] of this.rows) if (r.idx.grantId === grantId && r.model !== 'Grant') this.rows.delete(k);
  }

  async listGrantsByAccount(accountId: string) {
    this.check();
    return [...this.rows.values()]
      .filter((r) => r.model === 'Grant' && r.idx.accountId === accountId && this.live(r))
      .map((r) => ({ grantId: r.key, payload: structuredClone(r.payload), expiresAt: r.expiresAt }));
  }

  async listGrantIdsByClient(clientId: string) {
    this.check();
    return [...this.rows.values()].filter((r) => r.model === 'Grant' && r.idx.clientId === clientId && this.live(r)).map((r) => r.key);
  }

  async count(model: string, filter?: { registration?: string }) {
    this.check();
    return [...this.rows.values()].filter(
      (r) => r.model === model && this.live(r) && (!filter?.registration || r.payload.cmaster_registration === filter.registration),
    ).length;
  }

  async listModel(model: string) {
    this.check();
    return [...this.rows.values()]
      .filter((r) => r.model === model && this.live(r))
      .sort((a, b) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((r) => ({ key: r.key, payload: structuredClone(r.payload), expiresAt: r.expiresAt, createdAt: r.createdAt }));
  }

  async listGrants(filter: { clientId?: string; accountId?: string }, page: { cursor?: string; limit: number }) {
    const after = decodeCursor(page.cursor);
    const all = (await this.listModel('Grant')).filter(
      (g) =>
        (!filter.clientId || g.payload.clientId === filter.clientId) &&
        (!filter.accountId || g.payload.accountId === filter.accountId) &&
        (!after || g.createdAt > after[0] || (g.createdAt === after[0] && g.key > after[1])),
    );
    const items = all.slice(0, page.limit);
    const last = items[items.length - 1];
    return { items, nextCursor: all.length > page.limit && last ? encodeCursor(last.createdAt, last.key) : undefined };
  }

  async countGrantsByClient() {
    const m = new Map<string, number>();
    for (const g of await this.listModel('Grant')) {
      const c = String(g.payload.clientId);
      m.set(c, (m.get(c) ?? 0) + 1);
    }
    return m;
  }

  async listDisabledClients() {
    this.check();
    return new Map(this.disabled);
  }

  async getClientDisabled(clientId: string) {
    this.check();
    return this.disabled.get(clientId) ?? null;
  }

  async setClientDisabled(clientId: string, d: { by: string; reason: string } | null) {
    this.check();
    if (d) this.disabled.set(clientId, { at: now(), reason: d.reason });
    else this.disabled.delete(clientId);
  }

  async getUserRevokedAt(userId: string) {
    this.check();
    return this.userRevoked.get(userId) ?? null;
  }

  async setUserRevokedAt(userId: string, at: number, _reason: string) {
    this.check();
    this.userRevoked.set(userId, Math.max(at, this.userRevoked.get(userId) ?? 0));
  }
}
