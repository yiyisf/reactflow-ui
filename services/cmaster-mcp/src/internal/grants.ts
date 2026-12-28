import type { AuditReader, ActivityRow } from '../audit/reader.js';
import type { AuditWriter } from '../audit/writer.js';
import type { AuditEvent } from '../audit/types.js';
import type { RevocationChecker } from '../auth/revocation.js';
import type { Logger } from '../log.js';
import { type CmasterClientMeta, isClientIdUrl, livePreviousSecrets, registrationOf } from '../oauth/clients.js';
import type { ListedRecord, OidcStore } from '../oauth/store.js';
import { SYSTEM_ACCOUNT_MODEL, accountOfClientId, isSystemClientId, systemClientId } from '../system/account.js';
import { grantsRevoked } from '../telemetry.js';

/**
 * 授权管理（设计 4.5、7.4、12.3）。返回的字段与 SDK 的 AgentGrantProvider 契约一致（src/exposure/types.ts），
 * 宿主经治理服务转发即可直接使用。
 */
export type Registration = 'registered' | 'cimd' | 'dcr' | 'system';

export interface AgentClientRef {
  id: string;
  name: string;
  registration: Registration;
  shared: boolean;
}

export interface AgentGrant {
  grantId: string;
  client: AgentClientRef;
  scopes: string[];
  createdAt: string;
  lastUsedAt?: string;
  expiresAt: string;
}

export interface AdminAgentGrant extends AgentGrant {
  user: { id: string; name: string };
}

export interface AgentActivity {
  at: string;
  tool: string;
  capabilityId?: string;
  workflowId?: string;
  outcome: 'success' | 'denied' | 'failed';
  reason?: string;
  untrustedRequester?: string;
}

export interface AgentClient extends AgentClientRef {
  owner?: { id: string; name: string };
  platform?: string;
  /** 只有预注册客户端返回 */
  redirectUris?: string[];
  /** 当前密钥的到期时间；到期前要轮换，否则平台无法换取与刷新令牌 */
  secretExpiresAt?: string;
  /** 轮换后旧密钥最晚到什么时候还能用 */
  previousSecretValidUntil?: string;
  status: 'active' | 'disabled';
  grantCount: number;
  createdAt: string;
  lastUsedAt?: string;
}

export type RevokeReason = 'resignation' | 'transfer' | 'kill_switch' | 'other';

export class GrantServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'not_found' | 'forbidden' | 'invalid_request',
    message: string,
  ) {
    super(message);
    this.name = 'GrantServiceError';
  }
}

export interface GrantServiceOptions {
  store: OidcStore;
  reader: AuditReader;
  audit: AuditWriter;
  revocation: RevocationChecker;
  resourceUrl: string;
  logger: Logger;
  /** 短时间大量吊销告警（设计 3.4.2）：窗口内吊销的授权数超过阈值时记错误日志 */
  massRevocation?: { windowMs: number; threshold: number };
  now?: () => number;
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();
const PAGE = 50;

export class GrantService {
  private recentRevocations: Array<{ at: number; n: number }> = [];

  constructor(private readonly o: GrantServiceOptions) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  // ------------------------------------------------------------------ 用户自己的授权

  async listMyGrants(userId: string): Promise<AgentGrant[]> {
    const grants = await this.o.store.listGrantsByAccount(userId);
    const listed: ListedRecord[] = grants.map((g) => ({ key: g.grantId, payload: g.payload, expiresAt: g.expiresAt, createdAt: Number(g.payload.iat ?? 0) }));
    return this.toAgentGrants(listed);
  }

  async revokeMine(userId: string, grantId: string): Promise<void> {
    const grant = await this.findGrant(grantId);
    if (!grant || grant.accountId !== userId) throw new GrantServiceError(404, 'not_found', '授权不存在，或者不属于你。');
    await this.destroyGrant(grantId, { actor: userId, principalId: userId, clientId: grant.clientId, eventType: 'grant_revoked_by_user', reason: 'user' });
  }

  async activity(viewer: { userId: string; admin: boolean }, grantId: string, cursor?: string): Promise<{ items: AgentActivity[]; nextCursor?: string }> {
    if (!viewer.admin) {
      // 已撤销的授权也可能要查历史：授权记录不在时只有管理员能看
      const grant = await this.findGrant(grantId);
      if (!grant || grant.accountId !== viewer.userId) throw new GrantServiceError(404, 'not_found', '授权不存在，或者不属于你。');
    }
    const page = await this.o.reader.activityByGrant(grantId, { cursor, limit: PAGE });
    return { items: page.items.map(toAgentActivity), nextCursor: page.nextCursor };
  }

  // ------------------------------------------------------------------ 管理员

  async listClients(): Promise<AgentClient[]> {
    const [stored, systems, counts, disabled] = await Promise.all([
      this.o.store.listModel('Client'),
      this.o.store.listModel(SYSTEM_ACCOUNT_MODEL),
      this.o.store.countGrantsByClient(),
      this.o.store.listDisabledClients(),
    ]);
    const byId = new Map<string, AgentClient>();
    for (const c of stored) {
      const p = c.payload as Record<string, unknown> & CmasterClientMeta;
      const id = String(p.client_id ?? c.key);
      const registration = registrationOf({ client_id: id, cmaster_registration: p.cmaster_registration });
      const previous = livePreviousSecrets(p.cmaster_previous_secrets).map((s) => s.expires_at);
      byId.set(id, {
        id,
        name: String(p.client_name ?? id),
        registration,
        shared: p.cmaster_shared === true,
        owner: p.cmaster_owner,
        platform: p.cmaster_platform,
        ...(registration === 'registered' ? { redirectUris: p.redirect_uris as string[] } : {}),
        ...(p.client_secret_expires_at ? { secretExpiresAt: iso(Number(p.client_secret_expires_at)) } : {}),
        ...(previous.length ? { previousSecretValidUntil: iso(Math.max(...previous)) } : {}),
        status: disabled.has(id) ? 'disabled' : 'active',
        grantCount: counts.get(id) ?? 0,
        createdAt: iso(Number(p.client_id_issued_at ?? c.createdAt)),
      });
    }
    // 业务系统：调用过一次就会出现；没有授权记录，停用用同一个接口
    const systemAt = new Map(systems.map((s) => [systemClientId(String(s.payload.account)), s.createdAt]));
    for (const id of disabled.keys()) if (isSystemClientId(id) && !systemAt.has(id)) systemAt.set(id, disabled.get(id)!.at);
    for (const [id, at] of systemAt) {
      byId.set(id, {
        id,
        name: accountOfClientId(id),
        registration: 'system',
        shared: false,
        status: disabled.has(id) ? 'disabled' : 'active',
        grantCount: 0,
        createdAt: iso(at),
      });
    }
    // CIMD 客户端不入库：有授权或被停用过的也列出来
    for (const id of new Set([...counts.keys(), ...disabled.keys()])) {
      if (byId.has(id)) continue;
      byId.set(id, {
        id,
        name: isClientIdUrl(id) ? new URL(id).hostname : id,
        registration: isClientIdUrl(id) ? 'cimd' : 'registered',
        shared: false,
        status: disabled.has(id) ? 'disabled' : 'active',
        grantCount: counts.get(id) ?? 0,
        createdAt: iso(disabled.get(id)?.at ?? 0),
      });
    }
    const clients = [...byId.values()];
    const lastUsed = await this.o.reader.lastUsedByClients(clients.map((c) => c.id));
    for (const c of clients) {
      const at = lastUsed.get(c.id);
      if (at) c.lastUsedAt = at;
    }
    return clients.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  /** 停用客户端并吊销其名下全部授权（设计 7.4 客户端急停、4.5 管理员停用） */
  async disableClient(clientId: string, actor: string, reason: string): Promise<{ revokedGrants: number }> {
    await this.o.store.setClientDisabled(clientId, { by: actor, reason });
    this.o.revocation.forget((s) => s.clientId === clientId);
    const grantIds = await this.o.store.listGrantIdsByClient(clientId);
    for (const id of grantIds) await this.removeGrant(id);
    await this.record({ category: 'admin', eventType: 'client_disabled', clientId, decision: 'n/a', outcome: 'success', detail: { actor, reason, revokedGrants: grantIds.length } });
    return { revokedGrants: grantIds.length };
  }

  /** 重新启用客户端；已吊销的授权不恢复，用户需要重新授权 */
  async enableClient(clientId: string, actor: string, reason: string): Promise<void> {
    await this.o.store.setClientDisabled(clientId, null);
    await this.record({ category: 'admin', eventType: 'client_enabled', clientId, decision: 'n/a', outcome: 'success', detail: { actor, reason } });
  }

  async listGrants(filter: { clientId?: string; userId?: string }, cursor?: string): Promise<{ items: AdminAgentGrant[]; nextCursor?: string }> {
    const page = await this.o.store.listGrants({ clientId: filter.clientId, accountId: filter.userId }, { cursor, limit: PAGE });
    const grants = await this.toAgentGrants(page.items);
    const items: AdminAgentGrant[] = [];
    for (let i = 0; i < grants.length; i++) {
      const userId = String(page.items[i]!.payload.accountId);
      items.push({ ...grants[i]!, user: { id: userId, name: await this.displayName(userId) } });
    }
    return { items, nextCursor: page.nextCursor };
  }

  async revokeAsAdmin(grantId: string, actor: string, reason: string): Promise<void> {
    const grant = await this.findGrant(grantId);
    if (!grant) throw new GrantServiceError(404, 'not_found', '授权不存在或已撤销。');
    await this.destroyGrant(grantId, { actor, principalId: grant.accountId, clientId: grant.clientId, eventType: 'grant_revoked_by_admin', reason });
  }

  // ------------------------------------------------------------------ 离职 / 调岗清理（设计 12.3.2 第 3 项）

  /**
   * 吊销某个用户的全部授权与刷新令牌，并记录吊销时刻（之前签发的访问令牌立即失效）。幂等：重复调用结果一致。
   */
  async revokeByUser(userId: string, reason: RevokeReason, meta: { requestId?: string; caller?: string }): Promise<{ revokedGrants: number }> {
    const at = Math.floor(this.now() / 1000);
    await this.o.store.setUserRevokedAt(userId, at, reason);
    this.o.revocation.forget((s) => s.userId === userId);
    const grants = await this.o.store.listGrantsByAccount(userId);
    for (const g of grants) await this.removeGrant(g.grantId);
    await this.record({
      category: 'admin',
      eventType: 'grants_revoked_by_user',
      principalId: userId,
      requestId: meta.requestId,
      decision: 'n/a',
      reasonCode: reason,
      outcome: 'success',
      detail: { caller: meta.caller, revokedGrants: grants.length },
    });
    this.watchMassRevocation(grants.length);
    return { revokedGrants: grants.length };
  }

  // ------------------------------------------------------------------ 内部

  private watchMassRevocation(n: number) {
    const cfg = this.o.massRevocation ?? { windowMs: 10 * 60_000, threshold: 200 };
    const now = this.now();
    this.recentRevocations = this.recentRevocations.filter((r) => now - r.at <= cfg.windowMs);
    this.recentRevocations.push({ at: now, n });
    const total = this.recentRevocations.reduce((s, r) => s + r.n, 0);
    if (total > cfg.threshold) {
      this.o.logger.error('mass_revocation_alert', { windowMs: cfg.windowMs, revokedGrants: total, threshold: cfg.threshold });
    }
  }

  private async findGrant(grantId: string): Promise<{ accountId: string; clientId: string } | undefined> {
    const rec = await this.o.store.find('Grant', grantId);
    if (!rec) return undefined;
    return { accountId: String(rec.payload.accountId), clientId: String(rec.payload.clientId) };
  }

  /** 删除授权记录与其下全部令牌、授权码；清掉本实例的吊销缓存 */
  private async removeGrant(grantId: string) {
    await this.o.store.revokeByGrantId(grantId);
    await this.o.store.destroy('Grant', grantId);
    this.o.revocation.forget((s) => s.grantId === grantId);
    grantsRevoked.add(1, { reason: 'management' });
  }

  private async destroyGrant(grantId: string, e: { actor: string; principalId: string; clientId: string; eventType: string; reason: string }) {
    await this.removeGrant(grantId);
    await this.record({
      category: e.eventType === 'grant_revoked_by_admin' ? 'admin' : 'auth',
      eventType: e.eventType,
      principalId: e.principalId,
      clientId: e.clientId,
      grantId,
      decision: 'n/a',
      outcome: 'success',
      detail: { actor: e.actor, reason: e.reason },
    });
  }

  /** 吊销只会减少权限：审计同步写失败时不阻止吊销，转入批量写重试 */
  private async record(event: AuditEvent) {
    try {
      await this.o.audit.writeSync(event);
    } catch (err) {
      this.o.logger.error('admin_audit_write_failed', { eventType: event.eventType, error: String(err) });
      this.o.audit.enqueue(event);
    }
  }

  private async displayName(userId: string): Promise<string> {
    const rec = await this.o.store.find('UserDisplay', userId);
    return typeof rec?.payload.name === 'string' ? rec.payload.name : userId;
  }

  private async toAgentGrants(rows: ListedRecord[]): Promise<AgentGrant[]> {
    const clientCache = new Map<string, AgentClientRef>();
    const lastUsed = await this.o.reader.lastUsedByGrants(rows.map((r) => r.key));
    const out: AgentGrant[] = [];
    for (const r of rows) {
      const clientId = String(r.payload.clientId);
      let client = clientCache.get(clientId);
      if (!client) {
        client = await this.clientRef(clientId);
        clientCache.set(clientId, client);
      }
      const resources = (r.payload.resources ?? {}) as Record<string, string>;
      const g: AgentGrant = {
        grantId: r.key,
        client,
        scopes: String(resources[this.o.resourceUrl] ?? '').split(' ').filter(Boolean),
        createdAt: iso(Number(r.payload.iat ?? r.createdAt)),
        expiresAt: r.expiresAt ? iso(r.expiresAt) : iso(Number(r.payload.exp ?? 0)),
      };
      const at = lastUsed.get(r.key);
      if (at) g.lastUsedAt = at;
      out.push(g);
    }
    return out;
  }

  private async clientRef(clientId: string): Promise<AgentClientRef> {
    const rec = await this.o.store.find('Client', clientId);
    const p = (rec?.payload ?? {}) as Record<string, unknown> & CmasterClientMeta;
    return {
      id: clientId,
      name: typeof p.client_name === 'string' ? p.client_name : isClientIdUrl(clientId) ? new URL(clientId).hostname : clientId,
      registration: registrationOf({ client_id: clientId, cmaster_registration: p.cmaster_registration }),
      shared: p.cmaster_shared === true,
    };
  }
}

function toAgentActivity(r: ActivityRow): AgentActivity {
  const untrusted = (r.detail?.untrusted ?? undefined) as { requester?: unknown } | undefined;
  return {
    at: r.at,
    tool: r.tool ?? '',
    ...(r.capabilityId ? { capabilityId: r.capabilityId } : {}),
    ...(r.workflowId ? { workflowId: r.workflowId } : {}),
    outcome: r.outcome === 'success' ? 'success' : r.decision === 'deny' ? 'denied' : 'failed',
    ...(r.reasonCode ? { reason: r.reasonCode } : {}),
    ...(typeof untrusted?.requester === 'string' ? { untrustedRequester: untrusted.requester } : {}),
  };
}
