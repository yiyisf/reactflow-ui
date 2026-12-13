import type { WorkflowDef } from '../../types/conductor';
import type { CapabilityAnalysis, CapabilityReviewStatus, CapabilitySideEffects, RiskLevel } from '../../exposure/types';
import { analyzeCmasterUsage } from '../../cmaster/analyze';

/** 「登记为 AI 能力」里的一条开放条件（设计 6.3） */
export interface ExposureCheck {
    id: 'reads_caller' | 'no_reserved_input' | 'subworkflows_pass' | 'no_untrusted_condition';
    ok: boolean;
    label: string;
    /** 不满足时说明怎么改 */
    fix?: string;
}

/** 按当前画布上的定义做的本地检查（与服务端规则一致，用于编辑时提前发现问题） */
export function localExposureChecks(def: Pick<WorkflowDef, 'tasks' | 'inputParameters' | 'inputTemplate' | 'inputSchema'> | null | undefined): ExposureCheck[] {
    const u = analyzeCmasterUsage(def);
    return [
        {
            id: 'reads_caller',
            ok: u.readsCaller,
            label: '按操作用户检查权限',
            fix: '在权限检查步骤里读取 ${workflow.input._cmaster.caller.userId}，不要读普通入参里的「操作人」',
        },
        {
            id: 'no_reserved_input',
            ok: !u.declaresReservedInput,
            label: '没有把 _cmaster 声明为输入参数',
            fix: '删除输入参数 _cmaster：它由治理服务在启动时写入',
        },
        {
            id: 'subworkflows_pass',
            ok: u.subWorkflowsMissingCmaster.length === 0,
            label: '子流程都拿得到操作用户',
            fix: u.subWorkflowsMissingCmaster.length
                ? `给子流程 ${u.subWorkflowsMissingCmaster.join('、')} 加上 "_cmaster": "\${workflow.input._cmaster}"`
                : undefined,
        },
        {
            id: 'no_untrusted_condition',
            ok: u.untrustedInConditions.length === 0,
            label: '没有用平台自报的信息做判断',
            fix: u.untrustedInConditions.length
                ? `${u.untrustedInConditions.join('、')} 用了 _cmaster.untrusted，请改用 _cmaster.caller`
                : undefined,
        },
    ].map((c) => (c.ok ? { id: c.id, ok: true, label: c.label } : c)) as ExposureCheck[];
}

/** 能否提交：以服务端对已发布版本的分析为准；分析没回来时不能提交 */
export function canSubmitExposure(
    analysis: CapabilityAnalysis | null,
    description: string,
    sideEffects?: CapabilitySideEffects,
): { ok: boolean; reason?: string } {
    if (!analysis) return { ok: false, reason: '正在检查开放条件' };
    if (analysis.blockers.length > 0) return { ok: false, reason: '已发布版本还不满足开放条件，修改并发布新版本后再登记' };
    if (!description.trim()) return { ok: false, reason: '请填写给模型看的说明' };
    const block = sideEffectsBlock(sideEffects);
    if (block) return { ok: false, reason: block };
    return { ok: true };
}

/** 删除且不可逆：判为 L3，v1.5.0 之前不经 MCP 开放（设计 5.2） */
export function sideEffectsBlock(se: CapabilitySideEffects | undefined): string | null {
    return se && se.kind === 'delete' && !se.reversible ? '会删除且不可逆，将判为 L3：v1.5.0 之前不经 MCP 开放' : null;
}

/** 开放清单里的副作用文字：只读 / 会修改 · 可逆 / 会删除 · 不可逆；未声明时 null */
export function sideEffectsLabel(se: CapabilitySideEffects | undefined): string | null {
    if (!se) return null;
    if (se.kind === 'read') return '只读';
    return `${se.kind === 'write' ? '会修改' : '会删除'} · ${se.reversible ? '可逆' : '不可逆'}`;
}

export const RISK_LABEL: Record<RiskLevel, string> = {
    L0: 'L0 · 只读',
    L1: 'L1 · 测试环境写入',
    L2: 'L2 · 生产可逆变更',
    L3: 'L3 · 不可逆',
};

export const REVIEW_LABEL: Record<CapabilityReviewStatus, string> = {
    pending: '待评审',
    approved: '已通过',
    rejected: '已驳回',
};

/** 流程输出字段（outputParameters 的键），用于设置输出披露 */
export function outputFields(def: Pick<WorkflowDef, 'outputParameters'> | null | undefined): string[] {
    const out = def?.outputParameters;
    return out && typeof out === 'object' ? Object.keys(out) : [];
}
