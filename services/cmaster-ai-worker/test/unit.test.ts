import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CARDS, ModelCallError, type AiTaskOutput } from '../../../src/core/aitask';
import type { Execution } from '../../../src/core/incident';
import { loadConfig } from '../src/config';
import type { ConductorClient, PolledTask } from '../src/conductor';
import { createHttpServer } from '../src/http';
import { IncidentService } from '../src/incidents';
import { registerDefinitions } from '../src/register';
import { FileIncidentStore, SweepCursor } from '../src/store';
import { createAiHandler } from '../src/worker';

/** 不需要 Conductor 的部分，CI 每次都跑 */
const samples = JSON.parse(readFileSync(new URL('../../../src/core/incident/__fixtures__/executions.json', import.meta.url), 'utf8')) as Record<string, { chain: Execution[] }>;
const dir = () => mkdtempSync(join(tmpdir(), 'cmaster-ai-'));
const required = { CONDUCTOR_URL: 'http://c/api', OWNER_EMAIL: 'a@example.com' };

function service(store = new FileIncidentStore(dir())) {
    const clock = { now: 1_000_000 };
    const execs = new Map<string, Execution>();
    const client = { getExecution: async (id: string) => execs.get(id)!, search: async () => [], getTaskLogs: async () => [] } as unknown as ConductorClient;
    const add = (id: string, sample = 'mapping') => execs.set(id, { ...samples[sample].chain[0], workflowId: id });
    return { store, clock, add, svc: new IncidentService(client, store, { mergeWindowMs: 60_000, routes: [], executionUrl: null, now: () => clock.now }) };
}

describe('配置', () => {
    it('一次列出全部问题', () => expect(() => loadConfig({ AI_MODEL: 'm', HTTP_HOST: '0.0.0.0', NOTIFY_ROUTES: '[{"kind":"x"}]' })).toThrow(/CONDUCTOR_URL[\s\S]*OWNER_EMAIL[\s\S]*AI_BASE_URL[\s\S]*NOTIFY_ROUTES[\s\S]*API_TOKEN/));
    it('不配置模型也能启动', () => expect(loadConfig(required).model).toBeNull());
});

describe('合并', () => {
    it('窗口内合并，窗口过后重新诊断并带上上次次数', async () => {
        const s = service();
        ['a', 'b', 'c'].forEach((id) => s.add(id));
        expect(await s.svc.collect('a', 'r1')).toMatchObject({ route: 'diagnose', ruleCategory: 'data' });
        expect(await s.svc.collect('b', 'r2')).toMatchObject({ route: 'duplicate', count: 2 });
        s.clock.now += 61_000;
        expect(await s.svc.collect('c', 'r3')).toMatchObject({ route: 'diagnose' });
        expect(s.store.byWorkflow('c')!.previousCount).toBe(2);
    });
    it('并发到达的同类故障只诊断一次', async () => {
        const s = service();
        const ids = Array.from({ length: 10 }, (_, i) => `w${i}`);
        ids.forEach((id) => s.add(id));
        const out = await Promise.all(ids.map((id) => s.svc.collect(id, `r-${id}`)));
        expect(out.filter((o) => o.route === 'diagnose')).toHaveLength(1);
        expect(s.store.list()[0].count).toBe(10);
    });
    it('同一值班流程重试收集步骤得到同样结果；其他来源重复送来不重复诊断', async () => {
        const s = service();
        s.add('a');
        const first = await s.svc.collect('a', 'r1');
        expect(await s.svc.collect('a', 'r1')).toEqual(first);
        expect(await s.svc.collect('a', 'r2')).toMatchObject({ route: 'duplicate', count: 1 });
    });
    it('没有通知路由时如实记录为没有通知', async () => {
        const s = service();
        s.add('a');
        const c = await s.svc.collect('a', 'r1');
        expect(await s.svc.notify((c as { incidentId: string }).incidentId, { decision: 'fallback', result: null, reasons: [], citations: [] } as unknown as AiTaskOutput)).toMatchObject({ sent: false });
        expect(s.store.byWorkflow('a')).toMatchObject({ notifiedAt: null, diagnosis: { decision: 'fallback' } });
    });
    it('重启后恢复记录，跳过写了一半的行', async () => {
        const d = dir();
        const s = service(new FileIncidentStore(d));
        s.add('a');
        await s.svc.collect('a', 'r1');
        appendFileSync(join(d, 'incidents.jsonl'), '{"id":"半');
        expect(new FileIncidentStore(d).byWorkflow('a')).toBeDefined();
    });
});

describe('巡检', () => {
    it('一条取不到不影响其余，并报错让进度停在原处', async () => {
        const started: string[] = [];
        const client = {
            search: async () => ['bad', 'good'].map((workflowId) => ({ workflowId, workflowType: 'x', status: 'FAILED' })),
            getExecution: async (id: string) => { if (id === 'bad') throw new Error('404'); return { ...samples.mapping.chain[0], workflowId: id }; },
            correlated: async () => [], start: async (_n: string, i: { workflowId: string }) => started.push(i.workflowId),
        } as unknown as ConductorClient;
        const svc = new IncidentService(client, new FileIncidentStore(dir()), { mergeWindowMs: 0, routes: [], executionUrl: null });
        await expect(svc.sweep(0)).rejects.toThrow('1 个失败运行没有处理：bad');
        expect(started).toEqual(['good']);
    });
    it('进度跨重启保留，文件损坏时当作首次启动', () => {
        const d = dir();
        expect(new SweepCursor(d).load()).toBeNull();
        new SweepCursor(d).save(123);
        expect(new SweepCursor(d).load()).toBe(123);
        writeFileSync(join(d, 'sweep.json'), '{"si');
        expect(new SweepCursor(d).load()).toBeNull();
    });
});

describe('注册定义', () => {
    const saved = async (current: { version?: number } | null) => {
        const names: string[] = [];
        await registerDefinitions({ taskDefExists: async () => true, saveTaskDefs: async () => undefined, getWorkflowDef: async () => current, saveWorkflows: async (w: { name: string }[]) => { names.push(...w.map((x) => x.name)); } } as unknown as ConductorClient, 'a@example.com', () => undefined);
        return names;
    };
    it('引擎里没有或版本较旧时注册值班流程，同版本不覆盖', async () => {
        expect(await saved(null)).toEqual(['cmaster_incident_rca']);
        expect(await saved({ version: 0 })).toEqual(['cmaster_incident_rca']);
        expect(await saved({ version: 1 })).toEqual([]);
    });
});

describe('AI 任务处理', () => {
    const task = (retryCount: number, inputData: Record<string, unknown>, workflowTask: PolledTask['workflowTask'] = { taskDefinition: { retryCount: 2 } }) => ({ retryCount, inputData, workflowTask } as unknown as PolledTask);
    const input = { goal: 'g', input: { a: 'x' }, output: { k: '甲|乙' }, fallback: { k: '甲' } };
    const handler = (e: Error) => createAiHandler({ cards: BUILTIN_CARDS, model: async () => { throw e; } });
    it('临时故障先交给 Conductor 重试，最后一次用保底结果', async () => {
        const h = handler(new ModelCallError('503', true));
        expect((await h(task(0, input))).status).toBe('FAILED');
        expect(await h(task(2, input))).toMatchObject({ status: 'COMPLETED', outputData: { decision: 'fallback' } });
    });
    it.each([
        ['任务定义改为不重试', { taskDefinition: { retryCount: 0 } }], ['步骤上改为不重试', { retryCount: 0, taskDefinition: { retryCount: 2 } }], ['没有任务定义', { retryCount: 3, taskDefinition: null }],
    ])('%s：第一次就用保底结果', async (_n, workflowTask) => {
        expect(await handler(new ModelCallError('503', true))(task(0, input, workflowTask))).toMatchObject({ status: 'COMPLETED', outputData: { decision: 'fallback' } });
    });
    it('鉴权失败等不可重试的错误直接终止', async () => {
        const { fallback: _f, ...noFallback } = input;
        expect((await handler(new ModelCallError('401', false))(task(0, noFallback))).status).toBe('FAILED_WITH_TERMINAL_ERROR');
    });
});

describe('HTTP 接口', () => {
    it('校验令牌与内容类型', async () => {
        const s = service();
        s.add('a');
        const c = (await s.svc.collect('a', 'r1')) as { incidentId: string };
        const server = createHttpServer({ store: s.store, model: null, modelName: null, cards: [], token: 't', getExecution: async () => samples.mapping.chain[0] });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const auth = { Authorization: 'Bearer t' };
        const post = (headers: Record<string, string>, body: unknown) => fetch(`${base}/incidents/${c.incidentId}/feedback`, { method: 'POST', headers, body: JSON.stringify(body) }).then((r) => r.status);
        try {
            expect((await fetch(`${base}/health`)).status).toBe(200);
            expect((await fetch(`${base}/incidents`)).status).toBe(401);
            expect(await (await fetch(`${base}/incidents/${c.incidentId}/execution`, { headers: auth })).text()).not.toContain('demo-secret-token');
            expect(await post({ ...auth, 'Content-Type': 'text/plain' }, { verdict: 'right' })).toBe(415);
            expect(await post({ ...auth, 'Content-Type': 'application/json' }, { verdict: 'maybe' })).toBe(400);
            expect(await post({ ...auth, 'Content-Type': 'application/json' }, { verdict: 'wrong', category: 'auth' })).toBe(200);
            expect(s.store.get(c.incidentId)!.feedback).toMatchObject({ verdict: 'wrong', category: 'auth' });
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });
});
