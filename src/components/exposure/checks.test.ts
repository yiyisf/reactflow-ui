import { describe, expect, it } from 'vitest';
import type { TaskDef, WorkflowDef } from '../../types/conductor';
import { canSubmitExposure, localExposureChecks, outputFields, sideEffectsBlock, sideEffectsLabel } from './checks';

const t = (ref: string, type: TaskDef['type'], extra: Partial<TaskDef> = {}): TaskDef => ({ name: ref, taskReferenceName: ref, type, ...extra });
const wf = (tasks: TaskDef[], extra: Partial<WorkflowDef> = {}) => ({ name: 'w', version: 1, tasks, ...extra }) as WorkflowDef;

describe('localExposureChecks', () => {
    it('满足全部条件', () => {
        const def = wf([
            t('check', 'HTTP', { inputParameters: { operator: '${workflow.input._cmaster.caller.userId}' } }),
            t('sub', 'SUB_WORKFLOW', { inputParameters: { _cmaster: '${workflow.input._cmaster}' } }),
        ]);
        expect(localExposureChecks(def).every((c) => c.ok)).toBe(true);
        expect(localExposureChecks(def).every((c) => c.fix === undefined)).toBe(true);
    });

    it('不满足时给出怎么改', () => {
        const def = wf([
            t('sw', 'SWITCH', { evaluatorType: 'value-param', expression: 'r', inputParameters: { r: '${workflow.input._cmaster.untrusted.requester}' } }),
            t('sub', 'SUB_WORKFLOW'),
        ], { inputParameters: ['_cmaster'] } as Partial<WorkflowDef>);
        const byId = Object.fromEntries(localExposureChecks(def).map((c) => [c.id, c]));
        expect(byId.reads_caller.ok).toBe(false);
        expect(byId.no_reserved_input.ok).toBe(false);
        expect(byId.subworkflows_pass.fix).toContain('sub');
        expect(byId.subworkflows_pass.fix).toContain('"_cmaster": "${workflow.input._cmaster}"');
        expect(byId.no_untrusted_condition.fix).toContain('sw');
    });
});

describe('canSubmitExposure', () => {
    const ok = { riskLevel: 'L0' as const, riskReasons: [], blockers: [] };
    it('以服务端分析为准，说明必填', () => {
        expect(canSubmitExposure(null, 'x').ok).toBe(false);
        expect(canSubmitExposure({ ...ok, blockers: [{ message: 'x' }] }, 'x')).toMatchObject({ ok: false, reason: expect.stringContaining('发布新版本') });
        expect(canSubmitExposure(ok, '  ')).toEqual({ ok: false, reason: '请填写给模型看的说明' });
        expect(canSubmitExposure(ok, '查询指标')).toEqual({ ok: true });
    });
});

describe('outputFields', () => {
    it('取 outputParameters 的键', () => {
        expect(outputFields({ outputParameters: { a: '${x.output.a}', b: 1 } })).toEqual(['a', 'b']);
        expect(outputFields(null)).toEqual([]);
    });
});

describe('副作用（beta.1）', () => {
    const ok = { riskLevel: 'L0' as const, riskReasons: [], blockers: [] };
    it('删除且不可逆时不能提交，给出原因', () => {
        expect(sideEffectsBlock({ kind: 'delete', reversible: false })).toContain('L3');
        expect(sideEffectsBlock({ kind: 'delete', reversible: true })).toBeNull();
        expect(sideEffectsBlock({ kind: 'write', reversible: false })).toBeNull();
        expect(sideEffectsBlock(undefined)).toBeNull();
        expect(canSubmitExposure(ok, '说明', { kind: 'delete', reversible: false })).toMatchObject({ ok: false, reason: expect.stringContaining('L3') });
        expect(canSubmitExposure(ok, '说明', { kind: 'write', reversible: false })).toEqual({ ok: true });
    });

    it('开放清单里的文字', () => {
        expect(sideEffectsLabel({ kind: 'read', reversible: true })).toBe('只读');
        expect(sideEffectsLabel({ kind: 'write', reversible: true })).toBe('会修改 · 可逆');
        expect(sideEffectsLabel({ kind: 'delete', reversible: false })).toBe('会删除 · 不可逆');
        expect(sideEffectsLabel(undefined)).toBeNull();
    });
});
