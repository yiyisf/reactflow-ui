import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { verifyChain } from '../src/audit/chain.js';
import { registerClient } from '../src/oauth/clients.js';
import { Browser, type OAuthHarness, authorizeInBrowser, startOAuthHarness } from './oauthHarness.js';

let h: OAuthHarness;
beforeEach(async () => {
  h = await startOAuthHarness();
});
afterEach(async () => {
  await h.close();
});

const CALLBACK = 'http://127.0.0.1:33418/callback';

/** 模拟本地 agent 工具（mcporter、opencode 一类）：用 TS SDK 1.32.2 自带的 OAuth 客户端 */
class ToolOAuthProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  lastAuthorizationUrl?: URL;
  constructor(private readonly meta: Partial<OAuthClientMetadata> = {}) {}
  get redirectUrl() {
    return CALLBACK;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'mcporter', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...this.meta };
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

async function connectWithOAuth(provider: ToolOAuthProvider, browserOpts: Parameters<typeof authorizeInBrowser>[3] = {}, browser = new Browser(h.url)) {
  const mcpUrl = new URL(h.resource);
  const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
  const c1 = new Client({ name: 'mcporter', version: '0.7.3' });
  await expect(c1.connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  const callback = await authorizeInBrowser(h, browser, provider.lastAuthorizationUrl!.toString(), browserOpts);
  expect(callback.origin + callback.pathname).toBe(CALLBACK);
  expect(callback.searchParams.get('iss')).toBe(h.issuer);
  await first.finishAuth(callback.searchParams.get('code')!);
  const client = new Client({ name: 'mcporter', version: '0.7.3' });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
  return { client, callback };
}

describe('本地工具经 DCR 走完整授权（TS SDK 1.32.2 自带 OAuth 客户端）', () => {
  it('发现 → 受限 DCR → 授权码 + PKCE + resource → 交接登录 → 确认 → 令牌 → 调用 /mcp', async () => {
    const provider = new ToolOAuthProvider();
    let consentHtml = '';
    const { client } = await connectWithOAuth(provider, { onConsentPage: (html) => (consentHtml = html) });

    // 授权请求带了 PKCE（S256）与 resource
    const authUrl = provider.lastAuthorizationUrl!;
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('resource')).toBe(h.resource);

    // DCR 客户端在确认页上标注「名称由客户端自报，未经核实」
    expect(consentHtml).toContain('授权 mcporter 以你的名义使用 CMASTER');
    expect(consentHtml).toContain('名称由客户端自报，未经核实');
    expect(consentHtml).toContain('张三');

    // 访问令牌：ES256、at+jwt、aud = /mcp、5 分钟、带 grant_id 与 CMASTER 声明
    const at = provider.saved!.access_token;
    expect(decodeProtectedHeader(at)).toMatchObject({ alg: 'ES256', typ: 'at+jwt' });
    const claims = decodeJwt(at);
    expect(claims).toMatchObject({ iss: h.issuer, aud: h.resource, sub: 'u123', client_id: provider.info!.client_id, cmaster: { reg: 'dcr', shared: false, client_name: 'mcporter' } });
    expect(claims.scope).toBe('cmaster.capability.read cmaster.run');
    expect(typeof claims.grant_id).toBe('string');
    expect(claims.exp! - claims.iat!).toBe(300);
    expect(provider.saved!.refresh_token).toBeTruthy();

    // 用这个令牌调用 MCP：调用人来自令牌
    const search = await client.callTool({ name: 'search_capabilities', arguments: {} });
    expect(search.isError).toBeFalsy();
    const plan = await client.callTool({ name: 'plan_capability_run', arguments: { capabilityId: 'app-ops.restart-service', params: { appId: 'order-service', env: 'TEST' } } });
    expect(plan.isError).toBeFalsy();
    const call = h.governance.calls.find((c) => c.op === 'createPlan')!;
    expect(call.ctx).toMatchObject({ userId: 'u123', registration: 'dcr', clientName: 'mcporter', grantId: claims.grant_id });

    // 审计：登录交接、授权确认、令牌签发都在，哈希链连续
    await h.audit.flush();
    const types = h.auditStore.rows.map((r) => r.eventType);
    expect(types).toEqual(expect.arrayContaining(['client_registered', 'login_handoff', 'consent_granted', 'token_issued']));
    expect(verifyChain(h.auditStore.rows)).toEqual([]);
  });

  it('只列只读时（设计 4.6 原方案）：TS SDK 1.32.2 拿着刷新令牌无法按需升级到 cmaster.run（记录兼容性问题）', async () => {
    await h.close();
    h = await startOAuthHarness({ scopesSupported: ['cmaster.capability.read'] });
    const provider = new ToolOAuthProvider();
    const { client } = await connectWithOAuth(provider);
    expect(decodeJwt(provider.saved!.access_token).scope).toBe('cmaster.capability.read');
    // SDK 收到 403 insufficient_scope 后只做了刷新（范围不变），再次 403 即放弃，不会把用户带去重新授权
    await expect(
      client.callTool({ name: 'plan_capability_run', arguments: { capabilityId: 'app-ops.restart-service', params: { appId: 'order-service', env: 'TEST' } } }),
    ).rejects.toThrow(/403 after trying upscoping/);
    expect(provider.lastAuthorizationUrl!.searchParams.get('scope')).toBe('cmaster.capability.read');
  });

  it('用户收窄范围（不勾运行）：令牌只有只读，调用写工具时 403 要求升级', async () => {
    const provider = new ToolOAuthProvider();
    const { client } = await connectWithOAuth(provider, { uncheck: ['cmaster.run'] });
    expect(decodeJwt(provider.saved!.access_token).scope).toBe('cmaster.capability.read');
    expect((await client.callTool({ name: 'search_capabilities', arguments: {} })).isError).toBeFalsy();
    const res = await fetch(h.resource, {
      method: 'POST',
      headers: { authorization: `Bearer ${provider.saved!.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'apply_plan', arguments: { planId: 'p', planDigest: 'a'.repeat(64), idempotencyKey: 'idem-00001' } } }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="cmaster.capability.read cmaster.run"');
    await h.audit.flush();
    expect(h.auditStore.rows.find((r) => r.eventType === 'consent_narrowed')?.detail).toMatchObject({ granted: ['cmaster.capability.read'], rejected: ['cmaster.run'] });
  });

  it('同一客户端再次授权同样的范围：登录后不再出现确认页（记住授权），沿用同一条授权记录', async () => {
    const provider = new ToolOAuthProvider();
    await connectWithOAuth(provider);
    const firstGrant = decodeJwt(provider.saved!.access_token).grant_id;

    // 模拟令牌全部丢失后重新授权（新的浏览器会话，仍要经认证服务登录）
    provider.saved = undefined;
    const transport = new StreamableHTTPClientTransport(new URL(h.resource), { authProvider: provider });
    await expect(new Client({ name: 'mcporter', version: '1' }).connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
    const callback = await authorizeInBrowser(h, new Browser(h.url), provider.lastAuthorizationUrl!.toString());
    await transport.finishAuth(callback.searchParams.get('code')!);
    expect(decodeJwt(provider.saved!.access_token).grant_id).toBe(firstGrant);
    await h.audit.flush();
    expect(h.auditStore.rows.some((r) => r.eventType === 'consent_remembered')).toBe(true);
  });
});

describe('刷新令牌（设计 4.3）', () => {
  async function tokenRequest(params: Record<string, string>) {
    const res = await fetch(`${h.issuer}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  }

  it('每次刷新换新；旧刷新令牌重放时吊销整条授权，访问令牌随即失效', async () => {
    const provider = new ToolOAuthProvider();
    await connectWithOAuth(provider);
    const clientId = provider.info!.client_id;
    const rt1 = provider.saved!.refresh_token!;
    const r2 = await tokenRequest({ grant_type: 'refresh_token', refresh_token: rt1, client_id: clientId });
    expect(r2.status).toBe(200);
    expect(r2.body.refresh_token).not.toBe(rt1);
    expect(decodeJwt(r2.body.access_token!).aud).toBe(h.resource);

    // 重放旧的刷新令牌
    const replay = await tokenRequest({ grant_type: 'refresh_token', refresh_token: rt1, client_id: clientId });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');

    // 整条授权被吊销：新换的刷新令牌也不能用，访问令牌在 /mcp 被拒
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: r2.body.refresh_token!, client_id: clientId })).status).toBe(400);
    const mcp = await fetch(h.resource, {
      method: 'POST',
      headers: { authorization: `Bearer ${r2.body.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.status).toBe(401);
    await h.audit.flush();
    expect(h.auditStore.rows.find((r) => r.eventType === 'grant_revoked')?.reasonCode).toBe('token_replay');
  });

  it('客户端用吊销端点撤销刷新令牌：授权记录删除，访问令牌在 /mcp 失效', async () => {
    const provider = new ToolOAuthProvider();
    const { client } = await connectWithOAuth(provider);
    const res = await fetch(`${h.issuer}/token/revocation`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: provider.saved!.refresh_token!, token_type_hint: 'refresh_token', client_id: provider.info!.client_id }),
    });
    expect(res.status).toBe(200);
    await expect(client.listTools()).rejects.toThrow();
  });

  it('库里不存在明文的授权码与刷新令牌', async () => {
    const provider = new ToolOAuthProvider();
    const { callback } = await connectWithOAuth(provider);
    const dump = JSON.stringify(h.store.dump());
    expect(dump).not.toContain(provider.saved!.refresh_token!);
    expect(dump).not.toContain(callback.searchParams.get('code')!);
  });
});

describe('受限 DCR（设计 4.4）', () => {
  async function register(body: Record<string, unknown>) {
    const res = await fetch(`${h.issuer}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('只含本机回调、不带密钥的注册成功，不返回密钥与注册访问令牌', async () => {
    const r = await register({ client_name: 'opencode', redirect_uris: ['http://localhost:19876/cb'] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ application_type: 'native', token_endpoint_auth_method: 'none' });
    expect(r.body.client_secret).toBeUndefined();
    expect(r.body.registration_access_token).toBeUndefined();
    expect(r.body.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  const rejects: Array<[string, Record<string, unknown>]> = [
    ['非本机回调', { redirect_uris: ['https://evil.example/cb'] }],
    ['带密钥的认证方式', { redirect_uris: [CALLBACK], token_endpoint_auth_method: 'client_secret_basic' }],
    ['web 类型', { redirect_uris: [CALLBACK], application_type: 'web' }],
    ['登记公钥', { redirect_uris: [CALLBACK], jwks: { keys: [] } }],
    ['白名单外的 scope', { redirect_uris: [CALLBACK], scope: 'cmaster.capability.read cmaster.draft.write' }],
    ['冒充预注册的共享客户端', { redirect_uris: ['https://evil.example/cb'], cmaster_shared: true, cmaster_registration: 'registered' }],
    ['client_credentials', { redirect_uris: [CALLBACK], grant_types: ['client_credentials'] }],
  ];
  for (const [name, body] of rejects) {
    it(`拒绝：${name}`, async () => {
      const r = await register(body);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_client_metadata');
    });
  }

  it('自称共享客户端的字段被忽略', async () => {
    const r = await register({ redirect_uris: [CALLBACK], cmaster_shared: true, cmaster_owner: { id: 'boss', name: '老板' } });
    expect(r.status).toBe(201);
    expect(r.body.cmaster_shared).toBe(false);
    expect(r.body.cmaster_registration).toBe('dcr');
    expect(r.body.cmaster_owner).toBeUndefined();
  });

  it('全局数量达到上限后拒绝注册', async () => {
    await h.close();
    h = await startOAuthHarness({ dcrMaxClients: 2 });
    expect((await register({ redirect_uris: [CALLBACK] })).status).toBe(201);
    expect((await register({ redirect_uris: [CALLBACK] })).status).toBe(201);
    expect((await register({ redirect_uris: [CALLBACK] })).status).toBe(403);
  });

  it('同一用户授权的 DCR 客户端达到上限后，确认页说明原因并拒绝', async () => {
    await h.close();
    h = await startOAuthHarness({ dcrMaxPerUser: 1 });
    await connectWithOAuth(new ToolOAuthProvider());
    const second = new ToolOAuthProvider();
    const t = new StreamableHTTPClientTransport(new URL(h.resource), { authProvider: second });
    await expect(new Client({ name: 'x', version: '1' }).connect(t)).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(authorizeInBrowser(h, new Browser(h.url), second.lastAuthorizationUrl!.toString())).rejects.toThrow(/动态注册的客户端太多|403/);
  });
});

describe('预注册的服务端平台（机密客户端）', () => {
  function pkce() {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
  }

  async function authorizeCode(clientId: string, redirect: string, extra: Record<string, string> = {}, userId = 'owner1') {
    const p = pkce();
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: 'cmaster.capability.read cmaster.run', code_challenge: p.challenge, code_challenge_method: 'S256', state: 'st', resource: h.resource, ...extra });
    let html = '';
    const cb = await authorizeInBrowser(h, new Browser(h.url), `${h.issuer}/auth?${q}`, { userId, onConsentPage: (x) => (html = x) });
    return { code: cb.searchParams.get('code')!, verifier: p.verifier, html, cb };
  }

  it('client_secret_basic 换令牌；库里只有密钥摘要；错误密钥被拒；共享客户端在确认页与令牌里都有标记', async () => {
    const redirect = 'https://dh-platform.example.internal/oauth/callback';
    const reg = await registerClient(h.store, {
      clientId: 'dh-ops',
      name: '运维数字人',
      kind: 'confidential',
      redirectUris: [redirect],
      shared: true,
      owner: { id: 'owner1', name: '王五' },
      platform: '数字人平台',
    });
    expect(JSON.stringify(h.store.dump())).not.toContain(reg.clientSecret!);

    const { code, verifier, html } = await authorizeCode('dh-ops', redirect);
    expect(html).toContain('这是共享客户端（团队数字人）');
    expect(html).toContain('平台：数字人平台');
    expect(html).toContain('负责人：王五');
    expect(html).toContain('已登记');

    const tokenBody = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier, resource: h.resource });
    const bad = await fetch(`${h.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from('dh-ops:wrong').toString('base64')}` },
      body: tokenBody,
    });
    expect(bad.status).toBe(401);

    const { code: code2, verifier: v2 } = await authorizeCode('dh-ops', redirect);
    const ok = await fetch(`${h.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`dh-ops:${reg.clientSecret}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: code2, redirect_uri: redirect, code_verifier: v2, resource: h.resource }),
    });
    expect(ok.status).toBe(200);
    const tokens = (await ok.json()) as { access_token: string };
    expect(decodeJwt(tokens.access_token)).toMatchObject({ sub: 'owner1', client_id: 'dh-ops', cmaster: { reg: 'registered', shared: true, client_name: '运维数字人' } });
  });

  it('授权请求缺 PKCE、resource 不对、回调地址未登记：都被拒绝', async () => {
    const redirect = 'https://platform.example.internal/cb';
    await registerClient(h.store, { clientId: 'plat', name: '平台', kind: 'confidential', redirectUris: [redirect] });
    const base = { client_id: 'plat', redirect_uri: redirect, response_type: 'code', scope: 'cmaster.capability.read', state: 's', resource: h.resource };
    const p = pkce();

    const noPkce = await new Browser(h.url).go(`${h.issuer}/auth?${new URLSearchParams(base)}`);
    expect(noPkce.external?.searchParams.get('error')).toBe('invalid_request');

    const wrongResource = await new Browser(h.url).go(`${h.issuer}/auth?${new URLSearchParams({ ...base, code_challenge: p.challenge, code_challenge_method: 'S256', resource: 'https://openapi.example.internal' })}`);
    expect(wrongResource.external?.searchParams.get('error')).toBe('invalid_target');

    const badRedirect = await new Browser(h.url).go(`${h.issuer}/auth?${new URLSearchParams({ ...base, code_challenge: p.challenge, code_challenge_method: 'S256', redirect_uri: 'https://evil.example/cb' })}`);
    expect(badRedirect.external).toBeUndefined();
    expect(badRedirect.html).toContain('客户端的回调地址没有登记');
  });

  it('不带 resource：授权端点直接说明原因，不签发不绑定受众的令牌（设计 4.3）', async () => {
    const redirect = 'https://platform.example.internal/cb';
    await registerClient(h.store, { clientId: 'plat2', name: '平台', kind: 'confidential', redirectUris: [redirect] });
    const p = pkce();
    const q = new URLSearchParams({ client_id: 'plat2', redirect_uri: redirect, response_type: 'code', scope: 'cmaster.capability.read', state: 's', code_challenge: p.challenge, code_challenge_method: 'S256' });
    const page = await new Browser(h.url).go(`${h.issuer}/auth?${q}`);
    expect(page.status).toBe(400);
    expect(page.html).toContain('没有指定 CMASTER MCP 端点');

    // 授权端点不接受 POST（oidc-provider 默认关闭），GET 检查覆盖全部授权请求；令牌端点另有兜底
    const post = await new Browser(h.url).go(`${h.issuer}/auth`, { method: 'POST', form: Object.fromEntries(q) });
    expect(post.status).toBe(404);
  });
});

describe('登录交接（设计 3.4.4（1））', () => {
  it('交接码只能用一次；交互 ID 不符被拒', async () => {
    const provider = new ToolOAuthProvider();
    const t = new StreamableHTTPClientTransport(new URL(h.resource), { authProvider: provider });
    await expect(new Client({ name: 'x', version: '1' }).connect(t)).rejects.toBeInstanceOf(UnauthorizedError);
    const browser = new Browser(h.url);
    const r = await browser.go(provider.lastAuthorizationUrl!.toString());
    const interactionId = new URL(r.url).searchParams.get('interaction_id')!;

    const code = h.devHandoff.issue(interactionId, { userId: 'u123' });
    const ok = await browser.go('/consent/handoff', { method: 'POST', form: { code, interaction_id: interactionId } });
    expect(ok.html).toContain('授权并返回客户端');
    const again = await browser.go('/consent/handoff', { method: 'POST', form: { code, interaction_id: interactionId } });
    expect(again.status).toBe(400);
    expect(again.html).toContain('只能用一次');

    const other = h.devHandoff.issue('another-interaction-id', { userId: 'u123' });
    const mismatch = await browser.go('/consent/handoff', { method: 'POST', form: { code: other, interaction_id: interactionId } });
    expect(mismatch.status).toBe(400);
    await h.audit.flush();
    expect(h.auditStore.rows.filter((x) => x.eventType === 'login_handoff' && x.decision === 'deny').map((x) => x.reasonCode)).toEqual(['invalid_or_used', 'interaction_mismatch']);
  });

  it('别人拿到交互 ID 也不能把自己的登录塞进去（login CSRF）：只有发起授权的浏览器能完成登录', async () => {
    const provider = new ToolOAuthProvider();
    const t = new StreamableHTTPClientTransport(new URL(h.resource), { authProvider: provider });
    await expect(new Client({ name: 'x', version: '1' }).connect(t)).rejects.toBeInstanceOf(UnauthorizedError);
    const victim = new Browser(h.url);
    const r = await victim.go(provider.lastAuthorizationUrl!.toString());
    const interactionId = new URL(r.url).searchParams.get('interaction_id')!;

    // 攻击者用自己的身份拿到绑定受害者交互 ID 的交接码，在自己的浏览器里提交
    const attackerCode = h.devHandoff.issue(interactionId, { userId: 'attacker' });
    const attacker = await new Browser(h.url).go('/consent/handoff', { method: 'POST', form: { code: attackerCode, interaction_id: interactionId } });
    expect(attacker.status).toBe(400);
    expect(attacker.html).toContain('登录交接失败');

    // 受害者正常登录不受影响，确认页上是自己的账号
    const code = h.devHandoff.issue(interactionId, { userId: 'u123', userName: '张三' });
    const ok = await victim.go('/consent/handoff', { method: 'POST', form: { code, interaction_id: interactionId } });
    expect(ok.html).toContain('授权并返回客户端');
    expect(ok.html).toContain('张三');
    expect(ok.html).not.toContain('attacker');
  });

  it('开发模拟认证服务只接受本服务的回调地址', async () => {
    const r = await fetch(`${h.url}/dev/mcp-handoff?interaction_id=abcdefghijkl&callback=${encodeURIComponent('https://evil.example/cb')}`);
    expect(r.status).toBe(400);
  });
});

describe('吊销与停用', () => {
  it('停用客户端：/mcp 立即 401，刷新也失败', async () => {
    const provider = new ToolOAuthProvider();
    await connectWithOAuth(provider);
    await h.store.setClientDisabled(provider.info!.client_id, { by: 'admin', reason: '测试停用' });
    const mcp = await fetch(h.resource, {
      method: 'POST',
      headers: { authorization: `Bearer ${provider.saved!.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      // 写操作每次都查吊销状态（只读按 60 秒缓存，设计 4.3）
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_run', arguments: { runId: 'r1', reason: 'x' } } }),
    });
    expect(mcp.status).toBe(401);
    const refresh = await fetch(`${h.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: provider.saved!.refresh_token!, client_id: provider.info!.client_id }),
    });
    expect(refresh.status).toBe(401);
  });

  it('用户维度吊销：之前签发的访问令牌失效', async () => {
    const provider = new ToolOAuthProvider();
    await connectWithOAuth(provider);
    await h.store.setUserRevokedAt('u123', Math.floor(Date.now() / 1000) + 1, '离职');
    const mcp = await fetch(h.resource, {
      method: 'POST',
      headers: { authorization: `Bearer ${provider.saved!.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_run', arguments: { runId: 'r1', reason: 'x' } } }),
    });
    expect(mcp.status).toBe(401);
  });
});

describe('元数据与页面', () => {
  it('RFC 8414 元数据：issuer、S256、iss 参数、注册端点；不提供 userinfo 与内省', async () => {
    const res = await fetch(`${h.url}/.well-known/oauth-authorization-server/oauth`);
    expect(res.status).toBe(200);
    const m = (await res.json()) as Record<string, unknown>;
    expect(m).toMatchObject({
      issuer: h.issuer,
      authorization_endpoint: `${h.issuer}/auth`,
      token_endpoint: `${h.issuer}/token`,
      revocation_endpoint: `${h.issuer}/token/revocation`,
      registration_endpoint: `${h.issuer}/reg`,
      jwks_uri: `${h.issuer}/jwks`,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
    expect(m.userinfo_endpoint).toBeUndefined();
    expect(m.introspection_endpoint).toBeUndefined();
    expect(m.scopes_supported).toEqual(expect.arrayContaining(['cmaster.capability.read', 'cmaster.run']));
  });

  it('JWKS 只发布公钥', async () => {
    const jwks = (await (await fetch(`${h.issuer}/jwks`)).json()) as { keys: Array<Record<string, unknown>> };
    expect(jwks.keys.length).toBe(1);
    expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256' });
    expect(jwks.keys[0]!.d).toBeUndefined();
  });

  it('确认页带安全头，静态资源可取，过期的交互给出中文说明', async () => {
    const r = await fetch(`${h.url}/consent/doesnotexist0123`);
    expect(r.status).toBe(400);
    expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.text()).toContain('授权请求已过期');
    for (const f of ['cmaster-tokens.css', 'consent.css', 'theme.js', 'cmaster-mark-dark.svg']) {
      expect((await fetch(`${h.url}/consent/assets/${f}`)).status).toBe(200);
    }
    expect((await fetch(`${h.url}/consent/assets/..%2Fpackage.json`)).status).toBe(404);
  });

  it('CIMD：不在可信域名里的 client_id 被拒', async () => {
    await h.close();
    h = await startOAuthHarness({ cimdAllowedHosts: ['tools.example.com'] });
    const p = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ client_id: 'https://evil.example/client.json', redirect_uri: CALLBACK, response_type: 'code', scope: 'cmaster.capability.read', code_challenge: createHash('sha256').update(p).digest('base64url'), code_challenge_method: 'S256', resource: h.resource });
    const r = await new Browser(h.url).go(`${h.issuer}/auth?${q}`);
    expect(r.external).toBeUndefined();
    expect(r.html).toContain('没有登记');
  });
});

describe('审计失败时不签发令牌（设计 11.5）', () => {
  it('令牌端点审计写入失败：返回 503，不交出令牌', async () => {
    const provider = new ToolOAuthProvider();
    const t = new StreamableHTTPClientTransport(new URL(h.resource), { authProvider: provider });
    await expect(new Client({ name: 'x', version: '1' }).connect(t)).rejects.toBeInstanceOf(UnauthorizedError);
    const cb = await authorizeInBrowser(h, new Browser(h.url), provider.lastAuthorizationUrl!.toString());
    h.auditStore.failing = true;
    const res = await fetch(`${h.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: cb.searchParams.get('code')!, redirect_uri: CALLBACK, code_verifier: provider.verifier, client_id: provider.info!.client_id, resource: h.resource }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.access_token).toBeUndefined();
    expect(body.error).toBe('temporarily_unavailable');
  });
});
