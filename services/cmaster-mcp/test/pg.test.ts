/**
 * 审计库的 PostgreSQL 集成测试：迁移脚本、PgAuditStore 写入与读回、哈希链重算、只追加触发器。
 *
 * 默认用 PGlite（编译成 WASM 的 PostgreSQL）经 pg 协议的 socket 服务运行，不依赖 Docker；
 * 设置 AUDIT_TEST_DATABASE_URL 时改连真实实例（会在其 public schema 中建 t_orch_mcp_ 开头的表）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PgAuditStore } from '../src/audit/pgStore.js';
import { AuditWriter } from '../src/audit/writer.js';
import { verifyChain } from '../src/audit/chain.js';
import { PgOidcStore } from '../src/oauth/pgStore.js';
import { ClientConflictError, matchesClientSecret, registerClient, rotateClientSecret } from '../src/oauth/clients.js';
import { AlreadyConsumedError } from '../src/oauth/store.js';
import { createAdapterFactory } from '../src/oauth/adapter.js';
import { PgPlanStore } from '../src/plans/pgStore.js';
import type { PlanRecord, RunRecord } from '../src/plans/store.js';
import { PgJobStore } from '../src/jobs/store.js';
import { auditPartitionsJob, auditVerifyJob, purgeExpiredJob } from '../src/jobs/tasks.js';

let pool: pg.Pool;
let stop: () => Promise<void> = async () => {};

beforeAll(async () => {
  let url = process.env.AUDIT_TEST_DATABASE_URL;
  if (!url) {
    const { PGlite } = await import('@electric-sql/pglite');
    const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
    const db = await PGlite.create();
    const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' });
    await server.start();
    url = `postgres://postgres@${server.getServerConn()}/postgres`;
    stop = async () => {
      await server.stop();
      await db.close();
    };
  }
  // PGlite 的 socket 服务一次只服务一个连接
  pool = new pg.Pool({ connectionString: url, max: 1 });
  await pool.query(readFileSync(new URL('../migrations/001_audit.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../migrations/002_oauth.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../migrations/003_plans.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../migrations/004_jobs.sql', import.meta.url), 'utf8'));
}, 60_000);

afterAll(async () => {
  await pool?.end();
  await stop();
});

describe('审计表 t_orch_mcp_audit_event（PostgreSQL）', () => {
  it('迁移脚本可重复执行，并建好本月与之后 3 个月的分区', async () => {
    await pool.query(readFileSync(new URL('../migrations/001_audit.sql', import.meta.url), 'utf8'));
    const res = await pool.query(
      `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
       WHERE p.relname = 't_orch_mcp_audit_event' ORDER BY c.relname`,
    );
    const names = res.rows.map((r) => r.relname as string);
    expect(names).toContain('t_orch_mcp_audit_event_default');
    expect(names.filter((n) => /^t_orch_mcp_audit_event_\d{6}$/.test(n)).length).toBe(4);
  });

  it('写入、读回、重算哈希链一致；重启后接着写', async () => {
    const store = new PgAuditStore(pool);
    const w1 = new AuditWriter(store, { writer: 'cmaster-mcp:pg-test' });
    await w1.writeSync({ category: 'mcp_call', eventType: 'tool_call_started', principalId: 'u1', toolOrAction: 'apply_plan', paramsDigest: 'ab'.repeat(32), detail: { shared: true, untrusted: { requester: '李四' } } });
    w1.enqueue({ category: 'mcp_call', eventType: 'tool_call', principalId: 'u1', capabilityId: 'app-ops.restart-service', capabilityVer: 3, latencyMs: 12, decision: 'allow', resources: [{ app: 'order-service' }] });
    await w1.flush();
    const w2 = new AuditWriter(store, { writer: 'cmaster-mcp:pg-test' });
    await w2.writeSync({ category: 'auth', eventType: 'challenge_401', decision: 'deny', reasonCode: 'invalid_token' });

    const rows = await store.readChain('cmaster-mcp:pg-test');
    expect(rows.map((r) => r.writerSeq)).toEqual([1, 2, 3]);
    expect(rows[0]!.detail).toEqual({ shared: true, untrusted: { requester: '李四' } });
    expect(verifyChain(rows)).toEqual([]);
  });

  it('只追加：UPDATE、DELETE、TRUNCATE 都被拒绝', async () => {
    // 每条语句用新连接：PGlite 的 socket 服务在语句出错后会断开连接（真实 PostgreSQL 不会）
    const attempt = async (sql: string) => {
      const c = await pool.connect();
      try {
        await c.query(sql);
      } finally {
        c.release(true);
        await new Promise((r) => setTimeout(r, 300));
      }
    };
    await expect(attempt(`UPDATE public.t_orch_mcp_audit_event SET principal_id = 'x'`)).rejects.toThrow(/只允许追加/);
    await expect(attempt(`DELETE FROM public.t_orch_mcp_audit_event`)).rejects.toThrow(/只允许追加/);
    await expect(attempt(`TRUNCATE public.t_orch_mcp_audit_event`)).rejects.toThrow(/TRUNCATE/);
  });

  it('同一条链的 writer_seq 不能重复', async () => {
    const store = new PgAuditStore(pool);
    const [row] = await store.readChain('cmaster-mcp:pg-test', 1, 1);
    await expect(store.append([row!])).rejects.toThrow();
  });

  it('批量写入在一个事务里：一行失败整批回滚', async () => {
    const store = new PgAuditStore(pool);
    const before = (await pool.query(`SELECT count(*)::int AS n FROM public.t_orch_mcp_audit_event`)).rows[0].n as number;
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:batch' });
    await w.writeSync({ category: 'admin', eventType: 'x' });
    const [first] = await store.readChain('cmaster-mcp:batch');
    const bad = { ...first!, category: 'not-a-category' as never, writerSeq: 2 };
    const good = { ...first!, writerSeq: 3 };
    await expect(store.append([good, bad])).rejects.toThrow();
    const after = (await pool.query(`SELECT count(*)::int AS n FROM public.t_orch_mcp_audit_event`)).rows[0].n as number;
    expect(after).toBe(before + 1);
  });
});

describe('授权数据 t_orch_mcp_*（PostgreSQL）', () => {
  const now = () => Math.floor(Date.now() / 1000);

  it('适配器：令牌只按摘要存储，读回时补回 jti；按授权记录吊销', async () => {
    const store = new PgOidcStore(pool);
    const adapter = createAdapterFactory(store);
    const rt = adapter('RefreshToken');
    const token = 'refresh-token-plaintext-abcdefghijklmnopqrstuvwxyz';
    await rt.upsert(token, { jti: token, grantId: 'g-pg-1', accountId: 'u1', clientId: 'c1', kind: 'RefreshToken' } as never, 3600);
    const raw = await pool.query(`SELECT id, payload::text AS p FROM public.t_orch_mcp_oidc_payload WHERE model = 'RefreshToken'`);
    expect(raw.rows[0].id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(raw.rows[0].p).not.toContain(token);
    expect(await rt.find(token)).toMatchObject({ jti: token, grantId: 'g-pg-1' });

    await rt.consume(token);
    expect((await rt.find(token))?.consumed).toBeTypeOf('number');
    await expect(rt.consume(token)).rejects.toBeInstanceOf(AlreadyConsumedError);

    const grant = adapter('Grant');
    await grant.upsert('g-pg-1', { jti: 'g-pg-1', accountId: 'u1', clientId: 'c1', kind: 'Grant' } as never, 3600);
    expect((await store.listGrantsByAccount('u1')).map((g) => g.grantId)).toEqual(['g-pg-1']);
    expect(await store.listGrantIdsByClient('c1')).toEqual(['g-pg-1']);
    await rt.revokeByGrantId('g-pg-1');
    expect(await rt.find(token)).toBeUndefined();
    expect(await grant.find('g-pg-1')).toBeDefined();
  });

  it('客户端登记不覆盖已有的；修改时载荷已变则不写入', async () => {
    const store = new PgOidcStore(pool);
    const reg = await registerClient(store, { clientId: 'pg-plat', name: '平台', kind: 'confidential', redirectUris: ['https://a.example.internal/cb'], owner: { id: 'u1', name: '王五' } });
    await expect(registerClient(store, { clientId: 'pg-plat', name: '另一个', kind: 'confidential', redirectUris: ['https://b.example.internal/cb'] })).rejects.toBeInstanceOf(ClientConflictError);
    const before = (await store.find('Client', 'pg-plat'))!.payload;
    const rotated = await rotateClientSecret(store, 'pg-plat', { overlapDays: 7 });
    const after = (await store.find('Client', 'pg-plat'))!.payload;
    const client = { clientSecret: after.client_secret as string, cmaster_previous_secrets: after.cmaster_previous_secrets };
    expect(matchesClientSecret(client, reg.clientSecret!)).toBe(true);
    expect(matchesClientSecret(client, rotated.clientSecret!)).toBe(true);
    expect(await store.replace('Client', 'pg-plat', before, { ...before, client_name: '过时的修改' })).toBe(false);
    expect(await store.replace('Client', 'missing', {}, {})).toBe(false);
    expect((await store.find('Client', 'pg-plat'))!.payload).toEqual(after);
    expect((await store.listModel('Client')).find((c) => c.key === 'pg-plat')?.expiresAt).toBeNull();
    await store.destroy('Client', 'pg-plat');
  });

  it('过期记录读不到；Session 可按 uid 查', async () => {
    const store = new PgOidcStore(pool);
    const adapter = createAdapterFactory(store);
    await adapter('Session').upsert('s1', { jti: 's1', uid: 'uid-1', kind: 'Session' } as never, 600);
    expect(await adapter('Session').findByUid('uid-1')).toMatchObject({ jti: 's1', uid: 'uid-1' });
    await store.upsert('Interaction', 'old', { x: 1 }, now() - 10, {});
    expect(await store.find('Interaction', 'old')).toBeUndefined();
  });

  it('DCR 计数、客户端停用、用户吊销', async () => {
    const store = new PgOidcStore(pool);
    await store.upsert('Client', 'dcr-a', { client_id: 'dcr-a', cmaster_registration: 'dcr' }, null, { clientId: 'dcr-a' });
    await store.upsert('Client', 'reg-a', { client_id: 'reg-a', cmaster_registration: 'registered' }, null, { clientId: 'reg-a' });
    expect(await store.count('Client', { registration: 'dcr' })).toBe(1);
    expect(await store.count('Client')).toBe(2);

    await store.setClientDisabled('reg-a', { by: 'admin', reason: '测试' });
    expect(await store.getClientDisabled('reg-a')).toMatchObject({ reason: '测试' });
    await store.setClientDisabled('reg-a', null);
    expect(await store.getClientDisabled('reg-a')).toBeNull();

    await store.setUserRevokedAt('u-left', now(), '离职');
    await store.setUserRevokedAt('u-left', now() - 1000, '较早的通知');
    // 只会推后不会提前
    expect(await store.getUserRevokedAt('u-left')).toBeGreaterThanOrEqual(now() - 2);
  });
});

describe('管理查询（PostgreSQL）', () => {
  it('客户端列表、授权分页、按客户端计数、停用列表', async () => {
    const { PgOidcStore: Store } = await import('../src/oauth/pgStore.js');
    const store = new Store(pool);
    for (let i = 0; i < 5; i++) {
      await store.upsert('Grant', `pg-g-${i}`, { accountId: `pu${i % 2}`, clientId: 'pg-c1' }, null, { accountId: `pu${i % 2}`, clientId: 'pg-c1' });
    }
    const counts = await store.countGrantsByClient();
    expect(counts.get('pg-c1')).toBe(5);
    const p1 = await store.listGrants({ clientId: 'pg-c1' }, { limit: 3 });
    expect(p1.items).toHaveLength(3);
    const p2 = await store.listGrants({ clientId: 'pg-c1' }, { limit: 3, cursor: p1.nextCursor });
    expect(p2.items).toHaveLength(2);
    expect(p2.nextCursor).toBeUndefined();
    expect(new Set([...p1.items, ...p2.items].map((g) => g.key)).size).toBe(5);
    expect((await store.listGrants({ clientId: 'pg-c1', accountId: 'pu1' }, { limit: 10 })).items).toHaveLength(2);
    expect((await store.listModel('Client')).map((c) => c.key)).toEqual(expect.arrayContaining(['dcr-a', 'reg-a']));
    await store.setClientDisabled('pg-c1', { by: 'admin', reason: 'x' });
    expect((await store.listDisabledClients()).get('pg-c1')).toMatchObject({ reason: 'x' });
  });

  it('审计查询：按授权记录倒序分页，最近使用时间', async () => {
    const { PgAuditReader } = await import('../src/audit/reader.js');
    const store = new PgAuditStore(pool);
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:reader' });
    for (let i = 0; i < 3; i++) await w.writeSync({ category: 'mcp_call', eventType: 'tool_call', grantId: 'rg-1', clientId: 'rc-1', toolOrAction: `t${i}`, outcome: 'success' });
    await w.writeSync({ category: 'mcp_call', eventType: 'tool_call_started', grantId: 'rg-1', toolOrAction: 'ignored' });
    const reader = new PgAuditReader(pool);
    const p1 = await reader.activityByGrant('rg-1', { limit: 2 });
    expect(p1.items.map((i) => i.tool)).toEqual(['t2', 't1']);
    const p2 = await reader.activityByGrant('rg-1', { limit: 2, cursor: p1.nextCursor });
    expect(p2.items.map((i) => i.tool)).toEqual(['t0']);
    expect((await reader.lastUsedByGrants(['rg-1', 'none'])).has('rg-1')).toBe(true);
    expect((await reader.lastUsedByClients(['rc-1'])).get('rc-1')).toBeTruthy();
  });
});

describe('计划与运行记录（PostgreSQL）', () => {
  const snapshot = {
    capabilityId: 'app-ops.restart-service',
    capabilityVersion: 3,
    workflowName: 'app_ops_restart_service',
    workflowVersion: 1,
    riskLevel: 'L2' as const,
    approval: 'in_workflow' as const,
    outputKeys: ['restarted', 'note'],
    untrustedOutputKeys: ['note'],
  };
  const t0 = 1_765_000_000_123;
  const plan = (planId: string): PlanRecord => ({
    ...snapshot,
    planId,
    userId: 'u1',
    buId: 'BU01',
    structId: 300,
    clientId: 'c1',
    grantId: 'g1',
    params: { appId: 'order-service', env: 'TEST' },
    planDigest: 'ab'.repeat(32),
    summary: '重启',
    createdAt: t0,
    expiresAt: t0 + 1_800_000,
  });
  const run = (planId: string, idempotencyKey: string): RunRecord => ({
    ...snapshot,
    userId: 'u1',
    clientId: 'c1',
    idempotencyKey,
    planId,
    correlationId: `mcp-${planId}-${idempotencyKey}`,
    state: 'starting',
    attemptAt: t0 + 5,
    createdAt: t0 + 5,
  });

  it('迁移可重复执行；计划读回一致（毫秒时间、组织 ID 类型保留）', async () => {
    await pool.query(readFileSync(new URL('../migrations/003_plans.sql', import.meta.url), 'utf8'));
    const store = new PgPlanStore(pool);
    await store.insertPlan(plan('p1'));
    expect(await store.findPlan('p1')).toEqual(plan('p1'));
    expect(await store.findPlan('nope')).toBeUndefined();
  });

  it('登记运行与消耗计划是原子的：幂等键已用、计划已消耗都不登记', async () => {
    const store = new PgPlanStore(pool);
    await store.insertPlan(plan('p2'));
    expect(await store.claimRun(run('p2', 'k1'))).toBe('claimed');
    expect((await store.findPlan('p2'))!.consumedAt).toBe(t0 + 5);
    expect(await store.claimRun(run('p2', 'k1'))).toBe('key_taken');
    expect(await store.claimRun(run('p2', 'k2'))).toBe('plan_consumed');
    expect(await store.findRun({ userId: 'u1', clientId: 'c1', idempotencyKey: 'k2' })).toBeUndefined();
    expect(await store.findRun({ userId: 'u1', clientId: 'c1', idempotencyKey: 'k1' })).toEqual(run('p2', 'k1'));
  });

  it('接手重试只有一个请求成功；启动后按 workflowId 查得到；放弃只删还没启动的', async () => {
    const store = new PgPlanStore(pool);
    await store.insertPlan(plan('p3'));
    const r = run('p3', 'k3');
    await store.claimRun(r);
    expect(await store.retakeRun(r, r.attemptAt, t0 + 20_000)).toBe(true);
    expect(await store.retakeRun(r, r.attemptAt, t0 + 20_001)).toBe(false);
    await store.markStarted(r, 'wf-3', t0 + 20_500);
    expect(await store.findRunByWorkflowId('wf-3')).toMatchObject({ state: 'started', workflowId: 'wf-3', startedAt: t0 + 20_500, attemptAt: t0 + 20_000 });
    expect(await store.retakeRun(r, t0 + 20_000, t0 + 40_000)).toBe(false);
    await store.abandonRun(r);
    expect(await store.findRunByWorkflowId('wf-3')).toBeTruthy();

    await store.insertPlan(plan('p4'));
    const r4 = run('p4', 'k4');
    await store.claimRun(r4);
    await store.abandonRun(r4);
    expect(await store.findRun(r4)).toBeUndefined();
    expect((await store.findPlan('p4'))!.consumedAt).toBeDefined();
  });

  it('purge_expired 清理过期计划', async () => {
    await pool.query(`INSERT INTO public.t_orch_mcp_plan (plan_id, user_id, client_id, plan_digest, body, created_at, expires_at) VALUES ('old', 'u', 'c', 'd', '{}', now() - interval '3 days', now() - interval '2 days')`);
    await pool.query('SELECT public.t_orch_mcp_purge_expired()');
    expect(await new PgPlanStore(pool).findPlan('old')).toBeUndefined();
  });
});

describe('数据库命名与注释（内部规范）', () => {
  const TABLES = ['t_orch_mcp_audit_event', 't_orch_mcp_oidc_payload', 't_orch_mcp_client_status', 't_orch_mcp_user_revocation', 't_orch_mcp_plan', 't_orch_mcp_run', 't_orch_mcp_job'];

  it('表都在 public schema，名字以 t_orch_mcp_ 开头', async () => {
    const res = await pool.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname`,
    );
    expect(res.rows.map((r) => r.relname as string).sort()).toEqual([...TABLES].sort());
  });

  it('每张表、每个字段都有注释', async () => {
    const missing = await pool.query(
      `SELECT c.relname, a.attname FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname = 'public' AND c.relname = ANY($1)
         AND (obj_description(c.oid, 'pg_class') IS NULL OR col_description(c.oid, a.attnum) IS NULL)`,
      [TABLES],
    );
    expect(missing.rows).toEqual([]);
  });
});

describe('内置定时任务（PostgreSQL）', () => {
  it('租约：到期的任务只有一个实例拿到；租约过期后其他实例接手，原实例的结果被丢弃', async () => {
    const store = new PgJobStore(pool);
    expect(await store.claim('lease_test', 'pod-a', 60_000)).toEqual({ state: {} });
    expect(await store.claim('lease_test', 'pod-b', 60_000)).toBeNull();
    expect(await store.finish('lease_test', 'pod-b', { status: 'success', nextDueInMs: 0 })).toBe(false);
    expect(await store.finish('lease_test', 'pod-a', { status: 'success', state: { n: 1 }, nextDueInMs: 3_600_000 })).toBe(true);
    // 还没到期
    expect(await store.claim('lease_test', 'pod-b', 60_000)).toBeNull();

    await pool.query(`UPDATE public.t_orch_mcp_job SET next_due_at = now() - interval '1 second' WHERE job_name = 'lease_test'`);
    expect(await store.claim('lease_test', 'pod-a', 60_000)).toEqual({ state: { n: 1 } });
    // pod-a 卡住，租约过期，pod-b 接手
    await pool.query(`UPDATE public.t_orch_mcp_job SET lease_until = now() - interval '1 second' WHERE job_name = 'lease_test'`);
    expect(await store.claim('lease_test', 'pod-b', 60_000)).toEqual({ state: { n: 1 } });
    expect(await store.finish('lease_test', 'pod-a', { status: 'success', state: { n: 99 }, nextDueInMs: 0 })).toBe(false);
    expect(await store.finish('lease_test', 'pod-b', { status: 'failed', error: 'x', nextDueInMs: 300_000 })).toBe(true);

    const [row] = (await store.list()).filter((r) => r.jobName === 'lease_test');
    expect(row!.lastStatus).toBe('failed');
    // 失败不更新「最近一次完成」，保留上次成功的时间
    expect(row!.lastCompletedAt).not.toBeNull();
    const st = await pool.query(`SELECT state FROM public.t_orch_mcp_job WHERE job_name = 'lease_test'`);
    expect(st.rows[0].state).toEqual({ n: 1 });
  });

  it('purge_expired 调用清理函数并返回删除行数', async () => {
    const r = await purgeExpiredJob(pool).run({});
    expect(r.status).toBe('success');
    expect(typeof r.detail!.deleted).toBe('number');
  });

  it('audit_partitions 已建好的分区不重复建，往后多建时返回新建数量', async () => {
    expect((await auditPartitionsJob(pool, 3).run({})).detail).toEqual({ created: 0, monthsAhead: 3 });
    expect((await auditPartitionsJob(pool, 5).run({})).detail).toEqual({ created: 2, monthsAhead: 5 });
    // 出错的语句用单独的连接：PGlite 的 socket 服务在语句出错后会断开连接（真实 PostgreSQL 不会）
    const c = await pool.connect();
    try {
      await expect(auditPartitionsJob(c as unknown as pg.Pool, 13).run({})).rejects.toThrow(/months_ahead/);
    } finally {
      c.release(true);
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  it('audit_verify：首次全量、之后增量；改动 checkpoint 行或更早的行都会报警', async () => {
    let clock = Date.parse('2027-01-10T00:00:00Z');
    const job = auditVerifyJob(pool, { fullEveryMs: 7 * 86_400_000, now: () => clock });
    const store = new PgAuditStore(pool);
    const w = new AuditWriter(store, { writer: 'cmaster-mcp:verify' });
    for (let i = 0; i < 3; i++) await w.writeSync({ category: 'admin', eventType: 'verify_test', detail: { i } });

    const first = await job.run({});
    expect(first.status).toBe('success');
    expect(first.detail).toMatchObject({ full: true, problems: 0, defaultPartitionRows: 0 });
    const state = first.state as { checkpoints: Record<string, { writerSeq: number }> };
    expect(state.checkpoints['cmaster-mcp:verify']!.writerSeq).toBe(3);

    await w.writeSync({ category: 'admin', eventType: 'verify_test', detail: { i: 3 } });
    clock += 86_400_000;
    const second = await job.run(first.state!);
    expect(second).toMatchObject({ status: 'success', detail: { full: false, rowsChecked: 1, problems: 0 } });

    // 模拟有人绕过触发器改了数据（测试里用超级用户临时关掉只追加触发器）
    const tamper = async (sql: string) => {
      await pool.query('ALTER TABLE public.t_orch_mcp_audit_event DISABLE TRIGGER t_orch_mcp_audit_event_append_only');
      try {
        await pool.query(sql);
      } finally {
        await pool.query('ALTER TABLE public.t_orch_mcp_audit_event ENABLE TRIGGER t_orch_mcp_audit_event_append_only');
      }
    };
    await tamper(`UPDATE public.t_orch_mcp_audit_event SET detail = '{"i":99}' WHERE writer = 'cmaster-mcp:verify' AND writer_seq = 1`);
    clock += 86_400_000;
    // 增量只核对 checkpoint 之后的行，发现不了更早的改动
    expect((await job.run(second.state!)).status).toBe('success');
    clock += 7 * 86_400_000;
    const full = await job.run(second.state!);
    expect(full.status).toBe('alert');
    expect(full.detail).toMatchObject({ full: true });
    expect(full.message).toMatch(/cmaster-mcp:verify#1 hash_mismatch/);
    // 有问题的链不推进 checkpoint，下次继续报
    expect((full.state as typeof state).checkpoints['cmaster-mcp:verify']).toBeUndefined();

    await tamper(`UPDATE public.t_orch_mcp_audit_event SET hash = decode(repeat('00', 32), 'hex') WHERE writer = 'cmaster-mcp:verify' AND writer_seq = 4`);
    clock += 86_400_000;
    const incremental = await job.run({ ...second.state!, lastFullAt: clock });
    expect(incremental.status).toBe('alert');
    expect(incremental.message).toMatch(/cmaster-mcp:verify#4 checkpoint_mismatch/);
  });
});
