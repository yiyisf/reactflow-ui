/**
 * Python 参考客户端（mcp==1.26.0）对真实授权服务器与 /mcp 的端到端测试。
 * 需要能 import mcp 的 Python：设置 PY_MCP_PATH 指向 `pip install --target` 的目录，或环境里已安装。没有时跳过。
 */
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { registerClient } from '../src/oauth/clients.js';
import { type OAuthHarness, startOAuthHarness } from './oauthHarness.js';

const dir = fileURLToPath(new URL('../examples/python-platform-client/', import.meta.url));
// 只连本机：去掉代理环境变量（httpx 遇到 SOCKS 代理变量需要额外的包）
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(all|http|https|no)_proxy$/i.test(k)));
env.PYTHONPATH = [process.env.PY_MCP_PATH, dir].filter(Boolean).join(':');
const python = process.env.PYTHON ?? 'python3';
const available = spawnSync(python, ['-c', 'import mcp, importlib.metadata as m; assert m.version("mcp") == "1.26.0"'], { env }).status === 0;
const REDIRECT = 'https://py-platform.example.internal/cmaster/callback';

// CI 的专门任务设置 REQUIRE_PY_CLIENT=1：装不上 mcp 时直接失败，而不是悄悄跳过
if (process.env.REQUIRE_PY_CLIENT === '1' && !available) {
  throw new Error('REQUIRE_PY_CLIENT=1，但找不到 mcp==1.26.0（检查 PY_MCP_PATH）');
}

let h: OAuthHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(python, ['smoke_test.py', ...args], { cwd: dir, env });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe.skipIf(!available)('Python 参考客户端（mcp 1.26.0）', () => {
  it('预注册机密客户端：授权、调用、刷新、撤销', async () => {
    h = await startOAuthHarness();
    const reg = await registerClient(h.store, { clientId: 'py-platform', name: 'Python 平台', kind: 'confidential', redirectUris: [REDIRECT] });
    const r = await run([h.resource, reg.clientId, reg.clientSecret!, REDIRECT, 'alice']);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
    expect(out).toMatchObject({
      search_ok: true,
      plan_status: 'ready',
      authorize_scopes: ['cmaster.capability.read cmaster.run'],
      after_refresh_ok: true,
      refresh_without_reauthorize: true,
      bad_state_rejected: true,
      revoked: true,
    });
    expect(out.tools).toHaveLength(7);
    await h.audit.flush();
    expect(h.auditStore.rows.some((x) => x.eventType === 'token_issued' && x.clientId === 'py-platform')).toBe(true);
  }, 60_000);

  it('只列只读时：Python SDK 收到 403 会重新授权升级到 cmaster.run（与 TS SDK 1.32.2 不同）', async () => {
    h = await startOAuthHarness({ scopesSupported: ['cmaster.capability.read'] });
    const reg = await registerClient(h.store, { clientId: 'py-platform', name: 'Python 平台', kind: 'confidential', redirectUris: [REDIRECT] });
    const r = await run([h.resource, reg.clientId, reg.clientSecret!, REDIRECT, 'alice', '--expect-step-up']);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
    expect(out.authorize_scopes).toEqual(['cmaster.capability.read', 'cmaster.capability.read cmaster.run']);
    expect(out).toMatchObject({ step_up: true, plan_status: 'ready' });
  }, 60_000);
});
