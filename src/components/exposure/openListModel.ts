import type { ClientRegistration, OpenListChange, OpenListEntry, OpenListPatch, RiskLevel } from '../../exposure/types';

/** 开放清单一行的可编辑部分 */
export type OpenListDraft = Pick<OpenListEntry, 'exposedViaMcp' | 'allowSharedClients' | 'clientTypes' | 'quota'> & {
    /** 生效的风险级别（计算结果或调高后的值） */
    effectiveRisk: RiskLevel;
};

const RISKS: RiskLevel[] = ['L0', 'L1', 'L2', 'L3'];
export const CLIENT_TYPES: Array<{ value: ClientRegistration; label: string }> = [
    { value: 'registered', label: '预注册' },
    { value: 'cimd', label: 'CIMD' },
    { value: 'dcr', label: 'DCR' },
];

export const effectiveRisk = (e: OpenListEntry): RiskLevel => e.riskOverride ?? e.riskLevel;

export function draftOf(e: OpenListEntry): OpenListDraft {
    return {
        exposedViaMcp: e.exposedViaMcp,
        allowSharedClients: e.allowSharedClients,
        clientTypes: [...e.clientTypes],
        quota: { ...e.quota },
        effectiveRisk: effectiveRisk(e),
    };
}

/** 可选的风险级别：只能等于或高于计算结果 */
export const riskOptions = (computed: RiskLevel): RiskLevel[] => RISKS.slice(RISKS.indexOf(computed));

const sameTypes = (a: ClientRegistration[], b: ClientRegistration[]) =>
    a.length === b.length && CLIENT_TYPES.every((t) => a.includes(t.value) === b.includes(t.value));

/** 草稿与当前值的差异，只包含改过的字段 */
export function patchOf(e: OpenListEntry, d: OpenListDraft): OpenListPatch {
    const p: OpenListPatch = {};
    if (d.exposedViaMcp !== e.exposedViaMcp) p.exposedViaMcp = d.exposedViaMcp;
    if (d.allowSharedClients !== e.allowSharedClients) p.allowSharedClients = d.allowSharedClients;
    if (!sameTypes(d.clientTypes, e.clientTypes)) p.clientTypes = CLIENT_TYPES.map((t) => t.value).filter((v) => d.clientTypes.includes(v));
    if (d.quota.perMinute !== e.quota.perMinute) p.quota = { perMinute: d.quota.perMinute };
    if (d.effectiveRisk !== effectiveRisk(e) && d.effectiveRisk !== 'L0') p.riskOverride = d.effectiveRisk;
    return p;
}

/** 草稿能否保存；不能时返回原因 */
export function validateDraft(e: OpenListEntry, d: OpenListDraft): string | null {
    if (RISKS.indexOf(d.effectiveRisk) < RISKS.indexOf(e.riskLevel)) return `风险级别只能调高，不能低于计算结果 ${e.riskLevel}`;
    if (!Number.isInteger(d.quota.perMinute) || d.quota.perMinute <= 0) return '每分钟配额必须是正整数';
    if (d.clientTypes.length === 0) return '至少允许一种客户端类型；要停止开放请关闭「经 MCP 开放」';
    return null;
}

const FIELD_LABEL: Record<keyof OpenListPatch, string> = {
    exposedViaMcp: '经 MCP 开放',
    allowSharedClients: '团队数字人',
    clientTypes: '客户端类型',
    allowedSystemAccounts: '系统账号',
    quota: '每分钟配额',
    riskOverride: '风险级别',
};

function show(field: keyof OpenListPatch, v: unknown): string {
    if (v === undefined || v === null) return '未设置';
    if (field === 'exposedViaMcp') return v ? '开放' : '不开放';
    if (field === 'allowSharedClients') return v ? '允许' : '不允许';
    if (field === 'clientTypes') {
        const arr = Array.isArray(v) ? (v as ClientRegistration[]) : [];
        return arr.length ? CLIENT_TYPES.filter((t) => arr.includes(t.value)).map((t) => t.label).join('、') : '无';
    }
    if (field === 'allowedSystemAccounts') return Array.isArray(v) && v.length ? v.join('、') : '无';
    if (field === 'quota') return `${(v as { perMinute?: number }).perMinute ?? '?'} 次`;
    return String(v);
}

/** 修改记录的可读描述：「经 MCP 开放：开放 → 不开放」 */
export function describeChange(c: Pick<OpenListChange, 'diff'>): string[] {
    return (Object.keys(c.diff) as (keyof OpenListPatch)[]).map((k) => {
        const [before, after] = c.diff[k] ?? [];
        return `${FIELD_LABEL[k]}：${show(k, before)} → ${show(k, after)}`;
    });
}
