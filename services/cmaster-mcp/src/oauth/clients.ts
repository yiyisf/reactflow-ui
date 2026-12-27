import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { errors, type ClientMetadata, type KoaContextWithOIDC } from 'oidc-provider';
import type { OAuthRegistration } from '../governance/types.js';
import { ALL_SCOPES, SCOPE_READ, SCOPE_RUN } from '../auth/scopes.js';
import { isSystemClientId } from '../system/account.js';
import type { OidcStore } from './store.js';

/**
 * 客户端注册（设计 4.4）：
 * - 预注册：服务端平台（机密客户端，client_secret_basic，密钥只存摘要）与固定 client_id 的本地工具（公共客户端）；
 * - CIMD：client_id 是 HTTPS 地址，取回元数据文档（域名白名单在 provider.ts）；
 * - 受限 DCR：只接受 native、本机回调、不带密钥、白名单内的 scope。
 *
 * CMASTER 扩展的客户端元数据（不接受客户端自己声明，只由管理员登记写入）：
 */
export const CMASTER_CLIENT_PROPERTIES = ['cmaster_registration', 'cmaster_shared', 'cmaster_owner', 'cmaster_platform'] as const;

export interface CmasterClientMeta {
  cmaster_registration?: OAuthRegistration;
  /** 共享客户端（团队数字人，设计 4.7） */
  cmaster_shared?: boolean;
  /** 负责人（预注册平台、团队数字人） */
  cmaster_owner?: { id: string; name: string };
  /** 所属平台名称，确认页展示 */
  cmaster_platform?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DCR_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);

export function isLoopbackRedirect(uri: string): boolean {
  const u = URL.parse(uri);
  return !!u && u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname) && !u.hash;
}

export function isClientIdUrl(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith('https://');
}

export function registrationOf(meta: { client_id?: unknown } & CmasterClientMeta): OAuthRegistration {
  if (isClientIdUrl(meta.client_id)) return 'cimd';
  return meta.cmaster_registration === 'dcr' ? 'dcr' : 'registered';
}

export interface ClientPolicyOptions {
  /**
   * DCR 与 CIMD 客户端能申请的 scope。客户端自报的 scope 只用来检查是否越界，登记的允许范围固定取这个配置：
   * MCP 客户端常把受保护资源元数据的 scopes_supported 抄进注册信息（TS SDK 1.32.2 即如此），
   * 如果按自报值登记，之后按需升级到 cmaster.run 会被当作越权（invalid_scope）。
   */
  dcrAllowedScopes: readonly string[];
}

/**
 * extraClientMetadata.validator：同步执行，按属性逐个调用；只在第一个属性上做整体处理。
 * ctx 只在注册与更新请求时存在（CIMD 文档与从库里读出时为 undefined）。
 */
export function createClientMetadataValidator(options: ClientPolicyOptions) {
  return (ctx: KoaContextWithOIDC | undefined, key: string, _value: unknown, metadata: ClientMetadata) => {
    if (key !== CMASTER_CLIENT_PROPERTIES[0]) return;
    const m = metadata as ClientMetadata & CmasterClientMeta & Record<string, unknown>;

    if (ctx?.oidc?.route === 'registration') {
      applyDcrPolicy(ctx, m, options);
      return;
    }
    if (isClientIdUrl(m.client_id)) {
      // CIMD 文档不能自称预注册或共享客户端；允许范围固定取配置（同 DCR）
      m.scope = options.dcrAllowedScopes.join(' ');
      m.cmaster_registration = 'cimd';
      m.cmaster_shared = false;
      delete m.cmaster_owner;
      delete m.cmaster_platform;
      return;
    }
    if (m.cmaster_registration !== 'dcr') m.cmaster_registration = 'registered';
    m.cmaster_shared = m.cmaster_shared === true;
  };
}

function reject(message: string): never {
  throw new errors.InvalidClientMetadata(message);
}

function applyDcrPolicy(ctx: KoaContextWithOIDC, m: ClientMetadata & CmasterClientMeta & Record<string, unknown>, options: ClientPolicyOptions) {
  const body = (ctx.oidc.body ?? {}) as Record<string, unknown>;

  if (body.application_type !== undefined && body.application_type !== 'native') {
    reject('只接受本机客户端注册（application_type 必须是 native）');
  }
  m.application_type = 'native';

  if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none') {
    reject('动态注册的客户端不能带密钥（token_endpoint_auth_method 必须是 none）');
  }
  if (body.jwks !== undefined || body.jwks_uri !== undefined) reject('动态注册的客户端不能登记密钥（jwks / jwks_uri）');
  m.token_endpoint_auth_method = 'none';
  delete m.client_secret;
  delete m.client_secret_expires_at;

  const redirects = Array.isArray(m.redirect_uris) ? (m.redirect_uris as string[]) : [];
  if (!redirects.length || !redirects.every(isLoopbackRedirect)) {
    reject('动态注册的客户端只能使用本机回调地址（http://127.0.0.1、http://localhost 或 http://[::1]）');
  }

  const grantTypes = body.grant_types === undefined ? ['authorization_code', 'refresh_token'] : (m.grant_types as string[]);
  if (!grantTypes.every((g) => DCR_GRANT_TYPES.has(g))) reject('动态注册的客户端只能使用 authorization_code 与 refresh_token');
  m.grant_types = grantTypes;
  m.response_types = ['code'];

  if (typeof m.scope === 'string' && m.scope) {
    const bad = m.scope.split(' ').filter((s) => !options.dcrAllowedScopes.includes(s));
    if (bad.length) reject(`动态注册的客户端不能申请这些 scope：${bad.join(' ')}`);
  }
  m.scope = options.dcrAllowedScopes.join(' ');
  if (typeof m.client_name === 'string') m.client_name = m.client_name.trim().slice(0, 100);

  m.cmaster_registration = 'dcr';
  m.cmaster_shared = false;
  delete m.cmaster_owner;
  delete m.cmaster_platform;
}

// ---------------------------------------------------------------- 客户端密钥：只存摘要

const SECRET_PREFIX = 'sha256$';

export function hashClientSecret(secret: string): string {
  return SECRET_PREFIX + createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function compareHashedSecret(stored: string | undefined, presented: string): boolean {
  if (!stored?.startsWith(SECRET_PREFIX)) return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(hashClientSecret(presented));
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- 预注册（管理员登记；批次 3 起经管理接口调用）

export interface RegisterClientInput {
  clientId?: string;
  name: string;
  /** confidential：服务端平台（client_secret_basic）；public：固定 client_id 的本地工具（无密钥，强制 PKCE，只允许本机回调） */
  kind: 'confidential' | 'public';
  redirectUris: string[];
  /** 允许申请的 scope；默认只读 + 运行 */
  scopes?: string[];
  shared?: boolean;
  owner?: { id: string; name: string };
  platform?: string;
  /** 密钥有效期，默认 90 天（设计 3.4.4（3）） */
  secretTtlDays?: number;
}

export interface RegisteredClient {
  clientId: string;
  /** 只在登记时返回一次，库里只有摘要 */
  clientSecret?: string;
  clientSecretExpiresAt?: number;
}

export class ClientRegistrationError extends Error {}

export async function registerClient(store: OidcStore, input: RegisterClientInput): Promise<RegisteredClient> {
  const clientId = input.clientId ?? `cm-${randomUUID()}`;
  if (isClientIdUrl(clientId)) throw new ClientRegistrationError('预注册客户端的 client_id 不能是 HTTPS 地址（那是 CIMD 客户端）');
  if (isSystemClientId(clientId)) throw new ClientRegistrationError('client_id 不能以 system: 开头（保留给业务系统的 OpenAPI 账号）');
  if (!input.redirectUris.length) throw new ClientRegistrationError('至少登记一个回调地址');
  if (input.kind === 'public' && !input.redirectUris.every(isLoopbackRedirect)) {
    throw new ClientRegistrationError('公共客户端只允许本机回调地址');
  }
  if (input.kind === 'confidential' && !input.redirectUris.every((u) => URL.parse(u)?.protocol === 'https:')) {
    throw new ClientRegistrationError('服务端平台的回调地址必须是 HTTPS');
  }
  const scopes = input.scopes ?? [SCOPE_READ, SCOPE_RUN];
  const unknown = scopes.filter((s) => !(ALL_SCOPES as readonly string[]).includes(s));
  if (unknown.length) throw new ClientRegistrationError(`未知的 scope：${unknown.join(' ')}`);

  const payload: Record<string, unknown> = {
    client_id: clientId,
    client_name: input.name,
    application_type: input.kind === 'public' ? 'native' : 'web',
    redirect_uris: input.redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: scopes.join(' '),
    token_endpoint_auth_method: input.kind === 'public' ? 'none' : 'client_secret_basic',
    client_id_issued_at: Math.floor(Date.now() / 1000),
    cmaster_registration: 'registered',
    cmaster_shared: input.shared === true,
    ...(input.owner ? { cmaster_owner: input.owner } : {}),
    ...(input.platform ? { cmaster_platform: input.platform } : {}),
  };
  let clientSecret: string | undefined;
  let clientSecretExpiresAt: number | undefined;
  if (input.kind === 'confidential') {
    clientSecret = randomBytes(32).toString('base64url');
    clientSecretExpiresAt = Math.floor(Date.now() / 1000) + (input.secretTtlDays ?? 90) * 86400;
    payload.client_secret = hashClientSecret(clientSecret);
    payload.client_secret_expires_at = clientSecretExpiresAt;
  }
  await store.upsert('Client', clientId, payload, null, { clientId });
  return { clientId, clientSecret, clientSecretExpiresAt };
}
