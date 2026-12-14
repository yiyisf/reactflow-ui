/**
 * CMASTER MCP 参考客户端（TypeScript，@modelcontextprotocol/sdk 1.32.2）—— 给服务端智能体平台用。
 *
 * 场景（设计 4.4、4.5）：平台在 CMASTER 预注册为机密客户端（client_secret_basic），
 * 每个用户第一次使用时被带到 CMASTER 授权确认页，之后平台用刷新令牌代表这个用户调用 MCP。
 *
 * 覆盖：授权码 + PKCE（S256）+ resource（SDK 自动带）、client_secret_basic、授权响应的 iss 校验（RFC 9207）、
 * 按用户保存令牌、刷新（SDK 自动）、撤销（RFC 7009）、401 时让用户重新授权。
 *
 * 用法见同目录 README.md；在平台里只需要实现 TokenStore（落到平台自己的数据库，令牌要加密保存）。
 */
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

/** 待完成的授权（state → 用户），10 分钟内有效 */
export interface PendingAuthorization {
  userKey: string;
  codeVerifier: string;
  expiresAt: number;
}

/** 平台实现：按用户保存令牌，按 state 保存待完成的授权。令牌是凭据，存储时要加密。 */
export interface TokenStore {
  getTokens(userKey: string): Promise<OAuthTokens | undefined>;
  saveTokens(userKey: string, tokens: OAuthTokens): Promise<void>;
  deleteTokens(userKey: string): Promise<void>;
  savePending(state: string, pending: PendingAuthorization): Promise<void>;
  /** 取出并删除（state 只能用一次） */
  takePending(state: string): Promise<PendingAuthorization | undefined>;
}

export interface CmasterPlatformClientOptions {
  /** CMASTER MCP 端点，例如 https://cmaster-mcp.example.internal/mcp */
  mcpUrl: string;
  /** 预注册时 CMASTER 管理员给的 client_id 与 client_secret（90 天轮换） */
  clientId: string;
  clientSecret: string;
  /** 预注册时登记的回调地址（HTTPS） */
  redirectUri: string;
  store: TokenStore;
  clientName?: string;
  fetch?: typeof fetch;
}

/** 这个用户还没有授权、授权已撤销或过期：把用户带到 authorizationUrl 重新授权 */
export class AuthorizationRequiredError extends Error {
  constructor(
    readonly userKey: string,
    readonly authorizationUrl: string,
  ) {
    super(`用户 ${userKey} 需要在 CMASTER 授权后才能继续`);
    this.name = 'AuthorizationRequiredError';
  }
}

const PENDING_TTL_MS = 10 * 60 * 1000;

class UserProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  verifier = '';
  private readonly stateValue = randomBytes(24).toString('base64url');

  constructor(
    private readonly o: CmasterPlatformClientOptions,
    private readonly userKey: string,
    /** beginAuthorization 时为 true：忽略已有令牌，强制走授权 */
    private readonly fresh = false,
  ) {}

  get redirectUrl() {
    return this.o.redirectUri;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.o.clientName ?? 'agent-platform',
      redirect_uris: [this.o.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
    };
  }
  state() {
    return this.stateValue;
  }
  /** 预注册的机密客户端：SDK 看到 client_secret 且授权服务器支持时选择 client_secret_basic，不会走 DCR */
  clientInformation(): OAuthClientInformationMixed {
    return { client_id: this.o.clientId, client_secret: this.o.clientSecret };
  }
  async tokens() {
    return this.fresh ? undefined : this.o.store.getTokens(this.userKey);
  }
  async saveTokens(tokens: OAuthTokens) {
    await this.o.store.saveTokens(this.userKey, tokens);
  }
  async redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
    await this.o.store.savePending(this.stateValue, { userKey: this.userKey, codeVerifier: this.verifier, expiresAt: Date.now() + PENDING_TTL_MS });
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all' || scope === 'tokens') await this.o.store.deleteTokens(this.userKey);
  }
}

export class CmasterPlatformClient {
  private issuerPromise?: Promise<string>;

  constructor(private readonly o: CmasterPlatformClientOptions) {}

  private get fetchImpl() {
    return this.o.fetch ?? fetch;
  }

  /** 从受保护资源元数据取授权服务器的 issuer（用于校验授权响应的 iss） */
  issuer(): Promise<string> {
    this.issuerPromise ??= (async () => {
      const u = new URL(this.o.mcpUrl);
      const res = await this.fetchImpl(`${u.origin}/.well-known/oauth-protected-resource${u.pathname}`);
      if (!res.ok) throw new Error(`读取受保护资源元数据失败：HTTP ${res.status}`);
      const prm = (await res.json()) as { authorization_servers?: string[] };
      const issuer = prm.authorization_servers?.[0];
      if (!issuer) throw new Error('受保护资源元数据里没有 authorization_servers');
      return issuer;
    })();
    return this.issuerPromise;
  }

  /** 第 1 步：得到授权地址，把用户带过去（平台页面上的「授权 CMASTER」按钮） */
  async beginAuthorization(userKey: string): Promise<string> {
    const provider = new UserProvider(this.o, userKey, true);
    const result = await auth(provider, { serverUrl: this.o.mcpUrl, fetchFn: this.o.fetch });
    if (result !== 'REDIRECT' || !provider.authorizationUrl) throw new Error('没有得到授权地址');
    return provider.authorizationUrl.toString();
  }

  /**
   * 第 2 步：平台的回调地址收到 code、state、iss 后调用。返回完成授权的用户。
   * 拒绝：state 不认识或过期、iss 不是 CMASTER 授权服务器（防混淆攻击）、用户拒绝授权（error 参数）。
   */
  async completeAuthorization(params: { code?: string | null; state?: string | null; iss?: string | null; error?: string | null }): Promise<{ userKey: string }> {
    if (params.error) throw new Error(`用户没有授权：${params.error}`);
    if (!params.state || !params.code) throw new Error('回调缺少 code 或 state');
    const pending = await this.o.store.takePending(params.state);
    if (!pending || pending.expiresAt < Date.now()) throw new Error('授权请求不存在或已过期，请重新发起');
    if (params.iss !== (await this.issuer())) throw new Error('授权响应的 iss 不是 CMASTER 授权服务器');
    const provider = new UserProvider(this.o, pending.userKey, true);
    provider.saveCodeVerifier(pending.codeVerifier);
    const result = await auth(provider, { serverUrl: this.o.mcpUrl, authorizationCode: params.code, fetchFn: this.o.fetch });
    if (result !== 'AUTHORIZED') throw new Error('换取令牌失败');
    return { userKey: pending.userKey };
  }

  /**
   * 代表用户连接 CMASTER MCP。访问令牌过期时 SDK 自动刷新；用户从没授权过、授权被撤销或过期时抛 AuthorizationRequiredError。
   * 连接用完要 close()。
   */
  async connect(userKey: string): Promise<Client> {
    const provider = new UserProvider(this.o, userKey);
    if (!(await this.o.store.getTokens(userKey))) {
      throw new AuthorizationRequiredError(userKey, await this.beginAuthorization(userKey));
    }
    const client = new Client({ name: this.o.clientName ?? 'agent-platform', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(this.o.mcpUrl), { authProvider: provider, fetch: this.o.fetch }));
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        await this.o.store.deleteTokens(userKey);
        throw new AuthorizationRequiredError(userKey, provider.authorizationUrl?.toString() ?? (await this.beginAuthorization(userKey)));
      }
      throw err;
    }
    return client;
  }

  /** 用户在平台上解除与 CMASTER 的绑定：撤销刷新令牌（整条授权随之失效）并删除本地令牌 */
  async revoke(userKey: string): Promise<void> {
    const tokens = await this.o.store.getTokens(userKey);
    if (tokens?.refresh_token) {
      const issuer = await this.issuer();
      const res = await this.fetchImpl(`${issuer}/token/revocation`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from(`${encodeURIComponent(this.o.clientId)}:${encodeURIComponent(this.o.clientSecret)}`).toString('base64')}`,
        },
        body: new URLSearchParams({ token: tokens.refresh_token, token_type_hint: 'refresh_token' }),
      });
      if (!res.ok) throw new Error(`撤销失败：HTTP ${res.status}`);
    }
    await this.o.store.deleteTokens(userKey);
  }
}

/** 内存实现，只用于示例与测试；平台要换成自己的加密存储 */
export class MemoryTokenStore implements TokenStore {
  readonly tokens = new Map<string, OAuthTokens>();
  readonly pending = new Map<string, PendingAuthorization>();
  async getTokens(userKey: string) {
    return this.tokens.get(userKey);
  }
  async saveTokens(userKey: string, tokens: OAuthTokens) {
    this.tokens.set(userKey, tokens);
  }
  async deleteTokens(userKey: string) {
    this.tokens.delete(userKey);
  }
  async savePending(state: string, p: PendingAuthorization) {
    this.pending.set(state, p);
  }
  async takePending(state: string) {
    const p = this.pending.get(state);
    this.pending.delete(state);
    return p;
  }
}
