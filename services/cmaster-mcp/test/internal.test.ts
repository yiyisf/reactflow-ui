import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeJwt } from 'jose';
import { registerClient } from '../src/oauth/clients.js';
import { createLogger } from '../src/log.js';
import { type OAuthHarness, ToolOAuthProvider, connectTool, startOAuthHarness } from './oauthHarness.js';

let h: OAuthHarness;
beforeEach(async () => {
  h = await startOAuthHarness();
});
afterEach(async () => {
  await h.close();
});

async function api(method: 'GET' | 'POST', path: string, opts: { user?: string; body?: unknown; base?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch((opts.base ?? h.internalUrl) + path, {
    method,
    headers: {
      ...(opts.user ? { 'x-user-info': JSON.stringify({ loginName: opts.user, buId: 'BU01', gatewayType: 'web', structId: 'S100' }) } : {}),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function mcpStatus(token: string, write = true) {
  const res = await fetch(h.resource, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(
      write
        ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_run', arguments: { runId: 'r1', reason: 'x' } } }
        : { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    ),
  });
  return res.status;
}

async function authorize(userId = 'u123', userName = '张三') {
  const provider = new ToolOAuthProvider();
  const { client } = await connectTool(h, provider, { userId, userName });
  return { provider, client, grantId: decodeJwt(provider.saved!.access_token).grant_id as string };
}

describe('内部接口只在内部端口', () => {
  it('对外端口不提供 /internal/*', async () => {
    expect((await api('GET', '/internal/grants/mine', { user: 'u123', base: h.url })).status).toBe(404);
    expect((await api('POST', '/internal/grants/revoke-by-user', { body: { userId: 'u1', reason: 'other' }, base: h.url })).status).toBe(404);
  });

  it('缺少用户身份头时 401', async () => {
    const r = await api('GET', '/internal/grants/mine');
    expect(r.status).toBe(401);
    expect(r.body.message).toContain('X-User-Info');
  });
});

describe('我的授权（SDK AgentGrantProvider）', () => {
  it('列出授权：客户端、注册方式、范围、到期时间与最近使用', async () => {
    const { client, grantId } = await authorize();
    await client.callTool({ name: 'search_capabilities', arguments: {} });
    await h.audit.flush();
    const r = await api('GET', '/internal/grants/mine', { user: 'u123' });
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(1);
    const g = r.body[0];
    expect(g).toMatchObject({ grantId, client: { name: 'mcporter', registration: 'dcr', shared: false }, scopes: ['cmaster.capability.read', 'cmaster.run'] });
    const days = (Date.parse(g.expiresAt) - Date.parse(g.createdAt)) / 86_400_000;
    expect(Math.round(days)).toBe(30);
    expect(g.lastUsedAt).toBeTruthy();
    expect((await api('GET', '/internal/grants/mine', { user: 'someone-else' })).body).toEqual([]);
  });

  it('调用记录：只有本人与管理员能看；平台自报的请求人原样标出', async () => {
    const { client, grantId } = await authorize();
    await client.callTool({ name: 'search_capabilities', arguments: {} });
    await client.callTool({ name: 'describe_capability', arguments: { capabilityId: 'does.not.exist' } });
    await h.audit.flush();
    const mine = await api('GET', `/internal/grants/${grantId}/activity`, { user: 'u123' });
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((i: { tool: string; outcome: string }) => [i.tool, i.outcome])).toEqual([
      ['describe_capability', 'failed'],
      ['search_capabilities', 'success'],
    ]);
    expect(mine.body.items[0].reason).toBe('not_found');
    expect((await api('GET', `/internal/grants/${grantId}/activity`, { user: 'u999' })).status).toBe(404);
    expect((await api('GET', `/internal/grants/${grantId}/activity`, { user: 'admin' })).status).toBe(200);
  });

  it('撤销自己的授权：/mcp 立即失效（包括只读）；别人的授权撤销不了', async () => {
    const { provider, grantId } = await authorize();
    expect((await api('POST', `/internal/grants/${grantId}/revoke`, { user: 'u999' })).status).toBe(404);
    expect(await mcpStatus(provider.saved!.access_token, false)).toBe(200);
    expect((await api('POST', `/internal/grants/${grantId}/revoke`, { user: 'u123' })).status).toBe(204);
    expect(await mcpStatus(provider.saved!.access_token, false)).toBe(401);
    expect((await api('GET', '/internal/grants/mine', { user: 'u123' })).body).toEqual([]);
    await h.audit.flush();
    expect(h.auditStore.rows.find((r) => r.eventType === 'grant_revoked_by_user')).toMatchObject({ grantId, principalId: 'u123' });
  });
});

describe('离职 / 调岗清理：POST /internal/grants/revoke-by-user（设计 12.3.4）', () => {
  it('吊销该用户全部授权，访问令牌立即失效；幂等；之后可以重新授权', async () => {
    const a = await authorize('u-left', '赵六');
    const b = await authorize('u-left', '赵六');
    const other = await authorize('u-stay', '钱七');
    const r1 = await api('POST', '/internal/grants/revoke-by-user', { body: { userId: 'u-left', reason: 'resignation', requestId: 'hr-1' }, headers: { 'x-cmaster-caller-service': 'hr-cleanup' } });
    expect(r1).toMatchObject({ status: 200, body: { revokedGrants: 2 } });
    expect(await mcpStatus(a.provider.saved!.access_token, false)).toBe(401);
    expect(await mcpStatus(b.provider.saved!.access_token)).toBe(401);
    expect(await mcpStatus(other.provider.saved!.access_token)).toBe(200);

    const r2 = await api('POST', '/internal/grants/revoke-by-user', { body: { userId: 'u-left', reason: 'resignation', requestId: 'hr-1' } });
    expect(r2).toMatchObject({ status: 200, body: { revokedGrants: 0 } });

    // 吊销按秒记录：同一秒内新签发的令牌也算在吊销之前，等过这一秒再重新授权
    await new Promise((r) => setTimeout(r, 1100));
    const again = await authorize('u-left', '赵六');
    expect(await mcpStatus(again.provider.saved!.access_token)).toBe(200);

    await h.audit.flush();
    expect(h.auditStore.rows.find((r) => r.eventType === 'grants_revoked_by_user')).toMatchObject({ principalId: 'u-left', reasonCode: 'resignation', requestId: 'hr-1', detail: { caller: 'hr-cleanup', revokedGrants: 2 } });
  });

  it('参数不对时 400', async () => {
    expect((await api('POST', '/internal/grants/revoke-by-user', { body: { userId: 'u1', reason: 'fired' } })).status).toBe(400);
    expect((await api('POST', '/internal/grants/revoke-by-user', { body: { userId: '../x', reason: 'other' } })).status).toBe(400);
  });

  it('短时间大量吊销时告警', async () => {
    await h.close();
    const lines: string[] = [];
    h = await startOAuthHarness({ massRevocationThreshold: 1, logger: createLogger({ write: (l) => lines.push(l) }) });
    await authorize('u1');
    await authorize('u2');
    await api('POST', '/internal/grants/revoke-by-user', { body: { userId: 'u1', reason: 'transfer' } });
    expect(lines.some((l) => l.includes('mass_revocation_alert'))).toBe(false);
    await api('POST', '/internal/grants/revoke-by-user', { body: { userId: 'u2', reason: 'transfer' } });
    expect(lines.some((l) => l.includes('mass_revocation_alert'))).toBe(true);
  });
});

describe('管理员', () => {
  it('非管理员不能用管理接口；治理服务不可用时 503', async () => {
    expect((await api('GET', '/internal/admin/clients', { user: 'u123' })).status).toBe(403);
    h.governance.unavailable = true;
    expect((await api('GET', '/internal/admin/clients', { user: 'admin' })).status).toBe(503);
  });

  it('客户端列表：注册方式、负责人、授权数、状态；停用即吊销其名下授权，启用不恢复', async () => {
    await registerClient(h.store, { clientId: 'dh-ops', name: '运维数字人', kind: 'confidential', redirectUris: ['https://dh.example.internal/cb'], shared: true, owner: { id: 'owner1', name: '王五' } });
    const { provider } = await authorize();
    const dcrId = provider.info!.client_id;

    const list = await api('GET', '/internal/admin/clients', { user: 'admin' });
    expect(list.status).toBe(200);
    const byId = Object.fromEntries(list.body.map((c: { id: string }) => [c.id, c]));
    expect(byId['dh-ops']).toMatchObject({ name: '运维数字人', registration: 'registered', shared: true, owner: { id: 'owner1', name: '王五' }, status: 'active', grantCount: 0 });
    expect(byId[dcrId]).toMatchObject({ name: 'mcporter', registration: 'dcr', status: 'active', grantCount: 1 });

    expect((await api('POST', `/internal/admin/clients/${encodeURIComponent(dcrId)}/disable`, { user: 'admin', body: { reason: '' } })).status).toBe(400);
    const dis = await api('POST', `/internal/admin/clients/${encodeURIComponent(dcrId)}/disable`, { user: 'admin', body: { reason: '异常调用' } });
    expect(dis).toMatchObject({ status: 200, body: { revokedGrants: 1 } });
    expect(await mcpStatus(provider.saved!.access_token, false)).toBe(401);
    const after = await api('GET', '/internal/admin/clients', { user: 'admin' });
    expect(after.body.find((c: { id: string }) => c.id === dcrId)).toMatchObject({ status: 'disabled', grantCount: 0 });

    expect((await api('POST', `/internal/admin/clients/${encodeURIComponent(dcrId)}/enable`, { user: 'admin', body: { reason: '已排查' } })).status).toBe(204);
    expect(await mcpStatus(provider.saved!.access_token, false)).toBe(401);
    await h.audit.flush();
    expect(h.auditStore.rows.map((r) => r.eventType)).toEqual(expect.arrayContaining(['client_disabled', 'client_enabled']));
  });

  it('授权明细：按客户端、按用户过滤，带授权人；分页；管理员撤销必须带原因', async () => {
    const one = await authorize('u1', '甲');
    await authorize('u2', '乙');
    await authorize('u3', '丙');

    const all = await api('GET', '/internal/admin/grants', { user: 'admin' });
    expect(all.body.items.map((g: { user: { name: string } }) => g.user.name).sort()).toEqual(['丙', '乙', '甲']);
    const byUser = await api('GET', '/internal/admin/grants?userId=u2', { user: 'admin' });
    expect(byUser.body.items).toHaveLength(1);
    expect(byUser.body.items[0].user).toEqual({ id: 'u2', name: '乙' });
    const byClient = await api('GET', `/internal/admin/grants?clientId=${encodeURIComponent(one.provider.info!.client_id)}`, { user: 'admin' });
    expect(byClient.body.items.map((g: { grantId: string }) => g.grantId)).toEqual([one.grantId]);

    expect((await api('POST', `/internal/admin/grants/${one.grantId}/revoke`, { user: 'admin', body: {} })).status).toBe(400);
    expect((await api('POST', `/internal/admin/grants/${one.grantId}/revoke`, { user: 'admin', body: { reason: '负责人离岗' } })).status).toBe(204);
    expect(await mcpStatus(one.provider.saved!.access_token, false)).toBe(401);
    expect((await api('POST', `/internal/admin/grants/${one.grantId}/revoke`, { user: 'admin', body: { reason: '再撤一次' } })).status).toBe(404);
  });

  it('分页游标', async () => {
    let t = 1_700_000_000;
    h.store.clock = () => t++;
    for (let i = 0; i < 55; i++) {
      await h.store.upsert('Grant', `g-${String(i).padStart(2, '0')}`, { accountId: `u${i}`, clientId: 'c1', iat: t, resources: {} }, null, { accountId: `u${i}`, clientId: 'c1' });
    }
    const p1 = await api('GET', '/internal/admin/grants?clientId=c1', { user: 'admin' });
    expect(p1.body.items).toHaveLength(50);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await api('GET', `/internal/admin/grants?clientId=c1&cursor=${p1.body.nextCursor}`, { user: 'admin' });
    expect(p2.body.items.map((g: { grantId: string }) => g.grantId)).toEqual(['g-50', 'g-51', 'g-52', 'g-53', 'g-54']);
    expect(p2.body.nextCursor).toBeUndefined();
  });
});
