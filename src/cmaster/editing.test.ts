/**
 * v1.4.0-beta 批次 2：`_cmaster` 编辑支持（X1–X6）。
 */
import { describe, expect, it } from 'vitest';
import type { TaskDef, WorkflowDef } from '../types/conductor';
import { validateWorkflow } from '../utils/validator';
import {
    buildDefaultWorkflowMockInput,
    buildSandboxCmaster,
    executeLocalSandboxDryRun,
} from '../utils/localSandboxEngine';
import { normalizeWorkflowDef } from '../services/ai/workflowSynthesizer';
import { collectWorkflowInputRefs } from '../import/insert';
import { buildPillGroups, describePillRef, CMASTER_PILL_GROUP } from '../stepmodel/pills';
import { ActionRegistry } from '../actions/registry';
import { getCompletionItems } from '../services/wlsp/workflowLsp';
import { BASE_SYSTEM_PROMPT } from '../services/ai/systemPrompt';
import { callerFromDraft, draftFromCaller } from '../components/SandboxCallerSection';
import { readCmasterContext } from './context';

const t = (ref: string, type: TaskDef['type'], extra: Partial<TaskDef> = {}): TaskDef => ({
    name: ref, taskReferenceName: ref, type, ...extra,
});
const wf = (tasks: TaskDef[], extra: Partial<WorkflowDef> = {}): WorkflowDef =>
    ({ name: 'w', version: 1, schemaVersion: 2, tasks, ...extra }) as WorkflowDef;

const readCaller = t('who', 'SET_VARIABLE', { inputParameters: { operator: '${workflow.input._cmaster.caller.userId}' } });

describe('X1 保留字段校验', () => {
    it.each([
        ['inputParameters', { inputParameters: ['orderId', '_cmaster'] }],
        ['inputTemplate', { inputTemplate: { _cmaster: {} } }],
        ['inputSchema', { inputSchema: { name: 's', data: { properties: { _cmaster: {} } } } }],
    ])('声明在 %s 里 → 错误', (_l, extra) => {
        const r = validateWorkflow(wf([readCaller], extra as Partial<WorkflowDef>));
        expect(r.isValid).toBe(false);
        expect(r.errors.some((e) => e.message.includes('`_cmaster` 是保留字段'))).toBe(true);
    });

    it('只读取不声明 → 没有错误', () => {
        const r = validateWorkflow(wf([readCaller]));
        expect(r.errors).toEqual([]);
    });
});

describe('X4 子流程未传与 untrusted 判断', () => {
    const sub = (ref: string, pass: boolean) => t(ref, 'SUB_WORKFLOW', {
        subWorkflowParam: { name: 'child', version: 1 },
        inputParameters: pass ? { _cmaster: '${workflow.input._cmaster}' } : { a: 1 },
    });

    it('流程读取了 _cmaster，子流程没传 → 警告并给出快速修复', () => {
        const r = validateWorkflow(wf([readCaller, sub('child_a', false), sub('child_b', true)]));
        const w = r.warnings.filter((x) => x.message.includes('没有传入 _cmaster'));
        expect(w.map((x) => x.ref)).toEqual(['child_a']);
        expect(w[0].fix).toEqual({ kind: 'pass_cmaster', label: '传入 _cmaster' });
        expect(w[0].message).toContain('${workflow.input._cmaster}');
    });

    it('流程完全不用 _cmaster 时不提示（不打扰现有流程）', () => {
        const r = validateWorkflow(wf([sub('child_a', false)]));
        expect(r.warnings.some((x) => x.message.includes('_cmaster'))).toBe(false);
    });

    it('SWITCH 用 untrusted 做判断 → 警告', () => {
        const sw = t('route', 'SWITCH', {
            evaluatorType: 'value-param', expression: 'who',
            inputParameters: { who: '${workflow.input._cmaster.untrusted.requester}' },
            decisionCases: { a: [t('x', 'SET_VARIABLE', { inputParameters: { k: 1 } })] },
        });
        const r = validateWorkflow(wf([sw]));
        expect(r.warnings.some((x) => x.ref === 'route' && x.message.includes('平台自报'))).toBe(true);
    });
});

describe('X5 沙箱注入模拟操作用户', () => {
    const routeByUser = wf([
        t('route', 'SWITCH', {
            evaluatorType: 'value-param', expression: 'who',
            inputParameters: { who: '${workflow.input._cmaster.caller.userId}' },
            decisionCases: { admin_1: [t('allowed', 'SET_VARIABLE', { inputParameters: { ok: true } })] },
            defaultCase: [t('denied', 'TERMINATE', { inputParameters: { terminationStatus: 'FAILED', terminationReason: '没有权限' } })],
        }),
    ]);

    it('流程读取了 _cmaster：注入模拟值，换用户走到不同分支', () => {
        const asAdmin = executeLocalSandboxDryRun(routeByUser, { cmaster: { caller: { userId: 'admin_1', userName: '管理员' } } });
        expect(asAdmin.tasks.map((x) => x.referenceTaskName)).toContain('allowed');
        const ctx = readCmasterContext(asAdmin.input)!;
        expect(ctx.simulated).toBe(true);
        expect(ctx.caller.userName).toBe('管理员');

        const asOther = executeLocalSandboxDryRun(routeByUser, { cmaster: { caller: { userId: 'u2', userName: '张三' } } });
        expect(asOther.tasks.map((x) => x.referenceTaskName)).toContain('denied');
    });

    it('不传时用「沙箱模拟用户」；传 null 不注入', () => {
        expect(readCmasterContext(executeLocalSandboxDryRun(routeByUser).input)?.caller.userName).toBe('沙箱模拟用户');
        expect(executeLocalSandboxDryRun(routeByUser, { cmaster: null }).input?._cmaster).toBeUndefined();
    });

    it('模拟输入里手填的 _cmaster 被替换，与生产行为一致', () => {
        const r = executeLocalSandboxDryRun(routeByUser, {
            workflowInput: { _cmaster: { v: 1, caller: { userId: 'admin_1', userName: '冒充' }, via: { channel: 'mcp' } } },
            cmaster: { caller: { userId: 'u2', userName: '张三' } },
        });
        expect(readCmasterContext(r.input)?.caller.userId).toBe('u2');
    });

    it('流程没用 _cmaster：不注入，也不在默认模拟输入里生成占位', () => {
        const plain = wf([t('a', 'SET_VARIABLE', { inputParameters: { x: '${workflow.input.orderId}' } })]);
        expect(executeLocalSandboxDryRun(plain).input?._cmaster).toBeUndefined();
        expect(buildDefaultWorkflowMockInput(routeByUser)).not.toHaveProperty('_cmaster');
    });

    it('模拟团队数字人：经 MCP、共享客户端、带平台自报的请求人', () => {
        const c = buildSandboxCmaster({ caller: { userId: 'u', userName: '张三' }, shared: true, clientName: '运维数字人', untrustedRequester: '李四' });
        expect(c.via).toEqual({ channel: 'mcp', clientName: '运维数字人', shared: true });
        expect(c.untrusted?.requester).toBe('李四');
    });

    it('沙箱配置表单的草稿与选项互转', () => {
        expect(callerFromDraft({ ...draftFromCaller(null), userId: ' ' })).toEqual({ error: '模拟操作用户的用户 ID 和姓名都要填写' });
        const r = callerFromDraft({ userId: 'u', userName: '张三', orgId: '', channel: 'shared', clientName: '', requester: '李四' });
        expect(r).toEqual({ value: { caller: { userId: 'u', userName: '张三' }, shared: true, clientName: '运维数字人', untrustedRequester: '李四' } });
        expect(draftFromCaller('value' in r ? r.value : null).channel).toBe('shared');
        expect(callerFromDraft({ userId: 'u', userName: '张三', orgId: 'o1', channel: 'mcp', clientName: '', requester: 'x' }))
            .toEqual({ value: { caller: { userId: 'u', userName: '张三', orgId: 'o1' }, clientName: 'opencode' } });
    });
});

describe('输入参数自动收集不会把 _cmaster 当成入参', () => {
    it('AI 规范化：不自动补 _cmaster；误声明时去掉并说明', () => {
        const { workflow, autoFixed } = normalizeWorkflowDef(wf([readCaller], { inputParameters: ['_cmaster', 'orderId'] }));
        expect(workflow.inputParameters).toEqual(['orderId']);
        expect(autoFixed.some((m) => m.includes('去掉了输入参数 _cmaster'))).toBe(true);
        expect(normalizeWorkflowDef(wf([readCaller])).workflow.inputParameters).toEqual([]);
    });

    it('接口导入：不补 _cmaster', () => {
        expect(collectWorkflowInputRefs([readCaller, t('b', 'HTTP', { inputParameters: { k: '${workflow.input.token}' } })])).toEqual(['token']);
    });
});

describe('X3 补全与数据胶囊', () => {
    it('专业模式补全里有操作用户字段，untrusted 标注未核实', () => {
        const items = getCompletionItems(wf([t('a', 'SET_VARIABLE', { inputParameters: {} })]), 'a');
        const uid = items.find((i) => i.value === '${workflow.input._cmaster.caller.userId}');
        expect(uid?.sourceLabel).toBe('操作用户（由 CMASTER 写入）');
        const req = items.find((i) => i.value === '${workflow.input._cmaster.untrusted.requester}');
        expect(req?.sourceLabel).toBe('平台自报（未核实）');
    });

    it('业务模式数据胶囊有「操作用户」分组，不含平台自报字段', () => {
        const groups = buildPillGroups([], new ActionRegistry([]), []);
        const g = groups.find((x) => x.key === CMASTER_PILL_GROUP)!;
        expect(g.title).toBe('操作用户');
        expect(g.items.map((i) => i.rawRef)).toContain('workflow.input._cmaster.caller.userId');
        expect(g.items.some((i) => i.rawRef.includes('untrusted'))).toBe(false);
        expect(describePillRef('workflow.input._cmaster.caller.userId', groups)).toBe('操作用户 · 操作用户 ID');
        expect(describePillRef('workflow.input._cmaster.untrusted.requester', [])).toBe('操作用户 · 群内请求人（未核实）');
    });
});

describe('X6 AI 提示词', () => {
    it('说明怎么读、不能声明、子流程要传、untrusted 不能用于判断', () => {
        expect(BASE_SYSTEM_PROMPT).toContain('${workflow.input._cmaster.caller.userId}');
        expect(BASE_SYSTEM_PROMPT).toContain('不要把 `_cmaster` 写进工作流');
        expect(BASE_SYSTEM_PROMPT).toContain('"_cmaster": "${workflow.input._cmaster}"');
        expect(BASE_SYSTEM_PROMPT).toContain('不能用于权限或分支判断');
    });
});
