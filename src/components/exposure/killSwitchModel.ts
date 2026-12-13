import type { KillSwitch, KillSwitchTarget } from '../../exposure/types';

/** 全局急停要求输入的确认词 */
export const GLOBAL_CONFIRM_WORD = '停止';

export const SCOPE_LABEL: Record<KillSwitchTarget['scope'], string> = {
    global: '全局',
    client: '客户端',
    capability: '能力',
    user: '用户',
};

/** 急停记录的对象描述：「全局 · 保留只读查询」「能力 · 查询监控指标 · 终止运行中的实例」 */
export function describeTarget(k: Pick<KillSwitch, 'target' | 'targetLabel'>): string {
    const t = k.target;
    if (t.scope === 'global') return t.keepReadOnly ? '全部 MCP 调用 · 保留只读查询' : '全部 MCP 调用';
    const name = k.targetLabel ?? (t.scope === 'client' ? t.clientId : t.scope === 'capability' ? t.capabilityId : t.userId);
    if (t.scope === 'capability') return t.terminateRunning ? `${name} · 终止运行中的实例` : name;
    return name;
}

/** 启用按钮的文字：写明后果，不写「确定」 */
export function activateLabel(target: KillSwitchTarget, name?: string): string {
    switch (target.scope) {
        case 'global':
            return target.keepReadOnly ? '停止全部 MCP 调用（保留只读查询）' : '停止全部 MCP 调用';
        case 'client':
            return `急停「${name ?? target.clientId}」并吊销其全部授权`;
        case 'capability':
            return target.terminateRunning ? `急停「${name ?? target.capabilityId}」并终止运行中的实例` : `急停「${name ?? target.capabilityId}」`;
        case 'user':
            return `急停用户「${name ?? target.userId}」并吊销其全部授权`;
    }
}

/** 启用前告诉管理员会发生什么、解除后会怎样（设计 7.4） */
export function consequences(target: KillSwitchTarget): string[] {
    switch (target.scope) {
        case 'global':
            return [
                target.keepReadOnly
                    ? '所有经 MCP 的运行与起草立即被拒绝，只读查询照常。'
                    : '所有经 MCP 的调用立即被拒绝，包括只读查询。',
                '已经在运行的流程不受影响；IDE 与 OpenAPI 入口不受影响。',
                '解除后恢复原状。',
            ];
        case 'client':
            return [
                '停用这个客户端，吊销它名下全部授权，所有用户都无法再通过它调用。',
                '解除后不会恢复已吊销的授权：用户需要重新授权，停用的客户端由管理员重新启用。',
            ];
        case 'capability':
            return [
                '这个能力立即下线，未执行的计划作废。',
                target.terminateRunning
                    ? '正在运行的实例会被终止，可能留下做到一半的变更，请确认流程有回滚手段。'
                    : '正在运行的实例继续运行，不受影响。',
                '解除后恢复原状。',
            ];
        case 'user':
            return [
                '吊销这个用户给所有智能体的授权，最迟 5 分钟后失效。',
                '解除后不会恢复已吊销的授权：用户需要重新授权。',
            ];
    }
}

/** 解除时说明哪些会恢复、哪些不会 */
export function releaseNote(target: KillSwitchTarget): string {
    return target.scope === 'client' || target.scope === 'user'
        ? '解除只结束这条急停记录；已吊销的授权不会恢复，需要用户重新授权（客户端需要管理员重新启用）。'
        : '解除后恢复原状，智能体可以重新经 MCP 调用。';
}

/** 生效结果：「吊销 3 个授权」「终止 2 个运行」 */
export function effectText(k: Pick<KillSwitch, 'effect'>): string | null {
    const parts: string[] = [];
    if (k.effect?.revokedGrants) parts.push(`吊销 ${k.effect.revokedGrants} 个授权`);
    if (k.effect?.terminatedRuns) parts.push(`终止 ${k.effect.terminatedRuns} 个运行`);
    return parts.length ? parts.join('，') : null;
}

/** 能否启用；不能时返回原因 */
export function activateBlock(target: KillSwitchTarget, reason: string, typed: string): string | null {
    if (target.scope === 'client' && !target.clientId) return '请选择客户端';
    if (target.scope === 'capability' && !target.capabilityId) return '请选择能力';
    if (target.scope === 'user' && !target.userId.trim()) return '请填写用户 ID';
    if (!reason.trim()) return '请填写急停原因';
    if (target.scope === 'global' && typed.trim() !== GLOBAL_CONFIRM_WORD) return `请输入「${GLOBAL_CONFIRM_WORD}」确认`;
    return null;
}

/** 生效中的全局急停（IDE 内提示用） */
export const activeGlobal = (list: KillSwitch[] | null | undefined): KillSwitch | undefined =>
    list?.find((k) => k.status === 'active' && k.target.scope === 'global');

/** 某个能力或客户端上生效中的急停 */
export function activeFor(list: KillSwitch[] | null | undefined, scope: 'capability' | 'client', id: string): KillSwitch | undefined {
    return list?.find((k) => k.status === 'active' && k.target.scope === scope
        && (scope === 'capability' ? k.target.scope === 'capability' && k.target.capabilityId === id : k.target.scope === 'client' && k.target.clientId === id));
}
