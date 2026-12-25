import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiTaskDef } from '../../../src/core/aitask';
import { RCA_WORKFLOW } from '../../../src/core/incident';
import { startMockCloud } from '../eval/mockCloud';
import { runScenario, waitDone } from '../eval/runScenarios';
import { SCENARIOS } from '../eval/scenarios';
import { startApp } from '../src/app';
import { ConductorClient } from '../src/conductor';
import { loadConfig } from '../src/config';
import { SweepCursor } from '../src/store';
import { startFakeModel } from './fakeModel';

/**
 * 端到端：真实的 Conductor OSS 3.21.20，模型是假的（验证流程与约束，不验证诊断质量）。
 * 设置 CONDUCTOR_E2E_URL=http://127.0.0.1:18080/api 才运行；启动方法见 README。
 */
const URL_ = process.env.CONDUCTOR_E2E_URL;

describe.skipIf(!URL_)('Conductor 3.21 端到端', () => {
    let app: Awaited<ReturnType<typeof startApp>>;
    let cloud: Awaited<ReturnType<typeof startMockCloud>>;
    let model: Awaited<ReturnType<typeof startFakeModel>>;
    let hook: Server;
    const notices: any[] = [];
    let missedId = '';

    beforeAll(async () => {
        cloud = await startMockCloud();
        model = await startFakeModel(({ user }) => {
            if (user.includes('ORDER-TICKET')) return { result: { category: '网络', urgent: false }, citations: [{ source: 'ticket', quote: 'ping 不通' }], unsure: null };
            const step = /步骤 (\w+)（/.exec(user)![1];
            return { result: { category: 'data', rootStep: step, rootCause: '假模型给出的根因', suggestion: '假模型给出的建议', nextAction: 'fix_definition' }, citations: [{ source: 'E1', quote: `步骤 ${step}` }], unsure: null };
        });
        hook = createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => (raw += c));
            req.on('end', () => { notices.push(JSON.parse(raw)); res.end('{"errcode":0}'); });
        });
        await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
        // 服务上次停在这里，停机期间有一个流程失败；它的第一步重试过一次后成功
        const dataDir = mkdtempSync(join(tmpdir(), 'cmaster-ai-'));
        new SweepCursor(dataDir).save(Date.now());
        const client = new ConductorClient(URL_!);
        await client.saveTaskDefs([{ name: 'lab_flaky', ownerEmail: 'lab@example.com', retryCount: 2, retryDelaySeconds: 1, retryLogic: 'FIXED', timeoutSeconds: 60, responseTimeoutSeconds: 30, timeoutPolicy: 'TIME_OUT_WF' }]);
        const http = (name: string, path: string) => ({ name, taskReferenceName: name.replace('lab_', ''), type: 'HTTP' as const, inputParameters: { http_request: { method: 'POST', uri: `${cloud.url}${path}` } } });
        await client.saveWorkflows([{ name: 'lab_missed', version: 1, schemaVersion: 2, ownerEmail: 'lab@example.com', timeoutSeconds: 120, tasks: [http('lab_flaky', '/flaky'), http('lab_denied', '/disk/mount-denied')] }]);
        missedId = await client.start('lab_missed', {});
        await waitDone(client, missedId, 25_000);
        // 等过巡检的回看范围，确认靠的是保存的进度
        await new Promise((r) => setTimeout(r, 7000));
        app = await startApp(loadConfig({
            CONDUCTOR_URL: URL_, OWNER_EMAIL: 'lab@example.com', AI_BASE_URL: model.url, AI_MODEL: 'fake-model', HTTP_PORT: '0', SWEEP_INTERVAL_SECONDS: '3',
            DATA_DIR: dataDir, NOTIFY_ROUTES: JSON.stringify([{ match: '*', kind: 'json', url: `http://127.0.0.1:${(hook.address() as any).port}` }]),
        }), () => undefined);
    }, 60_000);
    afterAll(async () => {
        await app?.stop();
        for (const s of [cloud?.server, model?.server, hook]) { s?.closeAllConnections(); s?.close(); }
    });

    const scenario = (id: string) => SCENARIOS.find((s) => s.id === id)!;
    const until = async <T>(fn: () => T | undefined, ms = 25_000): Promise<T> => {
        for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) { const v = fn(); if (v) return v; }
        throw new Error('等待超时');
    };

    it('补查停机期间的失败，并且不把重试后成功的步骤当作根因', async () => {
        await until(() => notices.find((x) => x.workflowId === missedId));
        expect((await app.client.getExecution(missedId)).tasks.map((t) => `${t.referenceTaskName}:${t.status}`)).toEqual(['flaky:FAILED', 'flaky:COMPLETED', 'denied:FAILED']);
        expect(app.store.byWorkflow(missedId)!.facts).toMatchObject({ failedStep: 'denied', ruleDiagnosis: { category: 'auth' } });
    }, 60_000);

    it('failureWorkflow 触发：接收 → 取证 → 诊断 → 通知', async () => {
        const { failedId } = await runScenario(app.client, scenario('mapping'), cloud.url, { failureWorkflow: RCA_WORKFLOW });
        const n = await until(() => notices.find((x) => x.workflowId === failedId));
        expect(n.decision).toBe('auto');
        expect(n.markdown).toContain('假模型给出的根因');
        expect(n.markdown).toContain('create_vm 已执行过');
        const prompt = model.calls.at(-1)!.user;
        expect(prompt).toContain('response.body.data.instanceId');
        expect(prompt).toContain('少了 response.body.instanceId');
        expect(prompt).not.toContain('demo-secret-token');
        const incident = app.store.byWorkflow(failedId)!;
        const rca = await waitDone(app.client, incident.rcaWorkflowId!);
        expect(rca.status).toBe('COMPLETED');
        expect(rca.output!.decision).toBe('auto');
    }, 60_000);

    it('同类故障合并，不重复通知也不重复调用模型', async () => {
        const [sent, asked] = [notices.length, model.calls.length];
        const { failedId } = await runScenario(app.client, scenario('mapping'), cloud.url, { failureWorkflow: RCA_WORKFLOW });
        const merged = await until(() => app.store.byWorkflow(failedId));
        expect(merged.count).toBe(2);
        await new Promise((r) => setTimeout(r, 1500));
        expect(notices.length).toBe(sent);
        expect(model.calls.length).toBe(asked);
    }, 60_000);

    it('没有配置 failureWorkflow 的流程由巡检发现，并定位到子流程', async () => {
        const { failedId } = await runScenario(app.client, scenario('subworkflow'), cloud.url);
        const n = await until(() => notices.find((x) => x.workflowId === failedId));
        expect(n.title).toBe('流程失败：lab_parent_setup / lab_child_mount');
        expect(app.store.byWorkflow(failedId)!.facts.failedStep).toBe('mount_disk');
        // 假模型答「数据错误」，规则判为「凭据或权限」：引用属实也要转人工
        expect(n.decision).toBe('review');
        expect(model.calls.at(-1)!.user).not.toContain('_ruleCategory');
    }, 60_000);

    it('人工终止的运行不当作故障', async () => {
        await app.client.saveWorkflows([{ name: 'lab_wait', version: 1, schemaVersion: 2, ownerEmail: 'lab@example.com', timeoutSeconds: 600, failureWorkflow: RCA_WORKFLOW, tasks: [{ name: 'w', taskReferenceName: 'w', type: 'WAIT', inputParameters: { duration: '10 minutes' } }] }]);
        const id = await app.client.start('lab_wait', {});
        await fetch(`${URL_}/workflow/${id}?reason=${encodeURIComponent('不需要了')}`, { method: 'DELETE' });
        // 3.21 的人工终止不会触发 failureWorkflow；这里模拟其他来源误把它送来诊断
        const done = await waitDone(app.client, await app.client.start(RCA_WORKFLOW, { workflowId: id }));
        expect(done.output!.route).toBe('ignore');
        expect(app.store.byWorkflow(id)).toBeUndefined();
    }, 60_000);

    it('业务流程里的 AI 任务：结果可直接用于 SWITCH', async () => {
        await app.client.saveWorkflows([{
            name: 'lab_ai_ticket', version: 1, schemaVersion: 2, ownerEmail: 'lab@example.com', timeoutSeconds: 600,
            tasks: [
                aiTaskDef('triage', { goal: '判断工单类别', input: { ticket: '${workflow.input.ticket}' }, output: { category: '网络|存储|其他', urgent: 'boolean' }, cite: true }),
                {
                    name: 'by_category', taskReferenceName: 'by_category', type: 'SWITCH', evaluatorType: 'value-param', expression: 'c', inputParameters: { c: '${triage.output.result.category}' },
                    decisionCases: { 网络: [{ name: 'net', taskReferenceName: 'net', type: 'SET_VARIABLE', inputParameters: { team: 'network' } }] }, defaultCase: [],
                },
            ],
            outputParameters: { decision: '${triage.output.decision}' },
        }]);
        const e = await waitDone(app.client, await app.client.start('lab_ai_ticket', { ticket: 'ORDER-TICKET 主机 ping 不通' }));
        expect(e.status).toBe('COMPLETED');
        expect(e.output!.decision).toBe('auto');
        expect(e.tasks.map((t) => t.referenceTaskName)).toContain('net');
    }, 60_000);

    it('声明写错时立即失败并说明原因，不消耗重试', async () => {
        await app.client.saveWorkflows([{ name: 'lab_ai_bad', version: 1, schemaVersion: 2, ownerEmail: 'lab@example.com', timeoutSeconds: 600, tasks: [aiTaskDef('t', { card: 'ticket.triage@1', input: { ticket: '${workflow.input.typo}' } })] }]);
        const e = await waitDone(app.client, await app.client.start('lab_ai_bad', {}));
        expect(e.tasks).toHaveLength(1);
        expect(e.tasks[0].status).toBe('FAILED_WITH_TERMINAL_ERROR');
        expect(e.tasks[0].reasonForIncompletion).toContain('必填输入为空：ticket');
    }, 60_000);
});
