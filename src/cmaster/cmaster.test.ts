import { describe, expect, it } from 'vitest';
import type { TaskDef, WorkflowDef } from '../types/conductor';
import {
    analyzeCmasterUsage,
    describeCaller,
    parseCmasterContext,
    readCmasterContext,
    resolveRunCaller,
    stripReservedInput,
} from './index';
import type { CmasterContext } from './index';

const ctx = (over: Partial<CmasterContext> = {}): CmasterContext => ({
    v: 1,
    caller: { userId: 'u123', userName: '张三', orgId: 'o45', orgName: '应用运维部' },
    via: { channel: 'mcp', clientId: 'cl-1', clientName: 'opencode', grantId: 'gr-1' },
    ...over,
});

describe('parseCmasterContext / readCmasterContext', () => {
    it('合法的 v1 原样读出（只保留已知字段）', () => {
        const raw = { ...ctx(), extra: 'x', untrusted: { requester: '李四', conversationId: 'c-1' }, requestId: 'r-1' };
        const got = parseCmasterContext(raw)!;
        expect(got).toEqual({ ...ctx(), untrusted: { requester: '李四', conversationId: 'c-1' }, requestId: 'r-1' });
        expect((got as unknown as Record<string, unknown>).extra).toBeUndefined();
    });

    it('读出的是副本，修改不影响原输入', () => {
        const input = { _cmaster: ctx() };
        const got = readCmasterContext(input)!;
        got.caller.userName = '改掉';
        expect(input._cmaster.caller.userName).toBe('张三');
    });

    it.each([
        ['不是对象', 'x'],
        ['数组', [1]],
        ['版本未知', { ...ctx(), v: 2 }],
        ['缺版本', { caller: ctx().caller, via: ctx().via }],
        ['缺 caller', { v: 1, via: ctx().via }],
        ['userId 为空', { ...ctx(), caller: { userId: ' ', userName: '张三' } }],
        ['userName 不是字符串', { ...ctx(), caller: { userId: 'u', userName: 1 } }],
        ['channel 未知', { ...ctx(), via: { channel: 'email' } }],
        ['缺 via', { v: 1, caller: ctx().caller }],
    ])('%s → null，不抛错', (_label, raw) => {
        expect(parseCmasterContext(raw)).toBeNull();
        expect(readCmasterContext({ _cmaster: raw })).toBeNull();
    });

    it('输入里没有 _cmaster、输入不是对象 → null', () => {
        expect(readCmasterContext({ a: 1 })).toBeNull();
        expect(readCmasterContext(null)).toBeNull();
        expect(readCmasterContext(undefined)).toBeNull();
    });

    it('untrusted 里的非字符串值当作没有；shared 只认 true', () => {
        const got = parseCmasterContext({ ...ctx(), via: { channel: 'mcp', shared: 'yes' }, untrusted: { requester: 42 } })!;
        expect(got.untrusted).toEqual({ requester: null, conversationId: null });
        expect(got.via.shared).toBeUndefined();
    });
});

describe('stripReservedInput', () => {
    it('去掉 _cmaster，不修改原对象', () => {
        const input = { a: 1, _cmaster: ctx() };
        const { input: out, removed } = stripReservedInput(input);
        expect(removed).toBe(true);
        expect(out).toEqual({ a: 1 });
        expect(input._cmaster).toBeDefined();
    });

    it('没有 _cmaster 时原样返回同一个对象', () => {
        const input = { a: 1 };
        const r = stripReservedInput(input);
        expect(r.removed).toBe(false);
        expect(r.input).toBe(input);
    });
});

describe('describeCaller', () => {
    it('MCP 客户端', () => {
        expect(describeCaller(ctx()).text).toBe('张三 · 通过 opencode');
    });

    it('共享客户端（团队数字人）显示「数字人 代 负责人」，带出未核实的请求人', () => {
        const s = describeCaller(ctx({
            via: { channel: 'mcp', clientName: '运维数字人', shared: true },
            untrusted: { requester: '李四', conversationId: null },
        }));
        expect(s.text).toBe('运维数字人 代 张三');
        expect(s.shared).toBe(true);
        expect(s.untrustedRequester).toBe('李四');
    });

    it('IDE、OpenAPI、没有客户端名称的 MCP', () => {
        expect(describeCaller(ctx({ via: { channel: 'ide' } })).text).toBe('张三 · 在 IDE 中运行');
        expect(describeCaller(ctx({ via: { channel: 'openapi' } })).text).toBe('张三 · 通过 OpenAPI');
        expect(describeCaller(ctx({ via: { channel: 'mcp' } })).text).toBe('张三 · 通过智能体');
    });

    it('业务系统标明身份，解析时保留 caller.type', () => {
        const parsed = parseCmasterContext({
            v: 1,
            caller: { type: 'system', userId: 'svc-ops', userName: '运维门户', buId: '', structId: '' },
            via: { channel: 'mcp', clientId: 'system:svc-ops', clientName: 'svc-ops' },
            untrusted: { requester: '李四', conversationId: null },
        })!;
        expect(parsed.caller).toEqual({ type: 'system', userId: 'svc-ops', userName: '运维门户' });
        expect(describeCaller(parsed)).toMatchObject({ text: '运维门户（业务系统） · 通过 MCP', untrustedRequester: '李四' });
    });

    it('沙箱模拟', () => {
        const s = describeCaller(ctx({ via: { channel: 'ide' }, simulated: true }));
        expect(s.text).toBe('张三 · 模拟操作用户');
        expect(s.simulated).toBe(true);
    });
});

describe('resolveRunCaller', () => {
    it('优先读 input._cmaster', () => {
        const r = resolveRunCaller({
            input: { _cmaster: ctx() },
            delegation: { principal: { id: 'other', name: '别人' } },
        });
        expect(r?.caller.userName).toBe('张三');
    });

    it('input 被剥掉时用 delegation 兜底', () => {
        const r = resolveRunCaller({
            input: {},
            delegation: {
                principal: { id: 'u9', name: '王五' },
                client: { id: 'cl', name: '运维数字人', kind: 'agent_platform', shared: true },
                untrustedRequester: '李四',
            },
        })!;
        expect(describeCaller(r).text).toBe('运维数字人 代 王五');
        expect(r.untrusted?.requester).toBe('李四');
    });

    it('delegation 的 IDE / OpenAPI 入口不带客户端', () => {
        const r = resolveRunCaller({ delegation: { principal: { id: 'u', name: '赵六' }, client: { id: 'x', name: 'x', kind: 'openapi' } } })!;
        expect(r.via).toEqual({ channel: 'openapi' });
    });

    it('都没有 → null', () => {
        expect(resolveRunCaller({ input: { a: 1 } })).toBeNull();
        expect(resolveRunCaller(null)).toBeNull();
    });
});

const t = (ref: string, type: TaskDef['type'], extra: Partial<TaskDef> = {}): TaskDef => ({
    name: ref, taskReferenceName: ref, type, ...extra,
});

const wf = (tasks: TaskDef[], extra: Partial<WorkflowDef> = {}) =>
    ({ name: 'w', version: 1, tasks, ...extra }) as unknown as WorkflowDef;

describe('analyzeCmasterUsage', () => {
    it('空流程、null', () => {
        const empty = { readsCmaster: false, readsCaller: false, declaresReservedInput: false, subWorkflowsMissingCmaster: [], untrustedInConditions: [] };
        expect(analyzeCmasterUsage(null)).toEqual(empty);
        expect(analyzeCmasterUsage(wf([]))).toEqual(empty);
    });

    it('读取 caller', () => {
        const u = analyzeCmasterUsage(wf([t('check', 'HTTP', { inputParameters: { operator: '${workflow.input._cmaster.caller.userId}' } })]));
        expect(u.readsCmaster).toBe(true);
        expect(u.readsCaller).toBe(true);
    });

    it('只读 via 不算读取操作用户', () => {
        const u = analyzeCmasterUsage(wf([t('ch', 'SET_VARIABLE', { inputParameters: { c: '${workflow.input._cmaster.via.channel}' } })]));
        expect(u.readsCmaster).toBe(true);
        expect(u.readsCaller).toBe(false);
    });

    it('把整个 _cmaster 交给普通任务算读取；只交给子流程不算', () => {
        expect(analyzeCmasterUsage(wf([t('js', 'INLINE', { inputParameters: { ctx: '${workflow.input._cmaster}' } })])).readsCaller).toBe(true);
        const onlySub = analyzeCmasterUsage(wf([t('sub', 'SUB_WORKFLOW', { inputParameters: { _cmaster: '${workflow.input._cmaster}' } })]));
        expect(onlySub.readsCmaster).toBe(true);
        expect(onlySub.readsCaller).toBe(false);
        expect(onlySub.subWorkflowsMissingCmaster).toEqual([]);
    });

    it('嵌套在分支、并行、循环里的 SUB_WORKFLOW 没传 _cmaster 都能找到', () => {
        const def = wf([
            t('sw', 'SWITCH', {
                decisionCases: { a: [t('subA', 'SUB_WORKFLOW')] },
                defaultCase: [t('subDefault', 'SUB_WORKFLOW', { inputParameters: { _cmaster: '${workflow.input._cmaster}' } })],
            }),
            t('fork', 'FORK_JOIN', { forkTasks: [[t('subFork', 'SUB_WORKFLOW', { inputParameters: { _cmaster: 'literal' } })]] }),
            t('loop', 'DO_WHILE', { loopOver: [t('subLoop', 'SUB_WORKFLOW')] }),
        ]);
        expect(analyzeCmasterUsage(def).subWorkflowsMissingCmaster).toEqual(['subA', 'subFork', 'subLoop']);
    });

    it('条件判断里用 untrusted', () => {
        const def = wf([
            t('sw', 'SWITCH', { evaluatorType: 'value-param', expression: 'who', inputParameters: { who: '${workflow.input._cmaster.untrusted.requester}' } }),
            t('show', 'SET_VARIABLE', { inputParameters: { r: '${workflow.input._cmaster.untrusted.requester}' } }),
        ]);
        expect(analyzeCmasterUsage(def).untrustedInConditions).toEqual(['sw']);
    });

    it('分支里的子任务引用不算到 SWITCH 自己头上', () => {
        const def = wf([t('sw', 'SWITCH', {
            decisionCases: { a: [t('x', 'SET_VARIABLE', { inputParameters: { r: '${workflow.input._cmaster.untrusted.requester}' } })] },
        })]);
        expect(analyzeCmasterUsage(def).untrustedInConditions).toEqual([]);
    });

    it.each([
        ['inputParameters（字符串）', { inputParameters: ['a', '_cmaster'] }],
        ['inputParameters（旧版对象）', { inputParameters: [{ name: '_cmaster' }] }],
        ['inputTemplate', { inputTemplate: { _cmaster: {} } }],
        ['inputSchema', { inputSchema: { name: 's', data: { properties: { _cmaster: { type: 'object' } } } } }],
    ])('把 _cmaster 声明为输入参数：%s', (_label, extra) => {
        expect(analyzeCmasterUsage(wf([], extra as Partial<WorkflowDef>)).declaresReservedInput).toBe(true);
    });

    it('相似名称不误报', () => {
        const u = analyzeCmasterUsage(wf([t('a', 'HTTP', { inputParameters: { x: '${workflow.input._cmasterX}' } })], { inputParameters: ['cmaster'] } as Partial<WorkflowDef>));
        expect(u.readsCmaster).toBe(false);
        expect(u.declaresReservedInput).toBe(false);
    });
});
