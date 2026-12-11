import React from 'react';
import { Bot, FlaskConical, Globe, UserRound, UsersRound } from 'lucide-react';
import type { WorkflowInstance } from '../types/conductor';
import { describeCaller, resolveRunCaller } from '../cmaster/context';

export interface RunCallerChipProps {
    instance: Pick<WorkflowInstance, 'input' | 'delegation'> | null | undefined;
    /** compact：只一行、只显示调用链，用于状态栏（平台自报的请求人放在悬停提示里）；默认在下方另起一行显示请求人 */
    compact?: boolean;
}

/**
 * 运行视图的调用链（v1.4.0）：「张三 · 通过 opencode」「运维数字人 代 张三」「张三 · 模拟操作用户」。
 * 来源优先 `input._cmaster`，其次宿主填的 `delegation`；都没有时不渲染。
 * 平台自报的请求人只作为次要信息，注明「平台自报，未核实」。
 */
export const RunCallerChip: React.FC<RunCallerChipProps> = ({ instance, compact = false }) => {
    const ctx = resolveRunCaller(instance);
    if (!ctx) return null;
    const s = describeCaller(ctx);
    const Icon = s.simulated ? FlaskConical : s.shared ? UsersRound : s.channel === 'mcp' ? Bot : s.channel === 'openapi' ? Globe : UserRound;
    // 智能体相关用 AI 色，沙箱用数据色，人直接发起用中性色
    const iconColor = s.simulated ? 'var(--cm-data)' : s.channel === 'mcp' ? 'var(--cm-ai)' : 'var(--text-secondary)';
    const requester = s.untrustedRequester ? `群内请求人：${s.untrustedRequester}（平台自报，未核实）` : null;
    const title = [`发起人：${s.text}`, ctx.caller.orgName ? `组织：${ctx.caller.orgName}` : null, requester].filter(Boolean).join('\n');

    return (
        <span
            className="cm-run-caller"
            title={title}
            style={{
                display: 'inline-flex',
                flexDirection: compact ? 'row' : 'column',
                alignItems: compact ? 'center' : 'flex-start',
                gap: compact ? 6 : 2,
                minWidth: 0,
                fontSize: 12,
                lineHeight: '18px',
            }}
        >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--text-primary)', minWidth: 0 }}>
                <Icon size={14} strokeWidth={1.75} aria-hidden="true" style={{ color: iconColor, flex: 'none' }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.text}</span>
            </span>
            {requester && !compact && (
                <span style={{ color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                    {requester}
                </span>
            )}
        </span>
    );
};
