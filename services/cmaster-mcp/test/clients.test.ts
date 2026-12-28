import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type OAuthHarness, startOAuthHarness } from './oauthHarness.js';

let h: OAuthHarness;
beforeEach(async () => {
  h = await startOAuthHarness();
});
afterEach(async () => {
  await h.close();
});

async function api(method: string, path: string, body?: unknown, user = 'admin') {
  const res = await fetch(`${h.internalUrl}/internal/admin/clients${path}`, {
    method,
    headers: { 'x-user-info': JSON.stringify({ loginName: user, buId: 'B', gatewayType: 'web', structId: 'S' }), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}

const PLATFORM = {
  clientId: 'agent-platform',
  name: '运维智能体平台',
  kind: 'confidential',
  redirectUris: ['https://agent.example.internal/cb'],
  owner: { id: 'u9', name: '王五' },
  platform: '智能体平台',
  reason: '首批接入',
};
const register = async (over: Record<string, unknown> = {}) => api('POST', '', { ...PLATFORM, ...over });
const rotate = (body: Record<string, unknown>) => api('POST', '/agent-platform/rotate-secret', { reason: '到期轮换', ...body });

/** 用密钥请求令牌端点：客户端认证通过后才会报授权码无效（invalid_grant） */
async function secretWorks(secret: string, id = 'agent-platform') {
  const res = await fetch(`${h.issuer}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: 'nope', redirect_uri: PLATFORM.redirectUris[0]!, code_verifier: 'x'.repeat(43) }),
  });
  const { error } = (await res.json()) as { error: string };
  expect(['invalid_grant', 'invalid_client']).toContain(error);
  return error === 'invalid_grant';
}

describe('预注册客户端管理接口', () => {
  it('登记：密钥只返回一次且可用，库与审计里都没有明文', async () => {
    const r = await register();
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body.clientId).toBe('agent-platform');
    expect((Date.parse(r.body.clientSecretExpiresAt) - Date.now()) / 86_400_000).toBeCloseTo(90, 1);
    expect(await secretWorks(r.body.clientSecret)).toBe(true);
    expect(await secretWorks('wrong')).toBe(false);

    const list = await api('GET', '');
    expect(list.body[0]).toMatchObject({ id: 'agent-platform', registration: 'registered', owner: PLATFORM.owner, platform: '智能体平台', redirectUris: PLATFORM.redirectUris, secretExpiresAt: r.body.clientSecretExpiresAt });
    for (const data of [h.store.dump(), h.auditStore.rows, list.body]) expect(JSON.stringify(data)).not.toContain(r.body.clientSecret);
    expect(JSON.stringify(list.body)).not.toContain('sha256$');
    expect(h.auditStore.rows.filter((e) => e.eventType === 'client_registered').map((e) => [e.outcome, (e.detail as { actor: string }).actor])).toEqual([['started', 'admin'], ['success', 'admin']]);
  });

  it('不指定 clientId 时自动生成；公共客户端没有密钥，也不能轮换', async () => {
    expect((await register({ clientId: undefined })).body.clientId).toMatch(/^cm-/);
    const pub = await api('POST', '', { clientId: 'opencode', name: 'opencode', kind: 'public', redirectUris: ['http://127.0.0.1/cb'], reason: '本地工具' });
    expect(pub).toMatchObject({ status: 201, body: { clientId: 'opencode' } });
    expect(pub.body.clientSecret).toBeUndefined();
    expect((await api('POST', '/opencode/rotate-secret', { reason: 'x' })).status).toBe(400);
  });

  it('重复登记 409，原来的密钥不受影响', async () => {
    const first = await register();
    expect((await register({ name: '冒名' })).status).toBe(409);
    expect(await secretWorks(first.body.clientSecret)).toBe(true);
    // 并发登记同一个 ID：只有一个成功
    const both = await Promise.all([register({ clientId: 'race' }), register({ clientId: 'race' })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('轮换：并存期内新旧密钥都能用；连续轮换也不会让平台正在用的密钥失效', async () => {
    const s0 = (await register()).body.clientSecret;
    const r1 = await rotate({});
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect((Date.parse(r1.body.previousSecretValidUntil) - Date.now()) / 86_400_000).toBeCloseTo(7, 1);
    const r2 = await rotate({ overlapDays: 1 });
    for (const s of [s0, r1.body.clientSecret, r2.body.clientSecret]) expect(await secretWorks(s)).toBe(true);
    expect((await api('GET', '')).body[0].previousSecretValidUntil).toBe(r1.body.previousSecretValidUntil);
    expect((await rotate({})).status).toBe(200);
    const over = await rotate({});
    expect(over.status).toBe(409);
    expect(over.body.message).toContain('overlapDays');
  });

  it('并存期结束后旧密钥失效；overlapDays 为 0 时立即失效', async () => {
    const s0 = (await register()).body.clientSecret;
    const s1 = (await rotate({})).body.clientSecret;
    const rec = (await h.store.find('Client', 'agent-platform'))!.payload as Record<string, any>;
    const past = Math.floor(Date.now() / 1000) - 1;
    await h.store.replace('Client', 'agent-platform', rec, { ...rec, cmaster_previous_secrets: rec.cmaster_previous_secrets.map((x: object) => ({ ...x, expires_at: past })) });
    expect(await secretWorks(s0)).toBe(false);
    expect(await secretWorks(s1)).toBe(true);

    const r2 = await rotate({ overlapDays: 0, reason: '密钥泄露' });
    expect(r2.body.previousSecretValidUntil).toBeUndefined();
    expect(await secretWorks(s1)).toBe(false);
    expect(await secretWorks(r2.body.clientSecret)).toBe(true);
  });

  it('旧密钥已过期时轮换：只有新密钥可用', async () => {
    const s0 = (await register()).body.clientSecret;
    const rec = (await h.store.find('Client', 'agent-platform'))!.payload;
    await h.store.replace('Client', 'agent-platform', rec, { ...rec, client_secret_expires_at: Math.floor(Date.now() / 1000) - 10 });
    const r = await rotate({ overlapDays: 30 });
    expect(r.body.previousSecretValidUntil).toBeUndefined();
    expect(await secretWorks(s0)).toBe(false);
    expect(await secretWorks(r.body.clientSecret)).toBe(true);
  });

  it('修改：只改给出的字段，密钥不变；不能改是否共享与授权范围', async () => {
    const s0 = (await register()).body.clientSecret;
    expect((await api('PATCH', '/agent-platform', { owner: { id: 'u10', name: '赵六' }, redirectUris: ['https://new.example.internal/cb'], reason: '负责人调岗' })).status).toBe(204);
    expect((await api('GET', '')).body[0]).toMatchObject({ name: PLATFORM.name, owner: { id: 'u10', name: '赵六' }, redirectUris: ['https://new.example.internal/cb'] });
    expect(await secretWorks(s0)).toBe(true);
    for (const bad of [{ shared: true }, { scopes: ['cmaster.run'] }, {}, { redirectUris: ['http://plain.example/cb'] }]) {
      expect((await api('PATCH', '/agent-platform', { ...bad, reason: 'x' })).status).toBe(400);
    }
  });

  it.each([
    ['缺原因', { reason: undefined }],
    ['服务端平台缺负责人', { owner: undefined }],
    ['回调不是 HTTPS', { redirectUris: ['http://agent.example.internal/cb'] }],
    ['回调带 #', { redirectUris: ['https://agent.example.internal/cb#x'] }],
    ['占用 system: 前缀', { clientId: 'system:svc' }],
    ['未知范围', { scopes: ['openid'] }],
    ['共享的公共客户端', { kind: 'public', shared: true, redirectUris: ['http://127.0.0.1/cb'] }],
    ['未知字段', { client_secret: 'mine' }],
  ])('登记被拒绝：%s', async (_n, over) => {
    const r = await register(over);
    expect(r).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect((await api('GET', '')).body).toEqual([]);
  });

  it('只有管理员能用；不能操作动态注册的客户端与不存在的客户端', async () => {
    expect((await api('POST', '', PLATFORM, 'u123')).status).toBe(403);
    const dcr = await fetch(`${h.issuer}/reg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'x', redirect_uris: ['http://127.0.0.1/cb'], token_endpoint_auth_method: 'none', cmaster_previous_secrets: [{ hash: 'sha256$00', expires_at: 9e9 }] }),
    });
    expect(dcr.status).toBe(201);
    const made = (await dcr.json()) as Record<string, unknown>;
    expect(made.cmaster_previous_secrets).toBeUndefined();
    for (const id of [String(made.client_id), 'missing']) {
      expect((await api('POST', `/${id}/rotate-secret`, { reason: 'x' })).status).toBe(404);
      expect((await api('PATCH', `/${id}`, { name: 'y', reason: 'x' })).status).toBe(404);
    }
  });

  it('审计写不进去时不执行', async () => {
    const s0 = (await register()).body.clientSecret;
    h.auditStore.failing = true;
    expect((await rotate({ overlapDays: 0 })).status).toBe(503);
    expect((await register({ clientId: 'other' })).status).toBe(503);
    h.auditStore.failing = false;
    expect(await secretWorks(s0)).toBe(true);
    expect(await h.store.find('Client', 'other')).toBeUndefined();
  });
});
