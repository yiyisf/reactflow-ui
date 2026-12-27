import { describe, expect, it } from 'vitest';
import { HttpGovernanceClient, parseUserInfoHeader, userInfoHeader } from '../src/governance/client.js';
import { HandoffRejectedError, HandoffUnavailableError, HttpHandoffBackend } from '../src/auth/handoff.js';
import { GovernanceError, GovernanceUnavailableError, type CallerContext } from '../src/governance/types.js';
import { KillSwitchCache } from '../src/governance/killSwitch.js';
import { MockGovernanceClient } from '../src/governance/mock.js';
import { RateLimiter } from '../src/policy/rateLimit.js';
import { MemoryRevocationStore, RevocationChecker, RevocationUnavailableError } from '../src/auth/revocation.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';

const caller: CallerContext = {
  userId: 'u123',
  buId: 'BU01',
  structId: 'S100',
  clientId: 'client-a',
  clientName: '运维数字人',
  registration: 'registered',
  shared: true,
  grantId: 'grant-1',
  scopes: ['cmaster.capability.read', 'cmaster.run'],
  tokenJti: 'jti-1',
  requestId: 'req-1',
  traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
};

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    return respond(String(url), init!);
  }) as typeof fetch;
  return { f, calls };
}

const gov = (f: typeof fetch, timeoutMs = 1000) => new HttpGovernanceClient({ baseUrl: 'http://gov/', userHeader: 'X-User-Info', gatewayType: 'mcp', timeoutMs, fetch: f });
const WF = { workflowId: 'wf-1', workflowName: 'app_ops_restart_service', workflowVersion: 1, correlationId: 'mcp-abc', status: 'RUNNING', startTime: 1_700_000_000_000, endTime: 0, output: {} };

describe('治理服务 HTTP 客户端', () => {
  it('X-User-Info 是 JSON（loginName、buId、gatewayType=mcp、structId），其余身份头来自调用上下文，不转发访问令牌', async () => {
    const { f, calls } = fakeFetch(() => Response.json({ items: [] }));
    await gov(f).searchCapabilities(caller, { query: '重启' });
    const { url, init } = calls[0]!;
    expect(url).toBe('http://gov/internal/mcp/capabilities/search');
    const h = init.headers as Record<string, string>;
    expect(JSON.parse(h['x-user-info']!)).toEqual({ loginName: 'u123', buId: 'BU01', gatewayType: 'mcp', structId: 'S100' });
    expect(h).toMatchObject({
      'x-cmaster-client-id': 'client-a',
      'x-cmaster-client-name': encodeURIComponent('运维数字人'),
      'x-cmaster-client-registration': 'registered',
      'x-cmaster-client-shared': 'true',
      'x-cmaster-grant-id': 'grant-1',
      'x-cmaster-scope': 'cmaster.capability.read cmaster.run',
      'x-cmaster-token-jti': 'jti-1',
      'x-request-id': 'req-1',
      traceparent: caller.traceparent,
    });
    expect(Object.keys(h).some((k) => k.toLowerCase() === 'authorization' || k.toLowerCase() === 'x-user-id')).toBe(false);
    expect(JSON.parse(init.body as string)).toEqual({ query: '重启' });
  });

  it('X-User-Info 只含 ASCII（非 ASCII 转义），数字型组织 ID 原样保留；内部接口能解析回来', () => {
    const v = userInfoHeader({ userId: 'zhang.san', buId: 12, structId: '研发部' }, 'mcp');
    expect(/^[\x20-\x7e]+$/.test(v)).toBe(true);
    expect(JSON.parse(v)).toEqual({ loginName: 'zhang.san', buId: 12, gatewayType: 'mcp', structId: '研发部' });
    expect(parseUserInfoHeader(v)?.loginName).toBe('zhang.san');
    expect(parseUserInfoHeader('u123')).toBeUndefined();
    expect(parseUserInfoHeader('{"buId":1}')).toBeUndefined();
  });

  it('启动运行：Conductor 原生 POST /api/workflow，返回纯文本 workflowId；平台自报信息只放在单独的请求头', async () => {
    const { f, calls } = fakeFetch(() => new Response('wf-1', { headers: { 'content-type': 'text/plain' } }));
    const id = await gov(f).startWorkflow(
      caller,
      { name: 'app_ops_restart_service', version: 1, input: { appId: 'a' }, correlationId: 'mcp-abc' },
      { planId: 'plan_1', untrusted: { requester: '李四' } },
    );
    expect(id).toBe('wf-1');
    expect(calls[0]!.url).toBe('http://gov/api/workflow');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ name: 'app_ops_restart_service', version: 1, input: { appId: 'a' }, correlationId: 'mcp-abc' });
    const sent = calls[0]!.init.headers as Record<string, string>;
    expect(sent['x-cmaster-plan-id']).toBe('plan_1');
    expect(JSON.parse(decodeURIComponent(sent['x-cmaster-untrusted']!))).toEqual({ requester: '李四' });
    await expect(gov(fakeFetch(() => new Response('<html>', { status: 200 })).f).startWorkflow(caller, { name: 'n', version: 1, input: {}, correlationId: 'c' }, { planId: 'p' })).rejects.toBeInstanceOf(
      GovernanceUnavailableError,
    );
  });

  it('查询、按 correlationId 查询、终止：Conductor 原生路径；路径参数编码', async () => {
    const { f, calls } = fakeFetch((url, init) => (init.method === 'DELETE' ? new Response(null, { status: 200 }) : url.includes('/correlated/') ? Response.json([WF]) : Response.json(WF)));
    const c = gov(f);
    expect(await c.getWorkflow(caller, '../admin')).toMatchObject({ workflowId: 'wf-1', status: 'RUNNING', startTime: 1_700_000_000_000, endTime: undefined });
    expect(await c.findByCorrelationId(caller, 'app_ops_restart_service', 'mcp-abc')).toHaveLength(1);
    await c.terminateWorkflow(caller, 'wf-1', '取消 & 原因');
    expect(calls.map((x) => `${x.init.method} ${x.url}`)).toEqual([
      'GET http://gov/api/workflow/..%2Fadmin?includeTasks=false',
      'GET http://gov/api/workflow/app_ops_restart_service/correlated/mcp-abc?includeClosed=true&includeTasks=false',
      `DELETE http://gov/api/workflow/wf-1?reason=${encodeURIComponent('取消 & 原因')}`,
    ]);
  });

  it('4xx 带已知错误码时抛 GovernanceError；Conductor 的 404 视为 not_found；其他情况一律视为不可用', async () => {
    const mk = (r: Response) => gov(fakeFetch(() => r).f);
    await expect(mk(Response.json({ code: 'frozen', message: '已急停', nextStep: '等解除' }, { status: 423 })).getWorkflow(caller, 'r')).rejects.toMatchObject({
      name: 'GovernanceError',
      code: 'frozen',
      nextStep: '等解除',
    });
    await expect(mk(Response.json({ status: 404, message: 'Workflow not found' }, { status: 404 })).getWorkflow(caller, 'r')).rejects.toMatchObject({ code: 'not_found' });
    await expect(mk(Response.json({ code: 'plan_stale', message: 'x' }, { status: 409 })).getWorkflow(caller, 'r')).rejects.toBeInstanceOf(GovernanceUnavailableError);
    await expect(mk(Response.json({ code: 'weird', message: 'x' }, { status: 400 })).getWorkflow(caller, 'r')).rejects.toBeInstanceOf(GovernanceUnavailableError);
    await expect(mk(new Response('oops', { status: 502 })).getWorkflow(caller, 'r')).rejects.toBeInstanceOf(GovernanceUnavailableError);
    await expect(mk(new Response('not json', { status: 200 })).getWorkflow(caller, 'r')).rejects.toBeInstanceOf(GovernanceUnavailableError);
    await expect(mk(Response.json({ workflowId: 'w', status: 'WEIRD' })).getWorkflow(caller, 'r')).rejects.toBeInstanceOf(GovernanceUnavailableError);
    await expect(mk(Response.json({ capabilityId: 'x', version: 1 })).getCapability(caller, 'x')).rejects.toBeInstanceOf(GovernanceUnavailableError);
    const err = await mk(Response.json({ code: 'forbidden', message: '没有开放' }, { status: 403 })).getWorkflow(caller, 'r').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GovernanceError);
  });

  it('网络错误与超时视为不可用', async () => {
    await expect(gov(fakeFetch(() => Promise.reject(new TypeError('fetch failed'))).f).getKillSwitches()).rejects.toBeInstanceOf(GovernanceUnavailableError);
    const slow = (async (_u: string, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    await expect(gov(slow, 20).getKillSwitches()).rejects.toBeInstanceOf(GovernanceUnavailableError);
  });

  it('服务级调用（急停状态）不带用户身份头', async () => {
    const { f, calls } = fakeFetch(() => Response.json({ version: 1, global: { active: false, keepReadOnly: true }, clientIds: [], userIds: [], capabilityIds: [] }));
    await gov(f).getKillSwitches();
    expect(Object.keys(calls[0]!.init.headers as object)).toEqual(['accept']);
  });
});

describe('登录交接兑换', () => {
  const backend = (r: Response) => new HttpHandoffBackend({ entryUrl: 'https://login/mcp-handoff', redeemUrl: 'http://auth/redeem', timeoutMs: 1000, fetch: fakeFetch(() => r).f });
  it('兑换结果必须带 buId 与 structId（写入 X-User-Info）', async () => {
    const ok = await backend(Response.json({ userId: 'u1', buId: 'BU01', structId: 300, authTime: 1, amr: ['pwd'] })).redeem('c', 'i');
    expect(ok).toMatchObject({ userId: 'u1', buId: 'BU01', structId: 300 });
    await expect(backend(Response.json({ userId: 'u1', authTime: 1 })).redeem('c', 'i')).rejects.toBeInstanceOf(HandoffUnavailableError);
    await expect(backend(Response.json({ reason: 'expired' }, { status: 400 })).redeem('c', 'i')).rejects.toBeInstanceOf(HandoffRejectedError);
  });
});

describe('急停缓存', () => {
  it('拉取失败且超过 staleAfterMs：写拒绝（unknown_state），只读放行', async () => {
    let now = 0;
    const gov = new MockGovernanceClient();
    const ks = new KillSwitchCache(gov, { intervalMs: 5000, staleAfterMs: 30_000, now: () => now });
    await ks.refresh();
    expect(ks.check(caller, true)).toEqual({ allowed: true });
    gov.unavailable = true;
    now = 31_000;
    await ks.refresh();
    expect(ks.check(caller, true)).toEqual({ allowed: false, reason: 'unknown_state' });
    expect(ks.check(caller, false)).toEqual({ allowed: true });
  });

  it('从未拉取成功时写拒绝', () => {
    const ks = new KillSwitchCache(new MockGovernanceClient(), { intervalMs: 5000, staleAfterMs: 30_000 });
    expect(ks.check(caller, true)).toEqual({ allowed: false, reason: 'unknown_state' });
  });
});

describe('频率限制', () => {
  it('按分钟窗口计数，窗口切换后恢复', () => {
    let now = 60_000;
    const rl = new RateLimiter({ userReadPerMinute: 2, userWritePerMinute: 1, clientPerMinute: 3, now: () => now });
    expect(rl.hit('u', 'c', false).allowed).toBe(true);
    expect(rl.hit('u', 'c', false).allowed).toBe(true);
    expect(rl.hit('u', 'c', false)).toMatchObject({ allowed: false, scope: 'user' });
    expect(rl.hit('u', 'c', true).allowed).toBe(true);
    expect(rl.hit('u2', 'c', false)).toMatchObject({ allowed: false, scope: 'client' });
    now = 120_000;
    expect(rl.hit('u', 'c', true).allowed).toBe(true);
  });
});

describe('吊销检查', () => {
  it('只读走缓存，写每次查存储；存储故障时只读用旧结果，写拒绝', async () => {
    let now = 0;
    const store = new MemoryRevocationStore();
    const rc = new RevocationChecker(store, { readCacheMs: 60_000, now: () => now });
    const s = { userId: 'u', grantId: 'g', clientId: 'c', issuedAt: 100 };
    expect(await rc.check(s, false)).toBeNull();
    store.grants.add('g');
    expect(await rc.check(s, false)).toBeNull();
    expect(await rc.check(s, true)).toBe('grant');
    now = 61_000;
    store.unavailable = true;
    expect(await rc.check(s, false)).toBe('grant');
    await expect(rc.check(s, true)).rejects.toBeInstanceOf(RevocationUnavailableError);
  });
});

describe('配置', () => {
  const base = {
    CMASTER_MCP_PUBLIC_URL: 'https://cmaster-mcp.example.internal',
    GOVERNANCE_BASE_URL: 'http://gov:8080',
    AUDIT_DATABASE_URL: 'postgres://x',
    AUDIT_READ_DATABASE_URL: 'postgres://x-read',
    OAUTH_DATABASE_URL: 'postgres://y',
    CMASTER_MCP_SIGNING_JWKS: '{"keys":[]}',
    CMASTER_MCP_COOKIE_KEYS: 'k'.repeat(32),
    AUTH_HANDOFF_ENTRY_URL: 'https://login.example.internal/mcp-handoff',
    AUTH_HANDOFF_REDEEM_URL: 'http://auth:8080/internal/mcp-handoff/redeem',
  };

  it('生产配置：派生 resource、issuer、JWKS 与 Host 白名单', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      resourceUrl: 'https://cmaster-mcp.example.internal/mcp',
      issuer: 'https://cmaster-mcp.example.internal/oauth',
      allowedHosts: ['cmaster-mcp.example.internal'],
      rateLimit: { userReadPerMinute: 60, userWritePerMinute: 10, clientPerMinute: 600, systemReadPerMinute: 600, systemWritePerMinute: 60 },
      system: { enabled: false, port: 8082, gatewayType: 'openAPI', allowedHosts: ['cmaster-mcp.example.internal'] },
      governance: { userHeader: 'X-User-Info', gatewayType: 'mcp' },
    });
  });

  it('非开发模式禁止模拟实现与 HTTP 对外地址；生产环境禁止开发模式', () => {
    expect(() => loadConfig({ ...base, GOVERNANCE_MODE: 'mock' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, AUDIT_STORE: 'memory' })).toThrow(/AUDIT_STORE=memory/);
    expect(() => loadConfig({ ...base, CMASTER_MCP_PUBLIC_URL: 'http://x.internal' })).toThrow(/HTTPS/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', CMASTER_MCP_DEV: '1' })).toThrow(/production/);
    expect(() => loadConfig({ CMASTER_MCP_PUBLIC_URL: 'https://x' })).toThrow(/GOVERNANCE_BASE_URL[\s\S]*AUDIT_DATABASE_URL[\s\S]*OAUTH_DATABASE_URL[\s\S]*AUTH_HANDOFF_ENTRY_URL[\s\S]*签名密钥[\s\S]*COOKIE_KEYS/);
    expect(() => loadConfig({ ...base, OAUTH_STORE: 'memory' })).toThrow(/OAUTH_STORE=memory/);
    expect(() => loadConfig({ ...base, AUTH_HANDOFF_MODE: 'dev' })).toThrow(/AUTH_HANDOFF_MODE=dev/);
    expect(() => loadConfig({ ...base, CMASTER_MCP_COOKIE_KEYS: 'short' })).toThrow(/COOKIE_KEYS/);
    expect(() => loadConfig({ ...base, DCR_ALLOWED_SCOPES: 'openid' })).toThrow(/DCR_ALLOWED_SCOPES/);
    expect(() => loadConfig({ ...base, AUDIT_READ_DATABASE_URL: undefined })).toThrow(/AUDIT_READ_DATABASE_URL/);
    expect(() => loadConfig({ ...base, CMASTER_MCP_INTERNAL_PORT: '8080' })).toThrow(/INTERNAL_PORT/);
    expect(() => loadConfig({ ...base, SYSTEM_MCP_ENABLED: '1', SYSTEM_MCP_PORT: '8081' })).toThrow(/SYSTEM_MCP_PORT/);
  });

  it('开发模式可以全用模拟实现', () => {
    const c = loadConfig({ CMASTER_MCP_DEV: '1', CMASTER_MCP_PUBLIC_URL: 'http://localhost:8080', GOVERNANCE_MODE: 'mock', AUDIT_STORE: 'memory', OAUTH_STORE: 'memory', AUTH_HANDOFF_MODE: 'dev' });
    expect(c.dev).toBe(true);
    expect(c.signingJwks).toEqual({ devFile: '.dev/signing-jwks.json' });
    expect(c.cookieKeys).toBe('dev-random');
  });
});

describe('日志', () => {
  it('令牌、密钥、授权头、交接码字段打码，jti 与 ID 保留', () => {
    const lines: string[] = [];
    const log = createLogger({ write: (l) => lines.push(l) });
    log.info('x', { accessToken: 'eyJ...', client_secret: 's', authorization: 'Bearer x', code: 'abc', handoffCode: 'h', tokenJti: 'j1', clientId: 'c' });
    const rec = JSON.parse(lines[0]!);
    expect(rec).toMatchObject({ accessToken: '[redacted]', client_secret: '[redacted]', authorization: '[redacted]', code: '[redacted]', handoffCode: '[redacted]', tokenJti: 'j1', clientId: 'c' });
  });
});
