import { describe, expect, it } from 'vitest';
import { redactForModel } from '../../services/ai/redact';
import type { AiTaskOutput } from '../aitask';
import { resolveTask, BUILTIN_CARDS } from '../aitask';
import samples from './__fixtures__/executions.json';
import { buildIncidentFacts, buildNotice, findNullRefs, isUserTermination, rcaWorkflowDef, toWebhookBody, type Execution, type ExecutionTask } from './index';

/** 样本是 Conductor OSS 3.21.20 的真实执行记录，由 services/cmaster-ai-worker 的 npm run eval -- --save 生成 */
type Sample = { title: string; chain: Execution[]; baseline: Execution | null };
const all = samples as unknown as Record<string, Sample>;
const facts = (id: string) => buildIncidentFacts({ ...all[id], redact: redactForModel });
const text = (id: string) => facts(id).evidence.map((e) => e.text).join('\n');

describe('从执行记录提取事实', () => {
    it.each([
        ['mapping', 'data', 'create_vm', 'fix_definition'],
        ['missing-input', 'data', 'stop_vm', 'fix_input'],
        ['auth', 'auth', 'create_snapshot', 'contact_owner'],
        ['dependency', 'dependency', 'update_dns', 'wait'],
        ['quota', 'quota', 'create_node', 'fix_input'],
        ['timeout', 'timeout', 'start_backup', 'contact_owner'],
        ['script', 'data', 'list_disks', 'fix_definition'],
        ['subworkflow', 'auth', 'mount_disk', 'contact_owner'],
        ['optional-upstream', 'dependency', 'query_owner', 'contact_owner'],
        ['terminate', 'config', 'reject', 'fix_input'],
    ])('%s：规则诊断', (id, category, rootStep, nextAction) => expect(facts(id).ruleDiagnosis).toMatchObject({ category, rootStep, nextAction }));

    it('上游返回结构变化：指出空引用、实际字段和与上次成功的差异', () => {
        const t = text('mapping');
        expect(t).toContain('${create_vm.output.response.body.instanceId}，实际为空');
        expect(t).toContain('response.body.data.instanceId');
        expect(t).toContain('入参 spec：上次成功 c2.large，这次 c3.large');
        expect(t).toContain('少了 response.body.instanceId');
        expect(facts('mapping').doneWrites).toEqual(['create_vm']);
    });
    it('重试后成功的步骤不当作失败步骤', () => {
        const e = structuredClone(all.auth.chain[0]);
        const failed = e.tasks.at(-1)!;
        const flaky = (status: string, seq: number): ExecutionTask => ({ ...failed, taskId: `f${seq}`, referenceTaskName: 'flaky', status, seq, startTime: seq, endTime: seq + 1, reasonForIncompletion: status === 'FAILED' ? '503 Service Unavailable' : undefined });
        e.tasks = [flaky('FAILED', -2), flaky('COMPLETED', -1), ...e.tasks];
        const f = buildIncidentFacts({ chain: [e], redact: redactForModel });
        expect(f.failedStep).toBe(facts('auth').failedStep);
        expect(f.ruleDiagnosis.category).toBe('auth');
        expect(isUserTermination({ ...e, status: 'TERMINATED', tasks: e.tasks.slice(0, 2) })).toBe(true);
    });
    it('子流程里的故障给出完整路径，运行 ID 指向最外层', () => {
        const f = facts('subworkflow');
        expect(f.path).toEqual(['lab_parent_setup', 'lab_child_mount']);
        expect(f.workflowId).toBe(all.subworkflow.chain[0].workflowId);
        expect(f.failedWorkflowId).not.toBe(f.workflowId);
    });
    it('重试过的步骤汇总成一条', () => expect(text('dependency')).toContain('共尝试 3 次，每次报错相同'));
    it('凭据不进入证据', () => {
        expect(JSON.stringify(samples)).toContain('demo-secret-token');
        for (const id of Object.keys(all)) expect(JSON.stringify(facts(id))).not.toContain('demo-secret-token');
    });
    it('同一故障换一次运行，签名不变；不同故障签名不同', () => {
        const again = JSON.parse(JSON.stringify(all.mapping).split(all.mapping.chain[0].workflowId).join('11111111-2222-3333-4444-555555555555')) as Sample;
        expect(buildIncidentFacts({ ...again, redact: redactForModel }).signature).toBe(facts('mapping').signature);
        expect(new Set(Object.keys(all).map((id) => facts(id).signature)).size).toBe(Object.keys(all).length);
    });
    it('人工终止不是故障', () => {
        expect(isUserTermination({ ...all.auth.chain[0], status: 'TERMINATED', tasks: [] })).toBe(true);
        expect(isUserTermination(all.auth.chain[0])).toBe(false);
    });
    it('文字中夹带的引用不误报为空', () => {
        const t = { inputData: { a: '你好 null', b: 0, c: false }, workflowTask: { inputParameters: { a: '你好 ${x.output.y}', b: '${x.output.n}', c: '${x.output.f}' } } } as unknown as ExecutionTask;
        expect(findNullRefs(t)).toEqual([]);
    });
});

describe('通知', () => {
    const out = (o: Partial<AiTaskOutput>): AiTaskOutput => ({ decision: 'auto', result: { ...facts('mapping').ruleDiagnosis }, reasons: [], citations: [], trace: {} as AiTaskOutput['trace'], ...o });
    it('写明诊断来源、写操作提醒与核对过的引用', () => {
        const n = buildNotice(facts('mapping'), out({ citations: [{ source: 'E1', quote: 'instanceId is required' }] }), { executionUrl: 'https://c.example.com/x' });
        expect(n.markdown).toContain('AI 诊断，引用已核对');
        expect(n.markdown).toContain('create_vm 已执行过');
        expect(n.markdown).toContain('> E1：instanceId is required');
        expect(buildNotice(facts('mapping'), out({ decision: 'fallback' })).markdown).toContain('规则诊断，未使用 AI');
    });
    it('AI 没有给出结论时仍发出规则诊断', () => {
        expect(buildNotice(facts('auth'), out({ decision: 'review', result: null, reasons: ['回答不合格'] })).markdown).toContain('**凭据或权限**');
    });
    it('各群机器人的请求体结构', () => {
        const n = { title: 't', markdown: '### t\n正文' };
        expect(toWebhookBody('dingtalk', n)).toMatchObject({ msgtype: 'markdown', markdown: { title: 't' } });
        expect(toWebhookBody('wecom', n)).toMatchObject({ markdown: { content: '### t\n正文' } });
        expect(toWebhookBody('feishu', n)).toMatchObject({ msg_type: 'interactive', card: { elements: [{ content: '正文' }] } });
        expect(toWebhookBody('json', n, { a: 1 })).toEqual({ ...n, a: 1 });
    });
});

it('规则诊断满足任务卡的输出声明，可以直接当保底结果', () => {
    for (const id of Object.keys(all)) {
        const f = facts(id);
        const t = resolveTask({ card: 'incident.diagnose@1', input: { workflow: 'x', steps: f.steps, evidence: f.evidence } }, BUILTIN_CARDS);
        expect([...f.ruleDiagnosis.rootCause].length).toBeLessThanOrEqual(t.fields.rootCause.maxLength!);
        expect([...f.ruleDiagnosis.suggestion].length).toBeLessThanOrEqual(t.fields.suggestion.maxLength!);
        expect(f.steps).toContain(f.ruleDiagnosis.rootStep);
    }
});
it('值班流程自身不设 failureWorkflow，避免循环触发', () => expect(rcaWorkflowDef('a@example.com').failureWorkflow).toBeUndefined());
