import type { AgentActivity, AgentScope, ClientRegistration } from '../../exposure/types';

export const SCOPE_LABEL: Record<AgentScope, string> = {
    'cmaster.capability.read': '查看能力与运行结果',
    'cmaster.run': '运行已开放的能力',
    'cmaster.draft.write': '起草流程（只能存草稿）',
};

export const REGISTRATION_LABEL: Record<ClientRegistration, string> = {
    registered: '预注册',
    cimd: 'CIMD',
    dcr: 'DCR',
    system: '业务系统',
};

/** DCR 客户端的名称由客户端自报，未经核实 */
export const isUnverifiedClient = (r: ClientRegistration) => r === 'dcr';

export const OUTCOME_LABEL: Record<AgentActivity['outcome'], string> = {
    success: '成功',
    denied: '已拒绝',
    failed: '失败',
};

/** 授权还剩几天到期（向下取整；已过期返回 0） */
export function daysLeft(expiresAt: string, now: number = Date.now()): number {
    const t = Date.parse(expiresAt);
    if (Number.isNaN(t)) return 0;
    return Math.max(0, Math.floor((t - now) / 86_400_000));
}
