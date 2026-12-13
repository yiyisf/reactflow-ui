import { createHash } from 'node:crypto';
import type { Adapter, AdapterPayload } from 'oidc-provider';
import type { OidcStore } from './store.js';

/**
 * oidc-provider 的存储适配器，落到 OidcStore（PG 或内存）。
 *
 * 令牌类模型（授权码、刷新令牌、访问令牌、注册访问令牌）的 id 就是令牌本身：库里只存它的 SHA-256 摘要作为主键，
 * 载荷里去掉 jti，读出时再补回（设计 3.4.4（3）「PG 里只存 SHA-256 摘要」）。
 */
const HASHED_MODELS = new Set(['AuthorizationCode', 'RefreshToken', 'AccessToken', 'RegistrationAccessToken', 'InitialAccessToken', 'ClientCredentials', 'DeviceCode', 'PushedAuthorizationRequest', 'BackchannelAuthenticationRequest']);

export function tokenKey(model: string, id: string): string {
  return HASHED_MODELS.has(model) ? `sha256:${createHash('sha256').update(id).digest('hex')}` : id;
}

const epoch = () => Math.floor(Date.now() / 1000);

export interface AdapterHooks {
  /** Client 模型读出后过滤：停用的客户端视为不存在 */
  filterClient?: (id: string, payload: AdapterPayload) => Promise<AdapterPayload | undefined>;
}

export function createAdapterFactory(store: OidcStore, hooks: AdapterHooks = {}) {
  return (model: string): Adapter => {
    const hashed = HASHED_MODELS.has(model);
    const restore = (id: string, payload: Record<string, unknown>, consumedAt: number | null): AdapterPayload => {
      const out = { ...payload } as AdapterPayload;
      if (hashed) out.jti = id;
      if (consumedAt !== null) out.consumed = consumedAt;
      return out;
    };

    return {
      async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
        const stored: Record<string, unknown> = { ...payload };
        if (hashed) delete stored.jti;
        delete stored.consumed;
        await store.upsert(model, tokenKey(model, id), stored, typeof expiresIn === 'number' ? epoch() + expiresIn : null, {
          grantId: typeof payload.grantId === 'string' ? payload.grantId : undefined,
          uid: typeof payload.uid === 'string' ? payload.uid : undefined,
          userCode: typeof payload.userCode === 'string' ? payload.userCode : undefined,
          accountId: typeof payload.accountId === 'string' ? payload.accountId : undefined,
          clientId: typeof payload.clientId === 'string' ? payload.clientId : model === 'Client' ? id : undefined,
        });
      },
      async find(id: string) {
        const rec = await store.find(model, tokenKey(model, id));
        if (!rec) return undefined;
        const payload = restore(id, rec.payload, rec.consumedAt);
        if (model === 'Client' && hooks.filterClient) return hooks.filterClient(id, payload);
        return payload;
      },
      async findByUserCode(userCode: string) {
        const r = await store.findBy(model, 'userCode', userCode);
        return r ? (r.record.payload as AdapterPayload) : undefined;
      },
      async findByUid(uid: string) {
        const r = await store.findBy(model, 'uid', uid);
        // findByUid 只用于 Session（不是令牌类模型），载荷里有 jti
        return r ? restore(String(r.record.payload.jti ?? r.key), r.record.payload, r.record.consumedAt) : undefined;
      },
      async consume(id: string) {
        await store.consume(model, tokenKey(model, id), epoch());
      },
      async destroy(id: string) {
        await store.destroy(model, tokenKey(model, id));
      },
      async revokeByGrantId(grantId: string) {
        await store.revokeByGrantId(grantId);
      },
    };
  };
}
