/**
 * v1.3.3 批次 2：校验与默认值对齐 Conductor OSS v3.21.20（E29–E34）。
 * 每组用例注明对应的服务端行为与报错原文（来源：conductor-oss/conductor tag v3.21.20）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { validateWorkflow } from './validator';
import { checkConductorScript } from './scriptSyntax';
import { CONDUCTOR_OSS_3_21, getConductorTarget, resetConductorTarget, setConductorTarget } from './conductorTarget';
import { createDefaultTask } from './taskEditing';
import { executeLocalSandboxDryRunAsync } from './localSandboxEngine';
import { normalizeWorkflowDef } from '../services/ai/workflowSynthesizer';
import { buildConductorTargetHint } from '../services/ai/systemPrompt';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../template/builtin/templates';
import { defaultActionRegistry } from '../actions/registry';
import { createStepFromAction, defaultLoopCondition } from '../stepmodel/factory';
import { compileStepModelToWorkflowDef } from '../stepmodel/compile';
import type { ScriptEvaluator } from './sandbox/scriptRunner';
import type { TaskDef, WorkflowDef } from '../types/conductor';

const wf = (tasks: TaskDef[], extra: Partial<WorkflowDef> = {}): WorkflowDef =>
    ({ name: 'wf', version: 1, schemaVersion: 2, tasks, ...extra }) as WorkflowDef;
const t = (ref: string, extra: Record<string, unknown>): TaskDef => ({ name: ref, taskReferenceName: ref, ...extra }) as TaskDef;
const errorsOf = (def: WorkflowDef, ref?: string) =>
    validateWorkflow(def).errors.filter((e) => !ref || e.ref === ref).map((e) => e.message);
const warningsOf = (def: WorkflowDef, ref?: string) =>
    validateWorkflow(def).warnings.filter((e) => !ref || e.ref === ref).map((e) => e.message);

afterEach(() => resetConductorTarget());

/** 测试环境（node）没有 Worker：与 localSandboxEngine.test 一样注入一个直接求值的执行器 */
const evaluate: ScriptEvaluator = async (expression, input) => {
    try {
        return { ok: true, value: new Function('$', '__src', 'return eval(__src);')(input, expression) };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
};

describe('目标引擎配置', () => {
    it('默认是 Conductor OSS 3.21：javascript / python / value-param，ES5.1', () => {
        expect(getConductorTarget()).toBe(CONDUCTOR_OSS_3_21);
        expect(getConductorTarget().evaluators).toEqual(['javascript', 'python', 'value-param']);
        expect(getConductorTarget().scriptEcmaVersion).toBe(5);
    });

    it('setConductorTarget 只覆盖传入的字段并返回原配置；reset 恢复默认', () => {
        const prev = setConductorTarget({ scriptEcmaVersion: 2015 });
        expect(prev).toBe(CONDUCTOR_OSS_3_21);
        expect(getConductorTarget().scriptEcmaVersion).toBe(2015);
        expect(getConductorTarget().evaluators).toEqual(CONDUCTOR_OSS_3_21.evaluators);
        resetConductorTarget();
        expect(getConductorTarget()).toBe(CONDUCTOR_OSS_3_21);
    });
});

// 服务端：Inline.java「Unknown evaluator 'graaljs' in INLINE task.」；SwitchTaskMapper「No evaluator registered for type: graaljs」
describe('E29 graaljs 没有注册', () => {
    it('INLINE / SWITCH 用 graaljs 报错，并提示改为 javascript', () => {
        const inline = errorsOf(wf([t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'graaljs', expression: '1' } })]), 'i');
        expect(inline.some((m) => m.includes('graaljs') && m.includes('javascript'))).toBe(true);
        const sw = errorsOf(wf([t('s', { type: 'SWITCH', evaluatorType: 'graaljs', expression: '"a"', decisionCases: { a: [t('x', { type: 'NOOP' })] } })]), 's');
        expect(sw.some((m) => m.includes('graaljs'))).toBe(true);
    });

    it('新建的 INLINE 默认用 javascript，没有校验错误', () => {
        const task = createDefaultTask('INLINE', 'calc', 'calc');
        expect(task.inputParameters?.evaluatorType).toBe('javascript');
        expect(errorsOf(wf([task]))).toEqual([]);
    });

    it('AI 规范化把 graaljs 迁移为 javascript 并记录', () => {
        const { workflow, autoFixed } = normalizeWorkflowDef(wf([
            t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'graaljs', expression: '1' } }),
            t('s', { type: 'SWITCH', evaluatorType: 'graaljs', expression: '"a"', decisionCases: { a: [t('x', { type: 'NOOP' })] } }),
        ]));
        expect((workflow.tasks[0] as any).inputParameters.evaluatorType).toBe('javascript');
        expect((workflow.tasks[1] as any).evaluatorType).toBe('javascript');
        expect(autoFixed.filter((f) => f.includes('graaljs'))).toHaveLength(2);
    });

    it('沙箱：graaljs 的 INLINE 失败并说明原因（与服务端一致，不再当作 JS 跑通）', async () => {
        const inst = await executeLocalSandboxDryRunAsync(wf([t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'graaljs', expression: '1 + 1' } })]));
        const task = inst.tasks.find((x) => x.referenceTaskName === 'i')!;
        expect(task.status).toBe('FAILED');
        expect(task.reasonForIncompletion).toContain('graaljs');
    });
});

// 服务端：ScriptEvaluator 用 Nashorn，未设 CONDUCTOR_NASHORN_ES6_ENABLED 时按 ES5.1；SWITCH 的 javascript 表达式在保存时
// 由 WorkflowTaskTypeConstraint 执行一次，语法错误报「Expression is not well formatted: …」
describe('E30 脚本按 ES5.1 检查', () => {
    it('ES5 写法通过；const / 箭头函数 / 模板字符串报错并给出行列', () => {
        expect(checkConductorScript('var a = $.x; a > 1 ? "big" : "small"', 'switch')).toEqual({ ok: true });
        expect(checkConductorScript('(function () { var r = []; for (var i = 0; i < 3; i++) r.push(i); return r; })()', 'inline')).toEqual({ ok: true });
        const c = checkConductorScript('var a = 1;\nconst b = 2;', 'inline');
        expect(c.ok).toBe(false);
        if (!c.ok) {
            expect(c.line).toBe(2);
            expect(c.message).toContain('ES5.1');
            expect(c.message).toContain('第 2 行');
        }
        expect(checkConductorScript('$.items.map(x => x.id)', 'inline').ok).toBe(false);
        expect(checkConductorScript('`tier-${$.tier}`', 'switch').ok).toBe(false);
    });

    it('顶层 return 单独说明怎么改', () => {
        const r = checkConductorScript('return $.a > 1;', 'switch');
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.message).toContain('return');
    });

    it('INLINE 的 ${...} 执行前会被替换，不算错；SWITCH / loopCondition 里的 ${...} 报错', () => {
        expect(checkConductorScript('${workflow.input.a} > 1', 'inline')).toEqual({ ok: true });
        const sw = checkConductorScript('${workflow.input.a} > 1', 'switch');
        expect(sw.ok).toBe(false);
        if (!sw.ok) expect(sw.message).toContain('$.xxx');
        expect(checkConductorScript('if (${loop.output.iteration} < 3) { true; }', 'loopCondition').ok).toBe(false);
    });

    it('校验器在 SWITCH / DECISION / INLINE / LAMBDA / DO_WHILE 上都检查', () => {
        const child = [t('x', { type: 'NOOP' })];
        const def = wf([
            t('s', { type: 'SWITCH', evaluatorType: 'javascript', expression: 'const v = 1; v', decisionCases: { a: child } }),
            t('d', { type: 'DECISION', caseExpression: '(() => "a")()', decisionCases: { a: [t('y', { type: 'NOOP' })] } }),
            t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'javascript', expression: 'let r = 1; r' } }),
            t('l', { type: 'LAMBDA', inputParameters: { scriptExpression: 'return `x`' } }),
            t('w', { type: 'DO_WHILE', loopCondition: '$.w.iteration < 3 ?? false', loopOver: [t('z', { type: 'NOOP' })] }),
        ]);
        for (const ref of ['s', 'd', 'i', 'l', 'w']) {
            expect(errorsOf(def, ref).some((m) => /ES5\.1|语法错误|return/.test(m)), ref).toBe(true);
        }
    });

    it('value-param 的 SWITCH 不按脚本检查', () => {
        const def = wf([t('s', { type: 'SWITCH', evaluatorType: 'value-param', expression: 'tier', inputParameters: { tier: 'a' }, decisionCases: { a: [t('x', { type: 'NOOP' })] } })]);
        expect(errorsOf(def, 's')).toEqual([]);
    });

    it('沙箱：ES6 脚本判为失败，原因与校验器一致；改成 ES5 后正常执行', async () => {
        const bad = await executeLocalSandboxDryRunAsync(wf([t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'javascript', expression: 'const v = 2; v * 3' } })]));
        const badTask = bad.tasks.find((x) => x.referenceTaskName === 'i')!;
        expect(badTask.status).toBe('FAILED');
        expect(badTask.reasonForIncompletion).toContain('ES5.1');
        const good = await executeLocalSandboxDryRunAsync(wf([t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'javascript', expression: 'var v = 2; v * 3' } })]), { scriptEvaluator: evaluate });
        expect(good.tasks.find((x) => x.referenceTaskName === 'i')!.outputData).toEqual({ result: 6 });
    });

    it('以后服务端开启 ES6：setConductorTarget 后同一脚本通过，unsupportedScriptSyntax 里的语法仍报错', async () => {
        setConductorTarget({ scriptEcmaVersion: 2015 });
        expect(checkConductorScript('const v = $.a; v > 1', 'switch')).toEqual({ ok: true });
        const inst = await executeLocalSandboxDryRunAsync(wf([t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'javascript', expression: 'const v = 2; v * 3' } })]), { scriptEvaluator: evaluate });
        expect(inst.tasks.find((x) => x.referenceTaskName === 'i')!.status).toBe('COMPLETED');

        setConductorTarget({ scriptEcmaVersion: 2015, unsupportedScriptSyntax: ['ClassDeclaration'] });
        const cls = checkConductorScript('class A {}\n1', 'inline');
        expect(cls.ok).toBe(false);
        if (!cls.ok) expect(cls.message).toContain('ClassDeclaration');
        expect(buildConductorTargetHint()).toContain('ClassDeclaration');
    });

    it('AI 提示词随目标引擎写明脚本版本', () => {
        expect(buildConductorTargetHint()).toContain('ES5.1');
        expect(buildConductorTargetHint()).toContain('不要用 graaljs');
        setConductorTarget({ scriptEcmaVersion: 2015 });
        expect(buildConductorTargetHint()).toContain('ES2015');
    });
});

// 服务端：「terminate task must have an terminationStatus parameter and must be set to COMPLETED or FAILED」
//        「terminate task cannot be optional」
describe('E31 TERMINATE', () => {
    it('缺少 terminationStatus 报错（不再只是警告）', () => {
        expect(errorsOf(wf([t('end', { type: 'TERMINATE', inputParameters: {} })]), 'end').some((m) => m.includes('terminationStatus'))).toBe(true);
    });
    it('设为 optional 报错', () => {
        const msgs = errorsOf(wf([t('end', { type: 'TERMINATE', optional: true, inputParameters: { terminationStatus: 'COMPLETED' } })]), 'end');
        expect(msgs.some((m) => m.includes('optional'))).toBe(true);
    });
});

// 服务端：「loopCondition field is required for taskType: DO_WHILE」「loopOver field is required for taskType: DO_WHILE」；
//        DoWhile.java 从 inputParameters.keepLastN 读取
describe('E32 DO_WHILE', () => {
    it('只有 items 没有 loopCondition：报错并说明不支持 items', () => {
        const msgs = errorsOf(wf([t('loop', { type: 'DO_WHILE', inputParameters: { items: '${workflow.input.list}' }, loopOver: [t('x', { type: 'NOOP' })] })]), 'loop');
        expect(msgs.some((m) => m.includes('items') && m.includes('loopCondition'))).toBe(true);
    });
    it('loopOver 为空报错', () => {
        const msgs = errorsOf(wf([t('loop', { type: 'DO_WHILE', loopCondition: 'false', loopOver: [] })]), 'loop');
        expect(msgs.some((m) => m.includes('loopOver'))).toBe(true);
    });
    it('keepLastN 写在顶层给警告，写在 inputParameters 不提示', () => {
        const top = wf([t('loop', { type: 'DO_WHILE', loopCondition: 'false', keepLastN: 2, loopOver: [t('x', { type: 'NOOP' })] })]);
        expect(warningsOf(top, 'loop').some((m) => m.includes('keepLastN'))).toBe(true);
        const ok = wf([t('loop', { type: 'DO_WHILE', loopCondition: 'false', inputParameters: { keepLastN: 2 }, loopOver: [t('x', { type: 'NOOP' })] })]);
        expect(warningsOf(ok, 'loop').some((m) => m.includes('keepLastN'))).toBe(false);
    });
});

// 服务端：「dynamicForkTasksParam field is required …」「dynamicForkTasksInputParamName field is required …」
//        「dynamicForkJoinTasksParam or combination of dynamicForkTasksInputParamName and dynamicForkTasksParam cam be used …」
describe('E33 FORK_JOIN_DYNAMIC', () => {
    const join = t('j', { type: 'JOIN', joinOn: [] });
    it('只填 forkTaskName 报错，并说明仍要配置两个参数', () => {
        const msgs = errorsOf(wf([t('df', { type: 'FORK_JOIN_DYNAMIC', inputParameters: { forkTaskName: 'x', forkTaskInputs: [] } }), join]), 'df');
        expect(msgs.some((m) => m.includes('dynamicForkTasksParam') && m.includes('forkTaskName'))).toBe(true);
    });
    it('新旧写法混用报错', () => {
        const msgs = errorsOf(wf([t('df', { type: 'FORK_JOIN_DYNAMIC', dynamicForkJoinTasksParam: 'a', dynamicForkTasksParam: 'b', dynamicForkTasksInputParamName: 'c' }), join]), 'df');
        expect(msgs.some((m) => m.includes('二选一'))).toBe(true);
    });
    it('经典写法与只用旧字段都通过', () => {
        expect(errorsOf(wf([t('df', { type: 'FORK_JOIN_DYNAMIC', dynamicForkTasksParam: 'a', dynamicForkTasksInputParamName: 'b', inputParameters: { a: [], b: {} } }), join]), 'df')).toEqual([]);
        expect(errorsOf(wf([t('df', { type: 'FORK_JOIN_DYNAMIC', dynamicForkJoinTasksParam: 'a' }), join]), 'df')).toEqual([]);
    });
});

// 服务端：「workflowDef schemaVersion: 1 is only supported」「Empty 'evaluatorType' in INLINE task's input parameters」
//        「caseValueParam or caseExpression field is required for taskType: DECISION」「forkTasks should have atleast one task」
//        DateTimeUtils：duration 只认 d / h / m / s，until 只认 yyyy-MM-dd HH:mm[ z] / yyyy-MM-dd
describe('E34 流程级与其他规则', () => {
    it('schemaVersion 不是 2 报错；没写不报', () => {
        expect(errorsOf(wf([t('a', { type: 'NOOP' })], { schemaVersion: 1 })).some((m) => m.includes('schemaVersion'))).toBe(true);
        expect(errorsOf(wf([t('a', { type: 'NOOP' })], { schemaVersion: undefined }))).toEqual([]);
    });
    it('缺少 ownerEmail 不报错（由治理服务补充）', () => {
        const all = validateWorkflow(wf([t('a', { type: 'NOOP' })]));
        expect([...all.errors, ...all.warnings].some((m) => m.message.includes('ownerEmail'))).toBe(false);
    });
    it('INLINE 缺少 evaluatorType 报错（原来只警告）', () => {
        expect(errorsOf(wf([t('i', { type: 'INLINE', inputParameters: { expression: '1' } })]), 'i').some((m) => m.includes('evaluatorType'))).toBe(true);
    });
    it('沙箱：INLINE 缺少 evaluatorType 失败（服务端运行时终止流程）', async () => {
        const inst = await executeLocalSandboxDryRunAsync(wf([t('i', { type: 'INLINE', inputParameters: { expression: '1' } })]));
        expect(inst.tasks.find((x) => x.referenceTaskName === 'i')!.status).toBe('FAILED');
    });
    it('沙箱：python 脚本标为未执行，不判失败（服务端能执行）', async () => {
        const inst = await executeLocalSandboxDryRunAsync(wf([t('i', { type: 'INLINE', inputParameters: { evaluatorType: 'python', expression: '1' } })]));
        const task = inst.tasks.find((x) => x.referenceTaskName === 'i')!;
        expect(task.status).toBe('SKIPPED');
        expect(task.sandboxExecution).toBe('not_executed');
    });
    it('DECISION 缺少 caseValueParam 与 caseExpression 报错', () => {
        expect(errorsOf(wf([t('d', { type: 'DECISION', decisionCases: { a: [t('x', { type: 'NOOP' })] } })]), 'd').some((m) => m.includes('caseValueParam'))).toBe(true);
    });
    it('FORK_JOIN 的 forkTasks 为空数组报错', () => {
        expect(errorsOf(wf([t('f', { type: 'FORK_JOIN', forkTasks: [] }), t('j', { type: 'JOIN', joinOn: [] })]), 'f').some((m) => m.includes('forkTasks'))).toBe(true);
    });
    it.each([
        ['10s', true], ['10 seconds', true], ['1 days 2 hours', true], ['5m', true], ['${workflow.input.wait}', true],
        ['PT10S', false], ['10 sec later', false],
    ])('WAIT duration %s → %s', (duration, ok) => {
        const msgs = errorsOf(wf([t('w', { type: 'WAIT', inputParameters: { duration } })]), 'w');
        expect(msgs.some((m) => m.includes('duration')), String(duration)).toBe(!ok);
    });
    it.each([
        ['2026-12-01 09:00', true], ['2026-12-01 09:00 GMT+8', true], ['2026-12-01', true], ['${workflow.input.at}', true],
        ['2026-12-01T09:00:00Z', false], ['12/01/2026', false],
    ])('WAIT until %s → %s', (until, ok) => {
        const msgs = errorsOf(wf([t('w', { type: 'WAIT', inputParameters: { until } })]), 'w');
        expect(msgs.some((m) => m.includes('until')), String(until)).toBe(!ok);
    });
});

describe('内置内容全部通过新规则', () => {
    const NEW_RULE = /graaljs|ES5\.1|ES2015|语法错误|return|terminationStatus|optional|loopCondition|loopOver|items|keepLastN|dynamicFork|schemaVersion|evaluatorType|caseValueParam|forkTasks|duration|until/;

    it('内置模板', () => {
        for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
            expect(validateWorkflow(tpl.definition).errors.filter((e) => NEW_RULE.test(e.message)), tpl.id).toEqual([]);
        }
    });

    it('演示站的示例流程（public/sample-workflows）', () => {
        const samples = import.meta.glob<WorkflowDef>('../../public/sample-workflows/*.json', { eager: true, import: 'default' });
        expect(Object.keys(samples).length).toBeGreaterThan(0);
        for (const [file, def] of Object.entries(samples)) {
            expect(validateWorkflow(def).errors.filter((e) => NEW_RULE.test(e.message)), file).toEqual([]);
        }
    });

    it('业务模式新建的普通动作步骤（按默认值编译）', () => {
        for (const action of defaultActionRegistry.getAllActions()) {
            // 控制流（并行组 / 循环 / 条件分支）新建时里面是空的，属于未填完的状态，由业务模式的空泳道提示负责
            if (action.id.startsWith('control.')) continue;
            const step = createStepFromAction(action);
            const def = compileStepModelToWorkflowDef({ name: 'wf', version: 1, steps: [step] }, defaultActionRegistry);
            const msgs = validateWorkflow({ ...def, schemaVersion: 2 }).errors.filter((e) => NEW_RULE.test(e.message));
            expect(msgs, action.id).toEqual([]);
        }
    });

    it('业务模式生成的默认循环条件符合 ES5.1', () => {
        expect(checkConductorScript(defaultLoopCondition('loop_1'), 'loopCondition')).toEqual({ ok: true });
        expect(checkConductorScript(createDefaultTask('DO_WHILE', 'loop_2', 'loop_2').loopCondition, 'loopCondition')).toEqual({ ok: true });
    });
});
