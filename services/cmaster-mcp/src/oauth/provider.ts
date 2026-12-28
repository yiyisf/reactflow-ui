import { randomUUID } from 'node:crypto';
import Provider, { errors, type Configuration, type KoaContextWithOIDC, type JWKS } from 'oidc-provider';
import { ALL_SCOPES } from '../auth/scopes.js';
import type { AuditWriter } from '../audit/writer.js';
import type { AuditEvent } from '../audit/types.js';
import type { Logger } from '../log.js';
import { createAdapterFactory } from './adapter.js';
import {
  CMASTER_CLIENT_PROPERTIES,
  type CmasterClientMeta,
  matchesClientSecret,
  createClientMetadataValidator,
  registrationOf,
} from './clients.js';
import type { OidcStore } from './store.js';
import { renderErrorPage } from '../consent/render.js';
import { grantsRevoked, tokensIssued } from '../telemetry.js';

export interface AuthorizationServerOptions {
  /** https://cmaster-mcp.<内网域名>/oauth */
  issuer: string;
  /** MCP 端点的规范 URI（访问令牌 aud） */
  resourceUrl: string;
  store: OidcStore;
  signingJwks: JWKS;
  cookieKeys: string[];
  /** 受限 DCR（设计 4.4） */
  dcr: { enabled: boolean; maxClients: number; allowedScopes: readonly string[] };
  /** CIMD 可信域名（主机名，精确匹配）；空数组表示不启用 CIMD */
  cimdAllowedHosts: string[];
  /** 客户端没带 resource 参数时是否默认取 /mcp（兼容性开关，默认关闭：设计 4.3 要求必须带） */
  defaultResource: boolean;
  trustProxy: boolean;
  audit: AuditWriter;
  logger: Logger;
  /** 授权记录被吊销时通知（清掉本实例的只读吊销缓存；其他实例最多延迟 60 秒） */
  onGrantRevoked?: (grantId: string) => void;
}

/** 登录时认证服务给出的组织信息（buId、structId），签发访问令牌时写入 cmaster 声明；每次登录刷新 */
export const USER_ORG_MODEL = 'CmasterUserOrg';

export const TTL = {
  /** 访问令牌 5 分钟（设计 4.3） */
  accessToken: 5 * 60,
  authorizationCode: 60,
  /** 授权记录与刷新令牌的绝对期限 30 天 */
  grant: 30 * 24 * 3600,
  /** 刷新令牌连续 7 天不用即失效 */
  refreshIdle: 7 * 24 * 3600,
  interaction: 10 * 60,
  /** 授权服务器自己的登录会话很短：每次授权都经认证服务确认身份 */
  session: 10 * 60,
} as const;

const RESOURCE_SCOPES = ALL_SCOPES.join(' ');

function clientMeta(client: unknown): CmasterClientMeta & { clientId?: string; clientName?: string; client_id?: string } {
  const c = (client ?? {}) as Record<string, unknown>;
  return {
    client_id: c.clientId as string | undefined,
    clientId: c.clientId as string | undefined,
    clientName: c.clientName as string | undefined,
    cmaster_registration: c.cmaster_registration as CmasterClientMeta['cmaster_registration'],
    cmaster_shared: c.cmaster_shared === true,
    cmaster_owner: c.cmaster_owner as CmasterClientMeta['cmaster_owner'],
    cmaster_platform: c.cmaster_platform as string | undefined,
  };
}

export function createAuthorizationServer(o: AuthorizationServerOptions): Provider {
  const { store } = o;

  const config: Configuration = {
    adapter: createAdapterFactory(store, {
      // 停用的客户端视为不存在：授权、换令牌、刷新都失败
      filterClient: async (id, payload) => ((await store.getClientDisabled(id)) ? undefined : payload),
    }),
    jwks: o.signingJwks,
    cookies: {
      keys: o.cookieKeys,
      names: { interaction: '_cm_interaction', resume: '_cm_resume', session: '_cm_session' },
      short: { httpOnly: true, sameSite: 'lax' },
      long: { httpOnly: true, sameSite: 'lax' },
    },
    scopes: ['offline_access', ...ALL_SCOPES],
    responseTypes: ['code'],
    clientAuthMethods: ['client_secret_basic', 'private_key_jwt', 'none'],
    clientDefaults: {
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      id_token_signed_response_alg: 'ES256',
      token_endpoint_auth_method: 'client_secret_basic',
    },
    enabledJWA: {
      idTokenSigningAlgValues: ['ES256'],
      clientAuthSigningAlgValues: ['ES256'],
      requestObjectSigningAlgValues: ['ES256'],
      authorizationSigningAlgValues: ['ES256'],
    },
    clockTolerance: 30,
    extraClientMetadata: {
      properties: [...CMASTER_CLIENT_PROPERTIES],
      validator: createClientMetadataValidator({ dcrAllowedScopes: o.dcr.allowedScopes }),
    },
    // 访问令牌里的 CMASTER 声明（MCP 端点据此构造调用上下文，tokenVerifier.ts）
    async extraTokenClaims(ctx, token) {
      const client = ctx?.oidc?.client ?? (await ctx?.oidc?.provider.Client.find(token.clientId!));
      const m = clientMeta(client);
      const accountId = 'accountId' in token ? (token.accountId as string | undefined) : undefined;
      const org = accountId ? (await store.find(USER_ORG_MODEL, accountId))?.payload : undefined;
      return {
        grant_id: 'grantId' in token ? token.grantId : undefined,
        cmaster: {
          reg: registrationOf({ client_id: m.clientId, cmaster_registration: m.cmaster_registration }),
          shared: m.cmaster_shared === true,
          client_name: m.clientName ?? m.clientId,
          // 缺少时 /mcp 拒绝这个令牌，客户端重新授权（重新登录会补上）
          bu_id: org?.buId,
          struct_id: org?.structId,
        },
      };
    },
    features: {
      devInteractions: { enabled: false },
      introspection: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      revocation: { enabled: true },
      registration: {
        enabled: o.dcr.enabled,
        issueRegistrationAccessToken: false,
        idFactory: () => `dcr-${randomUUID()}`,
      },
      clientIdMetadataDocument: {
        enabled: o.cimdAllowedHosts.length > 0,
        ack: 'draft-03',
        async allowFetch(_ctx: KoaContextWithOIDC, clientId: string) {
          const u = URL.parse(clientId);
          return !!u && u.protocol === 'https:' && !u.port && o.cimdAllowedHosts.includes(u.hostname);
        },
        async allowClient(_ctx: KoaContextWithOIDC, client: { clientId: string }) {
          return !(await store.getClientDisabled(client.clientId));
        },
        cacheDuration: { min: 30, max: 3600 },
      } as never,
      resourceIndicators: {
        enabled: true,
        async defaultResource(_ctx, _client, oneOf) {
          if (oneOf) return oneOf;
          return o.defaultResource ? o.resourceUrl : undefined;
        },
        async useGrantedResource() {
          return true;
        },
        async getResourceServerInfo(_ctx, resourceIndicator) {
          if (resourceIndicator !== o.resourceUrl) throw new errors.InvalidTarget(`只能为 ${o.resourceUrl} 签发令牌`);
          return {
            scope: RESOURCE_SCOPES,
            audience: o.resourceUrl,
            accessTokenTTL: TTL.accessToken,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'ES256' } },
          };
        },
      },
    },
    pkce: { required: () => true },
    interactions: { url: (_ctx, interaction) => `/consent/${interaction.uid}` },
    async findAccount(_ctx, sub) {
      return { accountId: sub, claims: async () => ({ sub }) };
    },
    async issueRefreshToken(_ctx, client) {
      return client.grantTypeAllowed('refresh_token');
    },
    // 每次刷新都换新；已消费的刷新令牌再次出现时吊销整条授权（oidc-provider 内置行为）
    rotateRefreshToken: true,
    // 同一用户对同一客户端只保留一条授权记录：再次授权时沿用（「记住授权」，设计 4.5）
    async loadExistingGrant(ctx) {
      const clientId = ctx.oidc.client!.clientId;
      const grantId = ctx.oidc.result?.consent?.grantId || ctx.oidc.session!.grantIdFor(clientId);
      if (grantId) return ctx.oidc.provider.Grant.find(grantId);
      const accountId = ctx.oidc.session?.accountId;
      if (!accountId) return undefined;
      const existing = (await store.listGrantsByAccount(accountId)).find((g) => g.payload.clientId === clientId);
      return existing ? ctx.oidc.provider.Grant.find(existing.grantId) : undefined;
    },
    ttl: {
      AccessToken: TTL.accessToken,
      AuthorizationCode: TTL.authorizationCode,
      Grant: TTL.grant,
      Interaction: TTL.interaction,
      Session: TTL.session,
      IdToken: TTL.accessToken,
      RefreshToken(ctx) {
        const grantExp = (ctx?.oidc?.entities?.Grant as { exp?: number } | undefined)?.exp;
        if (!grantExp) return TTL.refreshIdle;
        const remaining = grantExp - Math.floor(Date.now() / 1000);
        return Math.max(1, Math.min(TTL.refreshIdle, remaining));
      },
    },
    async renderError(ctx, out) {
      ctx.type = 'html';
      ctx.set('cache-control', 'no-store');
      ctx.body = renderErrorPage({
        title: '授权没有完成',
        message: describeOAuthError(String(out.error)),
        detail: `${out.error}${out.error_description ? `：${out.error_description}` : ''}`,
      });
    },
  };

  const provider = new Provider(o.issuer, config);
  provider.proxy = o.trustProxy;

  // 客户端密钥只存摘要（设计 3.4.4（3）），按摘要做常量时间比对；轮换后的并存期内旧密钥也有效
  provider.Client.prototype.compareClientSecret = function compareClientSecret(this: { clientSecret?: string; cmaster_previous_secrets?: unknown }, actual: string) {
    return matchesClientSecret(this, actual);
  };

  installAuditAndLimits(provider, o);
  return provider;
}

function describeOAuthError(code: string): string {
  switch (code) {
    case 'invalid_target':
      return '授权请求没有指定 CMASTER MCP 端点（resource 参数）。请升级智能体客户端，或联系 CMASTER 管理员。';
    case 'invalid_client':
      return '这个智能体客户端没有登记、已被停用，或客户端信息不符合要求。请联系客户端的负责人。';
    case 'invalid_redirect_uri':
      return '客户端的回调地址没有登记。请联系客户端的负责人。';
    case 'invalid_scope':
      return '客户端申请了它不能使用的权限范围。请联系客户端的负责人。';
    case 'access_denied':
      return '授权已被拒绝。如果是误操作，请回到智能体客户端重新发起授权。';
    case 'invalid_request':
      return '授权请求不完整或已过期。请回到智能体客户端重新发起授权。';
    default:
      return '授权过程中出现问题。请回到智能体客户端重新发起授权；持续失败时联系 CMASTER 管理员。';
  }
}

/** 审计（设计 11.2「授权」）与受限 DCR 的全局数量上限 */
function installAuditAndLimits(provider: Provider, o: AuthorizationServerOptions) {
  provider.use(async (ctx, next) => {
    // DCR 全局上限（同一用户的上限在确认页判断）
    if (o.dcr.enabled && ctx.method === 'POST' && ctx.path === '/reg') {
      if ((await o.store.count('Client', { registration: 'dcr' })) >= o.dcr.maxClients) {
        ctx.status = 403;
        ctx.body = { error: 'access_denied', error_description: 'dynamic client registration limit reached' };
        o.logger.warn('dcr_limit_reached', { max: o.dcr.maxClients });
        return;
      }
    }

    // 必须带 resource（设计 4.3）：不带时 oidc-provider 会签发不绑定受众的不透明令牌，在这里挡住
    if (!o.defaultResource && ctx.path === '/auth' && ctx.method === 'GET' && !ctx.query.resource) {
      ctx.status = 400;
      ctx.type = 'html';
      ctx.set('cache-control', 'no-store');
      ctx.body = renderErrorPage({ title: '授权没有完成', message: describeOAuthError('invalid_target'), detail: 'invalid_target：resource parameter is required' });
      return;
    }

    await next();

    // 兜底：令牌端点只交出绑定 /mcp 的 JWT 访问令牌
    if (ctx.method === 'POST' && ctx.path === '/token' && ctx.status === 200) {
      const at = (ctx.body as { access_token?: unknown } | undefined)?.access_token;
      if (typeof at !== 'string' || at.split('.').length !== 3) {
        ctx.status = 400;
        ctx.body = { error: 'invalid_target', error_description: `resource parameter is required (${o.resourceUrl})` };
        return;
      }
    }

    // 令牌签发与刷新：同步写审计，写不进去就不把令牌交出去（设计 11.5「失败时关闭」）
    if (ctx.method === 'POST' && ctx.path === '/token' && ctx.status === 200) {
      const oidc = (ctx as KoaContextWithOIDC).oidc;
      const grantType = String(oidc?.params?.grant_type ?? '');
      const event: AuditEvent = {
        category: 'auth',
        eventType: grantType === 'refresh_token' ? 'token_refreshed' : 'token_issued',
        principalId: (oidc?.entities?.Grant as { accountId?: string } | undefined)?.accountId,
        clientId: oidc?.client?.clientId,
        grantId: (oidc?.entities?.Grant as { jti?: string } | undefined)?.jti,
        toolOrAction: grantType,
        decision: 'allow',
        outcome: 'success',
        detail: {
          scope: (ctx.body as { scope?: string } | undefined)?.scope,
          registration: registrationOf(clientMeta(oidc?.client)),
          shared: clientMeta(oidc?.client).cmaster_shared === true,
        },
      };
      try {
        await o.audit.writeSync(event);
        tokensIssued.add(1, { grant_type: grantType, registration: String((event.detail as { registration?: string }).registration) });
      } catch (err) {
        o.logger.error('token_audit_failed', { error: String(err) });
        ctx.status = 503;
        ctx.body = { error: 'temporarily_unavailable', error_description: 'audit log unavailable, no token issued' };
      }
    }
  });

  const enqueue = (e: AuditEvent) => o.audit.enqueue(e);
  provider.on('grant.revoked', (ctx: KoaContextWithOIDC, grantId: string) => {
    o.onGrantRevoked?.(grantId);
    grantsRevoked.add(1, { reason: ctx.oidc?.route === 'token' ? 'token_replay' : String(ctx.oidc?.route ?? 'other') });
    enqueue({
      category: 'auth',
      eventType: 'grant_revoked',
      grantId,
      clientId: ctx.oidc?.client?.clientId,
      // 在令牌端点被吊销 = 已消费的刷新令牌或授权码被重放（设计 4.3）
      reasonCode: ctx.oidc?.route === 'token' ? 'token_replay' : ctx.oidc?.route === 'revocation' ? 'client_revocation' : String(ctx.oidc?.route ?? ''),
      outcome: 'revoked',
    });
    if (ctx.oidc?.route === 'token') o.logger.warn('token_replay_detected', { grantId, clientId: ctx.oidc?.client?.clientId });
  });
  (provider as unknown as { on(e: string, fn: (...a: never[]) => void): void }).on('registration_create.success', (_ctx: KoaContextWithOIDC, client: { clientId: string; clientName?: string; redirectUris?: string[] }) => {
    enqueue({
      category: 'auth',
      eventType: 'client_registered',
      clientId: client.clientId,
      outcome: 'success',
      detail: { registration: 'dcr', clientName: client.clientName, redirectUris: client.redirectUris },
    });
  });
  provider.on('authorization.error', (ctx: KoaContextWithOIDC, err: { error?: string; error_description?: string }) => {
    enqueue({
      category: 'auth',
      eventType: 'authorization_error',
      clientId: ctx.oidc?.client?.clientId,
      decision: 'deny',
      reasonCode: err.error,
      outcome: 'error',
      detail: { description: err.error_description },
    });
  });
  provider.on('grant.error', (ctx: KoaContextWithOIDC, err: { error?: string; error_description?: string }) => {
    enqueue({ category: 'auth', eventType: 'token_error', clientId: ctx.oidc?.client?.clientId, decision: 'deny', reasonCode: err.error, outcome: 'error', detail: { description: err.error_description } });
  });
  provider.on('server_error', (_ctx: KoaContextWithOIDC, err: Error) => o.logger.error('oauth_server_error', { error: String(err), stack: err.stack }));
}

