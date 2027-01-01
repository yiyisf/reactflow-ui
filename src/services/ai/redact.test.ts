import { describe, expect, it } from 'vitest';
import { REDACTED, redactForModel, restoreRedacted } from './redact';
import { executeToolCall, applyPatchWithReport, type ToolExecutionContext } from './toolExecutor';
import { buildSystemPrompt } from './systemPrompt';
import {
    buildParameterHintMessages,
    buildSynthesizeTaskParamsMessages,
    buildTaskParamContext,
} from './taskParamAssistant';
import { validateWorkflow } from '../../utils/validator';
import type { TaskDef, WorkflowDef } from '../../types/conductor';

const SECRET = 'Bearer sk-live-9f8e7d6c';

const httpTask = (ref: string, extra: Record<string, unknown> = {}): TaskDef => ({
    name: ref, taskReferenceName: ref, type: 'HTTP',
    inputParameters: {
        http_request: {
            uri: 'https://api.internal/orders',
            method: 'POST',
            headers: { Authorization: SECRET, 'X-Trace': 'abc', 'X-Api-Key': '${workflow.input.apiKey}' },
            body: { user: 'ops', password: 'Hunter2!', nested: { credentials: { token: 't-1' } } },
        },
        note: 'login with password=Hunter2! please',
        ...extra,
    },
} as unknown as TaskDef);

const wf = (tasks: TaskDef[]): WorkflowDef => ({ name: 'wf', version: 1, schemaVersion: 2, tasks } as WorkflowDef);
const ctx = (def: WorkflowDef): ToolExecutionContext => ({ workflowDef: def, validationResults: { isValid: true, errors: [], warnings: [] }, libraryItems: [] });

describe('A24 redactForModel', () => {
    it('敏感字段、Bearer 值与文本里的 key=value 都打码，${...} 与普通值保留', () => {
        const r = redactForModel(httpTask('a')) as any;
        const req = r.inputParameters.http_request;
        expect(req.headers.Authorization).toBe(REDACTED);
        expect(req.headers['X-Trace']).toBe('abc');
        expect(req.headers['X-Api-Key']).toBe('${workflow.input.apiKey}');
        expect(req.body.password).toBe(REDACTED);
        expect(req.body.user).toBe('ops');
        expect(req.body.nested.credentials.token).toBe(REDACTED);
        expect(r.inputParameters.note).toBe(`login with password=${REDACTED} please`);
        expect(req.uri).toBe('https://api.internal/orders');
    });

    it('不修改入参', () => {
        const t = httpTask('a');
        const snap = JSON.stringify(t);
        redactForModel(t);
        expect(JSON.stringify(t)).toBe(snap);
    });

    it('以 Token、Basic 开头的报错文字保留，夹在里面的凭据仍打码', () => {
        for (const t of ['Token expired for user ops', 'Token expired', 'Basic authentication failed on db-1', 'token invalid: retry later']) expect(redactForModel(t)).toBe(t);
        expect(redactForModel('Bearer abcdefgh rejected by gateway')).toBe(`Bearer ${REDACTED} rejected by gateway`);
        expect(redactForModel('Token 9f8e7d6c5b4a is expired, password=abc123')).toBe(`Token ${REDACTED} is expired, password=${REDACTED}`);
        for (const t of ['Basic dXNlcjpwYXNz', 'Token 9f8e7d6c', 'token abcdefghijklmnopqrst', 'Digest username="a", realm="b", response="c"']) expect(redactForModel(t)).toBe(REDACTED);
    });
    it('值像 Bearer 凭据时，字段名不敏感也打码', () => {
        expect(redactForModel({ 'X-Custom': 'Bearer abcdefgh' })).toEqual({ 'X-Custom': REDACTED });
    });
});

describe('A24 发给模型的上下文里没有手写凭据', () => {
    const def = wf([httpTask('call_api')]);

    it('get_workflow_state', () => {
        const res = executeToolCall('get_workflow_state', {}, ctx(def));
        expect(res.text).not.toContain('sk-live');
        expect(res.text).not.toContain('Hunter2!');
        expect(res.text).toContain(REDACTED);
    });

    it('系统提示词（画布 JSON、选中任务、待确认方案）', () => {
        const prompt = buildSystemPrompt('画一下流程图', { workflowDef: def, edges: [], selectedTask: def.tasks[0], executionData: null, mode: 'edit', workflowInstance: null, taskMap: { call_api: def.tasks[0] }, validationResults: { isValid: true, errors: [], warnings: [] } } as any, [], { pendingProposalDef: def });
        expect(prompt).not.toContain('sk-live');
        expect(prompt).not.toContain('Hunter2!');
        expect(prompt).toContain('已隐藏的敏感值');
        // 「画一下流程图」会注入画布完整 JSON，确认它确实在提示词里（打码后的形态）
        expect(prompt).toContain('画布工作流完整 JSON');
        expect(prompt).toContain(REDACTED);
    });

    it('任务面板的 AI 填充与参数提示（含上游运行态样本）', () => {
        const upstreamSecretTask = httpTask('upstream_auth');
        const multiDef = wf([upstreamSecretTask, httpTask('call_api')]);
        const paramCtx = buildTaskParamContext(multiDef, multiDef.tasks[1], {
            executionData: {
                upstream_auth: {
                    taskReferenceName: 'upstream_auth',
                    status: 'COMPLETED',
                    attempts: [],
                    output: { tokenHeader: SECRET, rawNote: 'password=Hunter2!' },
                },
            },
        });
        const fillSerialized = JSON.stringify(buildSynthesizeTaskParamsMessages(paramCtx));
        expect(fillSerialized).not.toContain('sk-live');
        expect(fillSerialized).not.toContain('Hunter2!');
        expect(fillSerialized).toContain(REDACTED);

        const hintSerialized = JSON.stringify(buildParameterHintMessages(multiDef.tasks[1], multiDef));
        expect(hintSerialized).not.toContain('sk-live');
        expect(hintSerialized).not.toContain('Hunter2!');
        expect(hintSerialized).toContain(REDACTED);
    });
});

describe('A24 模型写回时还原', () => {
    it('restoreRedacted 按引用名与字段路径还原，包括文本里的部分打码', () => {
        const original = wf([httpTask('a')]);
        const masked = redactForModel(original);
        const { value, unresolved } = restoreRedacted(masked, original);
        expect(value).toEqual(original);
        expect(unresolved).toEqual([]);
    });

    it('任务被移进分支后仍按引用名还原', () => {
        const original = wf([httpTask('a')]);
        const moved = wf([{ name: 'f', taskReferenceName: 'f', type: 'FORK_JOIN', forkTasks: [[redactForModel(original.tasks[0])]] } as unknown as TaskDef]);
        const { value } = restoreRedacted(moved, original);
        expect((value.tasks[0] as any).forkTasks[0][0].inputParameters.http_request.headers.Authorization).toBe(SECRET);
    });

    it('模型真的改了的值不动；占位挪到别处还原不了时报告位置', () => {
        const original = wf([httpTask('a')]);
        const changed = redactForModel(original) as any;
        changed.tasks[0].inputParameters.http_request.headers['X-Trace'] = 'new';
        changed.tasks[0].inputParameters.http_request.headers['X-Other'] = REDACTED;
        const { value, unresolved } = restoreRedacted(changed, original) as any;
        expect(value.tasks[0].inputParameters.http_request.headers['X-Trace']).toBe('new');
        expect(value.tasks[0].inputParameters.http_request.headers.Authorization).toBe(SECRET);
        expect(unresolved).toEqual(['task:a.inputParameters.http_request.headers.X-Other']);
    });

    it('replace_workflow 原样写回打码后的定义：方案还原成真实值，diff 不把它算成改动', () => {
        const original = wf([httpTask('a')]);
        const res = executeToolCall('replace_workflow', { workflow: redactForModel(original) }, ctx(original));
        expect(res.type).toBe('propose');
        expect((res.proposed!.tasks[0] as any).inputParameters.http_request.headers.Authorization).toBe(SECRET);
        expect(res.diff!.modified).toEqual([]);
    });

    it('patch_workflow 的 update_task 带着占位写回时同样还原', () => {
        const original = wf([httpTask('a')]);
        const maskedParams = (redactForModel(original) as any).tasks[0].inputParameters;
        const res = executeToolCall('patch_workflow', { ops: [{ op: 'update_task', ref: 'a', changes: { inputParameters: maskedParams, timeoutSeconds: 30 } }] }, ctx(original));
        expect((res.proposed!.tasks[0] as any).inputParameters.http_request.body.password).toBe('Hunter2!');
        expect(res.diff!.modified).toEqual(['a']);
    });

    it('还原不了的占位记为方案的校验错误', () => {
        const original = wf([httpTask('a')]);
        const masked = redactForModel(original) as any;
        masked.tasks.push({ name: 'b', taskReferenceName: 'b', type: 'HTTP', inputParameters: { http_request: { uri: 'https://x', method: 'GET', headers: { Authorization: REDACTED } } } });
        const res = executeToolCall('replace_workflow', { workflow: masked }, ctx(original));
        expect(res.verification?.isValid).toBe(false);
        expect(res.verification?.errors.some(e => e.message.includes('无法自动还原') && e.message.includes('task:b'))).toBe(true);
    });
});

describe('A22 重复引用名', () => {
    const base = wf([
        { name: 'f', taskReferenceName: 'f', type: 'FORK_JOIN', forkTasks: [[{ name: 'a', taskReferenceName: 'a', type: 'NOOP' }], [{ name: 'b', taskReferenceName: 'b', type: 'NOOP' }]] } as unknown as TaskDef,
        { name: 'j', taskReferenceName: 'j', type: 'JOIN', joinOn: ['a', 'b'] } as unknown as TaskDef,
    ]);

    it('add_task 用了已有的引用名（含嵌套分支里的）：作为未生效操作返回，不生成方案', () => {
        const { unmatched } = applyPatchWithReport(base, [{ op: 'add_task', task: { name: 'x', taskReferenceName: 'a', type: 'NOOP' } as TaskDef }]);
        expect(unmatched).toHaveLength(1);
        expect(unmatched[0]).toContain('已被其他任务使用');
        const res = executeToolCall('patch_workflow', { ops: [{ op: 'add_task', task: { name: 'x', taskReferenceName: 'a', type: 'NOOP' } }] }, ctx(base));
        expect(res.type).toBe('error');
    });

    it('add_fork_branch 的首个任务引用名重复同样退回', () => {
        const { unmatched } = applyPatchWithReport(base, [{ op: 'add_fork_branch', ref: 'f', task: { name: 'x', taskReferenceName: 'b', type: 'NOOP' } as TaskDef }]);
        expect(unmatched.some(u => u.includes('已被其他任务使用'))).toBe(true);
    });

    it('校验器遇到重复引用名只报重复，不再附带误导性的「检测到环路」', () => {
        const dup = wf([...base.tasks, { name: 'x', taskReferenceName: 'a', type: 'NOOP' } as TaskDef]);
        const msgs = validateWorkflow(dup).errors.map(e => e.message);
        expect(msgs).toContain('引用名在工作流中必须唯一');
        expect(msgs.some(m => m.includes('环路'))).toBe(false);
    });

    it('没有重复时环路检测照常生效', () => {
        const ok = validateWorkflow(base);
        expect(ok.errors.some(e => e.message.includes('环路'))).toBe(false);
    });
});
