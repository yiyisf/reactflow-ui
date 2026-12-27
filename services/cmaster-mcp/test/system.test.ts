import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { registerClient } from '../src/oauth/clients.js';
import { type OAuthHarness, ToolOAuthProvider, connectTool, startOAuthHarness } from './oauthHarness.js';
import { rawRpc, structured } from './helpers.js';

const CAP = 'app-ops.query-instances';
const PARAMS = { appId: 'order-center', env: 'TEST' };
const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const cancel = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_run', arguments: { runId: 'r1', reason: 'x' } } };

let h: OAuthHarness;
let clients: Client[] = [];
beforeEach(async () => {
  h = await startOAuthHarness({ rateLimit: { systemReadPerMinute: 20, systemWritePerMinute: 5 } });
  h.governance.capabilities.get(CAP)!.systemAccounts = ['svc-ops', 'u123'];
});
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => {})));
  clients = [];
  await h.close();
});

/** 网关对 AK/SK 请求只写 loginName，其他留空 */
const gatewayHeader = (loginName: string, extra: Record<string, string> = {}) => ({
  'x-user-info': JSON.stringify({ loginName, buId: '', gatewayType: '', structId: '', ...extra }),
});

async function connectSystem(account: string) {
  const client = new Client({ name: 'ops-portal', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${h.systemUrl}/mcp`), { requestInit: { headers: gatewayHeader(account) } }));
  clients.push(client);
  return client;
}

async function run(client: Client, key: string, meta?: Record<string, unknown>) {
  const plan = structured(await client.callTool({ name: 'plan_capability_run', arguments: { capabilityId: CAP, params: PARAMS } }));
  return structured(
    await client.callTool({ name: 'apply_plan', arguments: { planId: plan.planId, planDigest: plan.planDigest, idempotencyKey: key }, ...(meta ? { _meta: meta } : {}) }),
  );
}

const admin = (method: string, path: string, body?: unknown) =>
  fetch(h.internalUrl + path, {
    method,
    headers: { 'x-user-info': JSON.stringify({ loginName: 'admin', buId: 'B', gatewayType: 'web', structId: 'S' }), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe('系统账号入口（设计 4.9）', () => {
  it('只有 loginName 就能完成查询、计划、执行；调用人是系统账号，请求人只作为未核实信息', async () => {
    const client = await connectSystem('svc-ops');
    expect((await client.listTools()).tools).toHaveLength(6);
    const r = await run(client, 'order-20261227-001', { 'cmaster/requester': 'zhangsan', 'cmaster/conversationId': 'c-1' });
    expect(r.status).toBe('RUNNING');
    const cm = h.governance.workflows.get(r.runId)!.input._cmaster as Record<string, any>;
    expect(cm.caller).toEqual({ type: 'system', userId: 'svc-ops', buId: '', structId: '' });
    expect(cm.via).toMatchObject({ clientId: 'system:svc-ops', grantId: 'system:svc-ops', shared: false });
    expect(cm.untrusted).toEqual({ requester: 'zhangsan', conversationId: 'c-1' });
    expect(structured(await client.callTool({ name: 'get_run', arguments: { runId: r.runId } })).status).toBe('RUNNING');

    await h.audit.flush();
    const e = h.auditStore.rows.find((x) => x.eventType === 'tool_call' && x.toolOrAction === 'apply_plan')!;
    expect(e).toMatchObject({ principalId: 'svc-ops', clientId: 'system:svc-ops' });
    expect(e.detail).toMatchObject({ registration: 'system', untrusted: { requester: 'zhangsan' } });
  });

  it('只看得到点名开放给这个账号的能力，其余按不存在处理', async () => {
    const client = await connectSystem('svc-ops');
    const found = structured(await client.callTool({ name: 'search_capabilities', arguments: {} }));
    expect(found.items.map((i: { capabilityId: string }) => i.capabilityId)).toEqual([CAP]);
    const other = await connectSystem('svc-unknown');
    expect(structured(await other.callTool({ name: 'search_capabilities', arguments: {} })).items).toEqual([]);
    expect((await other.callTool({ name: 'plan_capability_run', arguments: { capabilityId: CAP, params: PARAMS } })).isError).toBe(true);
  });

  it('与某个人同名时，两边的运行互不可见', async () => {
    const system = await connectSystem('u123');
    const { client: person } = await connectTool(h, new ToolOAuthProvider(), { userId: 'u123', userName: '张三' });
    const a = await run(system, 'same-key-0001');
    const b = await run(person, 'same-key-0001');
    expect(a.runId).not.toBe(b.runId);
    expect((await person.callTool({ name: 'get_run', arguments: { runId: a.runId } })).isError).toBe(true);
    expect((await system.callTool({ name: 'cancel_run', arguments: { runId: b.runId, reason: 'x' } })).isError).toBe(true);
  });

  it('没有身份、身份非法时 401，个人页面的请求 403；不返回 OAuth 质询', async () => {
    for (const [headers, status] of [
      [{}, 401],
      [{ 'x-user-info': 'not-json' }, 401],
      [gatewayHeader(''), 401],
      [gatewayHeader('a b|c'), 401],
      [gatewayHeader('u123', { gatewayType: 'web' }), 403],
    ] as Array<[Record<string, string>, number]>) {
      const res = await rawRpc(h.systemUrl, undefined, listTools, headers);
      expect(res.status).toBe(status);
      expect(res.headers.get('www-authenticate')).toBeNull();
    }
    expect((await rawRpc(h.systemUrl, undefined, listTools, gatewayHeader('svc-ops', { gatewayType: 'openAPI' }))).status).toBe(200);
  });

  it('对外端口不认 X-User-Info；系统账号端口不提供授权与内部接口', async () => {
    expect((await rawRpc(h.url, undefined, listTools, gatewayHeader('svc-ops'))).status).toBe(401);
    for (const path of ['/oauth/token', '/internal/admin/clients', '/.well-known/oauth-protected-resource/mcp']) {
      expect((await fetch(h.systemUrl + path, { headers: gatewayHeader('admin') })).status).toBe(404);
    }
  });

  it('管理员能看到调用过的系统账号，停用后立即拒绝，启用后恢复', async () => {
    await connectSystem('svc-ops');
    const list = async () => (await (await admin('GET', '/internal/admin/clients')).json()) as Array<Record<string, unknown>>;
    expect((await list()).find((c) => c.id === 'system:svc-ops')).toMatchObject({ name: 'svc-ops', registration: 'system', shared: false, status: 'active', grantCount: 0 });

    const path = `/internal/admin/clients/${encodeURIComponent('system:svc-ops')}`;
    expect((await admin('POST', `${path}/disable`, { reason: '异常调用' })).ok).toBe(true);
    for (const body of [listTools, cancel]) {
      const res = await rawRpc(h.systemUrl, undefined, body, gatewayHeader('svc-ops'));
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.message).toContain('停用');
    }
    expect((await list()).find((c) => c.id === 'system:svc-ops')).toMatchObject({ registration: 'system', status: 'disabled' });
    expect((await admin('POST', `${path}/enable`, { reason: '已处理' })).ok).toBe(true);
    expect((await rawRpc(h.systemUrl, undefined, cancel, gatewayHeader('svc-ops'))).status).toBe(200);
  });

  it('同名的人被吊销授权不影响系统账号', async () => {
    await h.store.setUserRevokedAt('u123', Math.floor(Date.now() / 1000), 'other');
    expect((await rawRpc(h.systemUrl, undefined, listTools, gatewayHeader('u123'))).status).toBe(200);
  });

  it('急停与单独的频率上限生效', async () => {
    const client = await connectSystem('svc-ops');
    h.governance.killSwitches = { ...h.governance.killSwitches, version: 2, clientIds: ['system:svc-ops'] };
    await h.killSwitches.refresh();
    expect(JSON.stringify(await client.callTool({ name: 'search_capabilities', arguments: {} }))).toContain('frozen');
    h.governance.killSwitches = { ...h.governance.killSwitches, version: 3, clientIds: [] };
    await h.killSwitches.refresh();
    let last: unknown;
    for (let i = 0; i < 6; i++) last = await client.callTool({ name: 'cancel_run', arguments: { runId: 'nope', reason: 'x' } });
    expect(JSON.stringify(last)).toContain('quota_exceeded');
    expect((await client.callTool({ name: 'search_capabilities', arguments: {} })).isError).toBeFalsy();
  });

  it('预注册客户端不能占用 system: 前缀', async () => {
    await expect(
      registerClient(h.store, { clientId: 'system:svc-ops', name: 'x', kind: 'confidential', redirectUris: ['https://a.internal/cb'] }),
    ).rejects.toThrow(/system:/);
  });
});
