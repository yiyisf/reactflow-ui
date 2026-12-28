import { createServer, type Server } from 'node:http';
import { expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet } from 'jose';
import { createApp } from '../src/app.js';
import { createTokenVerifier } from '../src/auth/tokenVerifier.js';
import { RevocationChecker } from '../src/auth/revocation.js';
import { DevHandoffBackend } from '../src/auth/handoff.js';
import { MockGovernanceClient } from '../src/governance/mock.js';
import { PlanService } from '../src/plans/service.js';
import { MemoryPlanStore } from '../src/plans/store.js';
import { KillSwitchCache } from '../src/governance/killSwitch.js';
import { RateLimiter, type RateLimitOptions } from '../src/policy/rateLimit.js';
import { AuditWriter } from '../src/audit/writer.js';
import { MemoryAuditStore } from '../src/audit/memoryStore.js';
import { silentLogger } from '../src/log.js';
import { createAuthorizationServer } from '../src/oauth/provider.js';
import { mountAuthorizationServer } from '../src/oauth/mount.js';
import { generateSigningJwks, publicJwks } from '../src/oauth/keys.js';
import { MemoryOidcStore } from '../src/oauth/store.js';
import { OidcRevocationStore } from '../src/oauth/revocationStore.js';
import { MemoryAuditReader } from '../src/audit/reader.js';
import { GrantService } from '../src/internal/grants.js';
import { createSystemApp } from '../src/system/app.js';
import { ClientAdminService } from '../src/internal/clients.js';
import { createInternalApp } from '../src/internal/app.js';

export interface OAuthHarness {
  url: string;
  /** 系统账号入口（单独端口） */
  systemUrl: string;
  killSwitches: KillSwitchCache;
  /** 内部接口（单独端口） */
  internalUrl: string;
  issuer: string;
  resource: string;
  store: MemoryOidcStore;
  auditStore: MemoryAuditStore;
  audit: AuditWriter;
  governance: MockGovernanceClient;
  devHandoff: DevHandoffBackend;
  close(): Promise<void>;
}

export async function startOAuthHarness(opts: { dcrMaxClients?: number; dcrMaxPerUser?: number; cimdAllowedHosts?: string[]; defaultResource?: boolean; scopesSupported?: string[]; massRevocationThreshold?: number; rateLimit?: Partial<RateLimitOptions>; logger?: import('../src/log.js').Logger } = {}): Promise<OAuthHarness> {
  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const issuer = `${url}/oauth`;
  const resource = `${url}/mcp`;

  const store = new MemoryOidcStore();
  const auditStore = new MemoryAuditStore();
  const audit = new AuditWriter(auditStore, { writer: 'cmaster-mcp:oauth-test', logger: silentLogger });
  const governance = new MockGovernanceClient();
  const killSwitches = new KillSwitchCache(governance, { intervalMs: 5000, staleAfterMs: 30_000 });
  await killSwitches.refresh();
  const signingJwks = await generateSigningJwks();
  const devHandoff = new DevHandoffBackend(url);

  const revocation = new RevocationChecker(new OidcRevocationStore(store), { readCacheMs: 60_000 });
  const provider = createAuthorizationServer({
    issuer,
    resourceUrl: resource,
    store,
    signingJwks,
    cookieKeys: ['test-cookie-key-0123456789abcdef0123456789'],
    dcr: { enabled: true, maxClients: opts.dcrMaxClients ?? 100, allowedScopes: ['cmaster.capability.read', 'cmaster.run'] },
    cimdAllowedHosts: opts.cimdAllowedHosts ?? [],
    defaultResource: opts.defaultResource ?? false,
    trustProxy: false,
    audit,
    logger: silentLogger,
    onGrantRevoked: (grantId) => revocation.forget((x) => x.grantId === grantId),
  });

  const plans = new PlanService({ governance, store: new MemoryPlanStore(), logger: silentLogger, staleStartMs: 15_000 });
  const rateLimiter = new RateLimiter({ userReadPerMinute: 1000, userWritePerMinute: 1000, clientPerMinute: 10_000, ...opts.rateLimit });
  const app = createApp({
    version: '0.0.0-test',
    resourceUrl: resource,
    issuer,
    scopesSupported: opts.scopesSupported,
    allowedHosts: [],
    trustProxy: false,
    verifier: createTokenVerifier({ issuer, audience: resource, getKey: createLocalJWKSet(publicJwks(signingJwks)) }),
    revocation,
    governance,
    plans,
    killSwitches,
    rateLimiter,
    audit,
    logger: silentLogger,
    mount: (a) =>
      mountAuthorizationServer(a, provider, issuer, {
        store,
        handoff: devHandoff,
        devHandoff,
        audit,
        logger: silentLogger,
        publicUrl: url,
        resourceUrl: resource,
        maxDcrGrantsPerUser: opts.dcrMaxPerUser ?? 20,
      }),
  });
  server.on('request', app);

  const grants = new GrantService({
    store,
    reader: new MemoryAuditReader(auditStore),
    audit,
    revocation,
    resourceUrl: resource,
    logger: opts.logger ?? silentLogger,
    massRevocation: { windowMs: 600_000, threshold: opts.massRevocationThreshold ?? 200 },
  });
  const internal = createInternalApp({ clients: new ClientAdminService({ store: store, audit, logger: silentLogger }), grants, governance, userHeader: 'X-User-Info', adminRole: 'cmaster_admin', logger: opts.logger ?? silentLogger });
  const internalServer: Server = await new Promise((r) => {
    const srv = internal.listen(0, '127.0.0.1', () => r(srv));
  });
  const internalUrl = `http://127.0.0.1:${(internalServer.address() as AddressInfo).port}`;

  const systemApp = createSystemApp({
    version: '0.0.0-test',
    allowedHosts: [],
    trustProxy: false,
    userHeader: 'X-User-Info',
    gatewayType: 'openAPI',
    store,
    revocation,
    governance,
    plans,
    killSwitches,
    rateLimiter,
    audit,
    logger: silentLogger,
  });
  const systemServer: Server = await new Promise((r) => {
    const srv = systemApp.listen(0, '127.0.0.1', () => r(srv));
  });

  return {
    url,
    systemUrl: `http://127.0.0.1:${(systemServer.address() as AddressInfo).port}`,
    killSwitches,
    internalUrl,
    issuer,
    resource,
    store,
    auditStore,
    audit,
    governance,
    devHandoff,
    async close() {
      killSwitches.stop();
      server.closeAllConnections();
      internalServer.closeAllConnections();
      systemServer.closeAllConnections();
      await new Promise<void>((r) => systemServer.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => internalServer.close(() => r()));
    },
  };
}

/** 最小的浏览器：Cookie（按 Path 与过期时间）+ 手动跟随重定向，遇到客户端回调地址时停下 */
export class Browser {
  private jar = new Map<string, { value: string; path: string; expires?: number }>();

  constructor(private readonly origin: string) {}

  private cookieHeader(url: URL): string {
    const now = Date.now();
    return [...this.jar.entries()]
      .filter(([, c]) => (c.expires === undefined || c.expires > now) && url.pathname.startsWith(c.path))
      .map(([name, c]) => `${name}=${c.value}`)
      .join('; ');
  }

  private store(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';').map((s) => s.trim());
      const eq = pair!.indexOf('=');
      const name = pair!.slice(0, eq);
      const value = pair!.slice(eq + 1);
      let path = '/';
      let expires: number | undefined;
      for (const a of attrs) {
        const [k, v] = a.split('=');
        if (k!.toLowerCase() === 'path') path = v ?? '/';
        if (k!.toLowerCase() === 'expires') expires = Date.parse(v!);
        if (k!.toLowerCase() === 'max-age') expires = Date.now() + Number(v) * 1000;
      }
      this.jar.set(name, { value, path, expires });
    }
  }

  /** 发请求并跟随同源重定向；返回最后的响应，或跳出本站时的地址 */
  async go(
    target: string,
    init: { method?: 'GET' | 'POST'; form?: Record<string, string | string[]>; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; url: string; html: string; headers: Headers; external?: URL }> {
    let url = new URL(target, this.origin);
    let method = init.method ?? 'GET';
    let body: string | undefined;
    if (init.form) {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(init.form)) for (const x of [v].flat()) p.append(k, x);
      body = p.toString();
    }
    for (let i = 0; i < 20; i++) {
      const res = await fetch(url, {
        method,
        redirect: 'manual',
        headers: {
          ...(body ? { 'content-type': 'application/x-www-form-urlencoded', origin: this.origin } : {}),
          ...(this.cookieHeader(url) ? { cookie: this.cookieHeader(url) } : {}),
          ...init.headers,
        },
        body,
      });
      this.store(res);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        const next = new URL(loc, url);
        if (next.origin !== this.origin) return { status: res.status, url: url.toString(), html: '', headers: res.headers, external: next };
        url = next;
        method = 'GET';
        body = undefined;
        continue;
      }
      return { status: res.status, url: url.toString(), html: await res.text(), headers: res.headers };
    }
    throw new Error('重定向太多');
  }
}

/** 走完浏览器部分：授权地址 → 交接登录（开发模拟认证服务）→ 确认页 → 回调 */
export async function authorizeInBrowser(
  _h: OAuthHarness,
  browser: Browser,
  authorizationUrl: string,
  opts: { userId?: string; userName?: string; uncheck?: string[]; expectConsentPage?: boolean; onConsentPage?: (html: string) => void } = {},
): Promise<URL> {
  let r = await browser.go(authorizationUrl);
  if (r.external) return r.external;
  if (r.url.includes('/dev/mcp-handoff')) {
    const interactionId = new URL(r.url).searchParams.get('interaction_id')!;
    const callback = new URL(r.url).searchParams.get('callback')!;
    const auto = await browser.go('/dev/mcp-handoff', { method: 'POST', form: { interaction_id: interactionId, callback, user_id: opts.userId ?? 'u123', user_name: opts.userName ?? '张三' } });
    const code = /name="code" value="([^"]+)"/.exec(auto.html)![1]!;
    // 认证服务的自动提交表单是跨站 POST：不带 Origin 为本站
    r = await browser.go('/consent/handoff', { method: 'POST', form: { code, interaction_id: interactionId }, headers: { origin: 'https://login.example.internal' } });
    if (r.external) {
      if (opts.expectConsentPage) throw new Error('预期出现确认页，但直接跳回了客户端');
      return r.external;
    }
  }
  if (r.status !== 200 || !r.html.includes('授权并返回客户端')) throw new Error(`没有到达确认页：${r.status} ${r.url}\n${r.html.slice(0, 500)}`);
  opts.onConsentPage?.(r.html);
  const action = /action="(\/consent\/[^"]+\/confirm)"/.exec(r.html)![1]!;
  const scopes = [...r.html.matchAll(/name="scope" value="([^"]+)"/g)].map((m) => m[1]!).filter((s) => !(opts.uncheck ?? []).includes(s));
  const done = await browser.go(action, { method: 'POST', form: { scope: scopes } });
  if (!done.external) throw new Error(`确认后没有跳回客户端：${done.status} ${done.html.slice(0, 300)}`);
  return done.external;
}

export const TOOL_CALLBACK = 'http://127.0.0.1:33418/callback';

/** 模拟本地 agent 工具（mcporter、opencode 一类）：用 TS SDK 1.32.2 自带的 OAuth 客户端 */
export class ToolOAuthProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  lastAuthorizationUrl?: URL;
  constructor(private readonly meta: Partial<OAuthClientMetadata> = {}) {}
  get redirectUrl() {
    return TOOL_CALLBACK;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'mcporter', redirect_uris: [TOOL_CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...this.meta };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: OAuthTokens) {
    this.saved = t;
  }
  redirectToAuthorization(url: URL) {
    this.lastAuthorizationUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

export async function connectTool(h: OAuthHarness, provider: ToolOAuthProvider, browserOpts: Parameters<typeof authorizeInBrowser>[3] = {}, browser = new Browser(h.url)) {
  const mcpUrl = new URL(h.resource);
  const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
  const c1 = new Client({ name: 'mcporter', version: '0.7.3' });
  await expect(c1.connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  const callback = await authorizeInBrowser(h, browser, provider.lastAuthorizationUrl!.toString(), browserOpts);
  expect(callback.origin + callback.pathname).toBe(TOOL_CALLBACK);
  expect(callback.searchParams.get('iss')).toBe(h.issuer);
  await first.finishAuth(callback.searchParams.get('code')!);
  const client = new Client({ name: 'mcporter', version: '0.7.3' });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
  return { client, callback };
}

