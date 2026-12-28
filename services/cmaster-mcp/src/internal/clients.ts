import { z } from 'zod';
import type { AuditWriter } from '../audit/writer.js';
import type { AuditEvent } from '../audit/types.js';
import type { Logger } from '../log.js';
import { ALL_SCOPES } from '../auth/scopes.js';
import { ClientConflictError, type RegisteredClient, registerClient, rotateClientSecret, updateClient } from '../oauth/clients.js';
import type { OidcStore } from '../oauth/store.js';

/**
 * 预注册客户端的管理（设计 4.4）：登记、修改、轮换密钥。管理员经治理服务调用，不需要在服务器上执行脚本。
 * 密钥只在响应里返回一次，库里只存摘要，审计与日志都不含密钥。
 */
const text = (label: string, max: number) => z.string({ error: `请填写${label}` }).trim().min(1, `请填写${label}`).max(max, `${label}不能超过 ${max} 个字符`);
const reason = text('原因', 500);
const owner = z.object({ id: text('负责人 ID', 128), name: text('负责人姓名', 100) }, { error: '请填写负责人（id 与 name）' });
const redirectUris = z.array(z.string().max(500), { error: '请填写回调地址' }).min(1, '至少登记一个回调地址').max(10, '回调地址不能超过 10 个');

export const RegisterClientBody = z
  .strictObject({
    clientId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/, 'clientId 是 3–64 个字母、数字、点、下划线或连字符，以字母或数字开头').optional(),
    name: text('客户端名称', 100),
    kind: z.enum(['confidential', 'public'], { error: 'kind 必须是 confidential（服务端平台）或 public（本地工具）' }),
    redirectUris,
    scopes: z.array(z.enum(ALL_SCOPES as unknown as [string, ...string[]], { error: '未知的授权范围' })).min(1, '至少选择一个授权范围').optional(),
    shared: z.boolean().optional(),
    owner: owner.optional(),
    platform: text('平台名称', 100).optional(),
    reason,
  })
  .refine((b) => b.kind === 'public' || b.owner, { error: '服务端平台必须填写负责人' })
  .refine((b) => !b.shared || b.kind === 'confidential', { error: '共享客户端（团队数字人）必须是服务端平台' });

export const UpdateClientBody = z
  .strictObject({
    name: text('客户端名称', 100).optional(),
    redirectUris: redirectUris.optional(),
    owner: owner.optional(),
    platform: text('平台名称', 100).optional(),
    reason,
  })
  .refine((b) => b.name || b.redirectUris || b.owner || b.platform, { error: '没有要修改的内容' });

export const RotateSecretBody = z.strictObject({
  /** 旧密钥继续有效的天数；0 表示全部旧密钥立即失效（密钥泄露时用） */
  overlapDays: z.number({ error: 'overlapDays 必须是 0–30 的整数' }).int('overlapDays 必须是 0–30 的整数').min(0, 'overlapDays 必须是 0–30 的整数').max(30, 'overlapDays 必须是 0–30 的整数').default(7),
  reason,
});

/** 与 SDK 的 AgentClientCredentials 一致 */
export interface ClientCredentials {
  clientId: string;
  clientSecret?: string;
  clientSecretExpiresAt?: string;
  previousSecretValidUntil?: string;
}

export class ClientAdminService {
  constructor(private readonly o: { store: OidcStore; audit: AuditWriter; logger: Logger }) {}

  async register(actor: string, body: z.infer<typeof RegisterClientBody>): Promise<ClientCredentials> {
    const { reason, ...input } = body;
    if (input.clientId && (await this.o.store.find('Client', input.clientId))) throw new ClientConflictError(`客户端 ${input.clientId} 已经登记过。要换密钥请轮换，要改信息请修改。`);
    const detail = { actor, reason, name: input.name, kind: input.kind, redirectUris: input.redirectUris, scopes: input.scopes, shared: input.shared === true, owner: input.owner, platform: input.platform };
    return this.audited('client_registered', input.clientId, detail, async () => toCredentials(await registerClient(this.o.store, input)));
  }

  async update(actor: string, clientId: string, body: z.infer<typeof UpdateClientBody>): Promise<void> {
    const { reason, ...patch } = body;
    await this.audited('client_updated', clientId, { actor, reason, patch }, () => updateClient(this.o.store, clientId, patch));
  }

  async rotate(actor: string, clientId: string, body: z.infer<typeof RotateSecretBody>): Promise<ClientCredentials> {
    return this.audited('client_secret_rotated', clientId, { actor, reason: body.reason, overlapDays: body.overlapDays }, async () =>
      toCredentials(await rotateClientSecret(this.o.store, clientId, { overlapDays: body.overlapDays })),
    );
  }

  /** 先同步写审计，写不进去就不执行；完成后再记结果 */
  private async audited<T>(eventType: string, clientId: string | undefined, detail: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
    const event = (outcome: string, id = clientId): AuditEvent => ({ category: 'admin', eventType, clientId: id, decision: 'n/a', outcome, detail });
    await this.o.audit.writeSync(event('started'));
    try {
      const result = await run();
      await this.record(event('success', clientId ?? (result as { clientId?: string } | undefined)?.clientId));
      return result;
    } catch (err) {
      await this.record(event('error'));
      throw err;
    }
  }

  private async record(event: AuditEvent) {
    try {
      await this.o.audit.writeSync(event);
    } catch (err) {
      this.o.logger.error('admin_audit_write_failed', { eventType: event.eventType, error: String(err) });
      this.o.audit.enqueue(event);
    }
  }
}

const iso = (sec: number | undefined) => (sec === undefined ? undefined : new Date(sec * 1000).toISOString());

function toCredentials(c: RegisteredClient): ClientCredentials {
  return {
    clientId: c.clientId,
    clientSecret: c.clientSecret,
    clientSecretExpiresAt: iso(c.clientSecretExpiresAt),
    previousSecretValidUntil: iso(c.previousSecretValidUntil),
  };
}
