import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeJwt } from 'jose';
import { registerClient } from '../src/oauth/clients.js';
import { AuthorizationRequiredError, CmasterPlatformClient, MemoryTokenStore } from '../examples/ts-platform-client/cmasterPlatformClient.js';
import { Browser, type OAuthHarness, authorizeInBrowser, startOAuthHarness } from './oauthHarness.js';

const REDIRECT = 'https://agent-platform.example.internal/cmaster/callback';
let h: OAuthHarness;
let store: MemoryTokenStore;
let platform: CmasterPlatformClient;

beforeEach(async () => {
  h = await startOAuthHarness();
  const reg = await registerClient(h.store, { clientId: 'agent-platform', name: '运维智能体平台', kind: 'confidential', redirectUris: [REDIRECT], platform: '运维智能体平台' });
  store = new MemoryTokenStore();
  platform = new CmasterPlatformClient({ mcpUrl: h.resource, clientId: reg.clientId, clientSecret: reg.clientSecret!, redirectUri: REDIRECT, store, clientName: '运维智能体平台' });
});
afterEach(async () => {
  await h.close();
});

async function authorizeUser(userKey: string, userId = userKey) {
  const url = await platform.beginAuthorization(userKey);
  const cb = await authorizeInBrowser(h, new Browser(h.url), url, { userId, userName: userId });
  expect(cb.origin + cb.pathname).toBe(REDIRECT);
  return cb;
}

describe('TypeScript 参考客户端（服务端平台，TS SDK 1.32.2）', () => {
  it('预注册机密客户端：授权码 + PKCE + resource + client_secret_basic → 代表用户调用 MCP', async () => {
    const url = new URL(await platform.beginAuthorization('alice'));
    expect(url.searchParams.get('resource')).toBe(h.resource);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toBe('cmaster.capability.read cmaster.run');

    const cb = await authorizeInBrowser(h, new Browser(h.url), url.toString(), { userId: 'alice' });
    const done = await platform.completeAuthorization({ code: cb.searchParams.get('code'), state: cb.searchParams.get('state'), iss: cb.searchParams.get('iss') });
    expect(done.userKey).toBe('alice');
    expect(decodeJwt(store.tokens.get('alice')!.access_token)).toMatchObject({ sub: 'alice', client_id: 'agent-platform', cmaster: { reg: 'registered' } });

    const client = await platform.connect('alice');
    const res = await client.callTool({ name: 'search_capabilities', arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
    // 没有走 DCR
    expect(h.auditStore.rows.some((r) => r.eventType === 'client_registered')).toBe(false);
  });

  it('没授权过的用户：connect 抛 AuthorizationRequiredError 并给出授权地址', async () => {
    const err = await platform.connect('bob').catch((e) => e);
    expect(err).toBeInstanceOf(AuthorizationRequiredError);
    expect(new URL(err.authorizationUrl).searchParams.get('client_id')).toBe('agent-platform');
  });

  it('访问令牌失效时 SDK 用刷新令牌自动续上', async () => {
    const cb = await authorizeUser('alice');
    await platform.completeAuthorization({ code: cb.searchParams.get('code'), state: cb.searchParams.get('state'), iss: cb.searchParams.get('iss') });
    const before = store.tokens.get('alice')!;
    store.tokens.set('alice', { ...before, access_token: 'expired.invalid.token' });
    const client = await platform.connect('alice');
    expect((await client.callTool({ name: 'search_capabilities', arguments: {} })).isError).toBeFalsy();
    expect(store.tokens.get('alice')!.refresh_token).not.toBe(before.refresh_token);
    await client.close();
  });

  it('回调校验：iss 不对、state 重放都被拒绝', async () => {
    const cb = await authorizeUser('alice');
    const params = { code: cb.searchParams.get('code'), state: cb.searchParams.get('state'), iss: 'https://evil.example/oauth' };
    await expect(platform.completeAuthorization(params)).rejects.toThrow(/iss/);
    // 上一次已经消耗了 state
    await expect(platform.completeAuthorization({ ...params, iss: cb.searchParams.get('iss') })).rejects.toThrow(/不存在或已过期/);
    await expect(platform.completeAuthorization({ error: 'access_denied' })).rejects.toThrow(/没有授权/);
  });

  it('撤销：授权在 CMASTER 失效，之后 connect 要求重新授权；用户在 CMASTER 撤销后也一样', async () => {
    const cb = await authorizeUser('alice');
    await platform.completeAuthorization({ code: cb.searchParams.get('code'), state: cb.searchParams.get('state'), iss: cb.searchParams.get('iss') });
    const grantId = decodeJwt(store.tokens.get('alice')!.access_token).grant_id as string;
    await platform.revoke('alice');
    expect(await h.store.find('Grant', grantId)).toBeUndefined();
    await expect(platform.connect('alice')).rejects.toBeInstanceOf(AuthorizationRequiredError);

    const cb2 = await authorizeUser('alice');
    await platform.completeAuthorization({ code: cb2.searchParams.get('code'), state: cb2.searchParams.get('state'), iss: cb2.searchParams.get('iss') });
    const grant2 = decodeJwt(store.tokens.get('alice')!.access_token).grant_id as string;
    const r = await fetch(`${h.internalUrl}/internal/grants/${grant2}/revoke`, { method: 'POST', headers: { 'x-user-info': JSON.stringify({ loginName: 'alice', buId: 'BU01', gatewayType: 'web', structId: 'S100' }) } });
    expect(r.status).toBe(204);
    await expect(platform.connect('alice')).rejects.toBeInstanceOf(AuthorizationRequiredError);
    expect(store.tokens.has('alice')).toBe(false);
  });
});
