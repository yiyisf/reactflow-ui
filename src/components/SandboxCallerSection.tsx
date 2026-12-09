import React from 'react';
import { UserRound } from 'lucide-react';
import type { SandboxCmasterOptions } from '../utils/localSandboxEngine';
import { DEFAULT_SANDBOX_CALLER } from '../utils/localSandboxEngine';

/** 沙箱里模拟的发起入口 */
export type SandboxCallerChannel = 'ide' | 'mcp' | 'shared';

/** 表单草稿（全部为字符串，提交时再转成 SandboxCmasterOptions） */
export interface SandboxCallerDraft {
    userId: string;
    userName: string;
    orgId: string;
    channel: SandboxCallerChannel;
    clientName: string;
    requester: string;
}

export function draftFromCaller(c: SandboxCmasterOptions | null): SandboxCallerDraft {
    const caller = c?.caller ?? DEFAULT_SANDBOX_CALLER;
    return {
        userId: caller.userId,
        userName: caller.userName,
        orgId: caller.orgId ?? '',
        channel: c?.shared ? 'shared' : c?.clientName ? 'mcp' : 'ide',
        clientName: c?.clientName ?? '',
        requester: c?.untrustedRequester ?? '',
    };
}

/** 草稿 → 沙箱选项；用户 ID 或姓名为空时返回错误文案 */
export function callerFromDraft(d: SandboxCallerDraft): { value: SandboxCmasterOptions } | { error: string } {
    const userId = d.userId.trim();
    const userName = d.userName.trim();
    if (!userId || !userName) return { error: '模拟操作用户的用户 ID 和姓名都要填写' };
    const orgId = d.orgId.trim();
    const clientName = d.clientName.trim();
    const value: SandboxCmasterOptions = { caller: { userId, userName, ...(orgId ? { orgId } : {}) } };
    if (d.channel === 'mcp') value.clientName = clientName || 'opencode';
    if (d.channel === 'shared') {
        value.shared = true;
        value.clientName = clientName || '运维数字人';
        const requester = d.requester.trim();
        if (requester) value.untrustedRequester = requester;
    }
    return { value };
}

interface Props {
    draft: SandboxCallerDraft;
    onChange: (next: SandboxCallerDraft) => void;
    error?: string | null;
}

const inputStyle: React.CSSProperties = {
    width: '100%',
    boxSizing: 'border-box',
    padding: '6px 10px',
    borderRadius: 6,
    border: '1px solid var(--cm-border-default)',
    background: 'var(--cm-surface-0)',
    color: 'var(--text-primary)',
    fontSize: 12,
};

const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 };

const CHANNELS: Array<{ value: SandboxCallerChannel; label: string }> = [
    { value: 'ide', label: '在 IDE 中运行' },
    { value: 'mcp', label: '经智能体（MCP）' },
    { value: 'shared', label: '团队数字人' },
];

/**
 * 沙箱配置里的「模拟操作用户」（v1.4.0 `_cmaster`）。只在流程读取了 `_cmaster` 时显示。
 * 换一个用户再试运行，可以检查流程里按操作用户判断权限的不同分支。
 */
export const SandboxCallerSection: React.FC<Props> = ({ draft, onChange, error }) => {
    const set = (patch: Partial<SandboxCallerDraft>) => onChange({ ...draft, ...patch });
    const id = React.useId();
    return (
        <fieldset
            style={{
                margin: 0,
                padding: '12px 14px',
                borderRadius: 10,
                border: '1px solid var(--cm-border-default)',
                background: 'var(--cm-surface-2)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
            }}
        >
            <legend style={{ fontSize: 12, fontWeight: 700, padding: '0 4px', color: 'var(--text-primary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <UserRound size={14} strokeWidth={1.75} aria-hidden="true" style={{ color: 'var(--cm-data)' }} />
                模拟操作用户
            </legend>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.6 }}>
                流程读取了 <code>_cmaster</code>。正式运行时由治理服务写入操作用户，沙箱里用下面的模拟值；换一个用户可以试权限检查的不同分支。
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <div>
                    <label htmlFor={`${id}-uid`} style={labelStyle}>用户 ID</label>
                    <input id={`${id}-uid`} style={inputStyle} value={draft.userId} onChange={(e) => set({ userId: e.target.value })} />
                </div>
                <div>
                    <label htmlFor={`${id}-uname`} style={labelStyle}>姓名</label>
                    <input id={`${id}-uname`} style={inputStyle} value={draft.userName} onChange={(e) => set({ userName: e.target.value })} />
                </div>
                <div>
                    <label htmlFor={`${id}-org`} style={labelStyle}>组织 ID（可选）</label>
                    <input id={`${id}-org`} style={inputStyle} value={draft.orgId} onChange={(e) => set({ orgId: e.target.value })} />
                </div>
            </div>
            <div role="radiogroup" aria-label="发起入口" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12 }}>
                {CHANNELS.map((c) => (
                    <label key={c.value} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: 'var(--text-primary)' }}>
                        <input type="radio" name={`${id}-channel`} checked={draft.channel === c.value} onChange={() => set({ channel: c.value })} />
                        {c.label}
                    </label>
                ))}
            </div>
            {draft.channel !== 'ide' && (
                <div style={{ display: 'grid', gridTemplateColumns: draft.channel === 'shared' ? '1fr 1fr' : '1fr', gap: 10 }}>
                    <div>
                        <label htmlFor={`${id}-client`} style={labelStyle}>{draft.channel === 'shared' ? '数字人名称' : '智能体客户端'}</label>
                        <input
                            id={`${id}-client`}
                            style={inputStyle}
                            placeholder={draft.channel === 'shared' ? '运维数字人' : 'opencode'}
                            value={draft.clientName}
                            onChange={(e) => set({ clientName: e.target.value })}
                        />
                    </div>
                    {draft.channel === 'shared' && (
                        <div>
                            <label htmlFor={`${id}-req`} style={labelStyle}>群内请求人（平台自报，未核实）</label>
                            <input id={`${id}-req`} style={inputStyle} value={draft.requester} onChange={(e) => set({ requester: e.target.value })} />
                        </div>
                    )}
                </div>
            )}
            {draft.channel === 'shared' && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    团队数字人以负责人的名义调用：上面的用户就是负责人。
                </div>
            )}
            {error && (
                <div role="alert" style={{ fontSize: 12, color: 'var(--cm-status-failed)' }}>{error}</div>
            )}
        </fieldset>
    );
};
