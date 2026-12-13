import { useCallback, useEffect, useState } from 'react';
import { CircleCheck, LoaderCircle, OctagonAlert, RefreshCw, Undo2 } from 'lucide-react';
import type { AgentClient, AgentGrantProvider, CapabilityExposureProvider, CapabilityViewer, KillSwitch, KillSwitchTarget, OpenListEntry } from '../../exposure/types';
import { AdminDialog } from './AdminDialog';
import { KillSwitchDialog } from './KillSwitchDialog';
import type { TelemetrySink } from '../../telemetry/types';
import { useAdminTelemetry } from '../../telemetry/useTelemetry';
import { Badge, Notice, buttonStyle, errorMessage, formatTime, inputStyle, isAbortError, labelStyle, useDelayedFlag } from './ui';
import { SCOPE_LABEL, activeFor, activeGlobal, describeTarget, effectText, releaseNote } from './killSwitchModel';

export interface McpKillSwitchPanelProps {
    /** 急停由治理服务执行（listKillSwitches / activateKillSwitch / releaseKillSwitch） */
    capabilities: CapabilityExposureProvider;
    /** 可选：提供时，客户端急停可以从客户端列表里选择 */
    agentGrants?: AgentGrantProvider;
    /** 宿主管理页的主题；组件根节点带 data-mode */
    theme?: 'dark' | 'light';
    /** 可选：接入埋点（启用 / 解除上报 `kill_switch_changed`，只带动作与粒度，`ide` 记为 `admin`） */
    telemetry?: TelemetrySink;
}

type Scope = KillSwitchTarget['scope'];

/**
 * MCP 急停（v1.4.0-beta.1，设计 7.4）：全局、客户端、能力、用户四个粒度。
 * 只有 CMASTER 管理员可以启用与解除，必须填原因并写审计；非管理员只读。独立组件：宿主挂在管理后台。
 */
export function McpKillSwitchPanel({ capabilities, agentGrants, theme = 'dark', telemetry }: McpKillSwitchPanelProps) {
    const track = useAdminTelemetry(telemetry);
    const supported = typeof capabilities.listKillSwitches === 'function';
    const [viewer, setViewer] = useState<CapabilityViewer | null>(null);
    const [switches, setSwitches] = useState<KillSwitch[] | null>(null);
    const [entries, setEntries] = useState<OpenListEntry[]>([]);
    const [clients, setClients] = useState<AgentClient[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);
    const [notice, setNotice] = useState<string | null>(null);

    const [scope, setScope] = useState<Scope>('capability');
    const [capabilityId, setCapabilityId] = useState('');
    const [clientId, setClientId] = useState('');
    const [userId, setUserId] = useState('');
    const [confirming, setConfirming] = useState<{ target: KillSwitchTarget; name?: string } | null>(null);
    const [releasing, setReleasing] = useState<KillSwitch | null>(null);
    const [releaseReason, setReleaseReason] = useState('');
    const [busy, setBusy] = useState(false);
    const [releaseError, setReleaseError] = useState<string | null>(null);
    const [showHistory, setShowHistory] = useState(false);

    const canAct = !!viewer?.isAdmin && typeof capabilities.activateKillSwitch === 'function';

    useEffect(() => {
        if (!supported) return;
        const ac = new AbortController();
        Promise.all([
            capabilities.getViewer(ac.signal),
            capabilities.listKillSwitches!(ac.signal),
            capabilities.listOpenList ? capabilities.listOpenList(ac.signal).catch(() => []) : Promise.resolve([]),
            agentGrants?.listClients ? agentGrants.listClients(ac.signal).catch(() => []) : Promise.resolve([]),
        ]).then(
            ([v, list, open, cls]) => {
                if (ac.signal.aborted) return;
                setViewer(v);
                setSwitches(list);
                setEntries(open);
                setClients(cls.filter((c) => c.status === 'active'));
                setError(null);
            },
            (e: unknown) => { if (!ac.signal.aborted && !isAbortError(e)) setError(errorMessage(e, '读取急停状态失败')); },
        );
        return () => ac.abort();
    }, [capabilities, agentGrants, supported, nonce]);
    const spinner = useDelayedFlag(supported && !switches && !error);

    const active = switches?.filter((k) => k.status === 'active') ?? [];
    const history = switches?.filter((k) => k.status === 'released') ?? [];

    const openConfirm = () => {
        if (scope === 'global') setConfirming({ target: { scope: 'global', keepReadOnly: true } });
        else if (scope === 'capability') {
            const e = entries.find((x) => x.capabilityId === capabilityId);
            setConfirming({ target: { scope: 'capability', capabilityId, terminateRunning: false }, name: e?.displayName ?? capabilityId });
        } else if (scope === 'client') {
            const c = clients.find((x) => x.id === clientId);
            setConfirming({ target: { scope: 'client', clientId }, name: c?.name ?? clientId });
        } else setConfirming({ target: { scope: 'user', userId: userId.trim() }, name: userId.trim() });
    };
    const targetMissing =
        (scope === 'capability' && !capabilityId) || (scope === 'client' && !clientId) || (scope === 'user' && !userId.trim());
    // 对象已经在急停中：不重复启用，提示到「当前状态」里查看或解除
    const alreadyStopped =
        (scope === 'global' && !!activeGlobal(switches)) ||
        (scope === 'capability' && !!capabilityId && !!activeFor(switches, 'capability', capabilityId)) ||
        (scope === 'client' && !!clientId && !!activeFor(switches, 'client', clientId));

    const release = useCallback(async () => {
        if (!releasing || !capabilities.releaseKillSwitch) return;
        setBusy(true);
        setReleaseError(null);
        try {
            await capabilities.releaseKillSwitch(releasing.id, releaseReason.trim());
            track('kill_switch_changed', { action: 'release', scope: releasing.target.scope });
            setNotice(`已解除「${describeTarget(releasing)}」的急停。`);
            setReleasing(null);
            setReleaseReason('');
            setNonce((n) => n + 1);
        } catch (e) {
            setReleaseError(errorMessage(e, '解除失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [releasing, releaseReason, capabilities, track]);

    return (
        <div data-mode={theme} data-brand="orange" className="cm-exposure-root" style={{ background: 'var(--cm-canvas)', color: 'var(--cm-text-primary)', padding: 24, fontSize: 13, colorScheme: theme, minHeight: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <h1 style={{ margin: 0, fontSize: 18, fontWeight: 700, flex: 1 }}>MCP 急停</h1>
                {switches && (
                    <button type="button" style={buttonStyle('ghost', { size: 'sm' })} onClick={() => setNonce((n) => n + 1)}>
                        <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />刷新
                    </button>
                )}
            </div>
            <p style={{ margin: 0, color: 'var(--cm-text-secondary)', lineHeight: 1.6 }}>
                出现异常调用时，立即停止智能体经 MCP 调用 CMASTER。可以停全部，也可以只停某个客户端、能力或用户。只影响 MCP 入口，IDE 与 OpenAPI 不受影响。
            </p>

            {!supported && <Notice kind="info">宿主没有提供急停接口（listKillSwitches），这里无法显示。</Notice>}
            {error && (
                <Notice kind="error">
                    {error}。
                    <button type="button" style={{ ...buttonStyle('ghost', { size: 'sm' }), marginLeft: 8 }} onClick={() => { setError(null); setNonce((n) => n + 1); }}>重试</button>
                </Notice>
            )}
            {spinner && (
                <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--cm-text-muted)' }}>
                    <LoaderCircle size={16} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />正在读取急停状态…
                </div>
            )}
            {notice && <Notice kind="info">{notice}</Notice>}

            {switches && (
                <section aria-label="当前状态" style={{ border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)', background: 'var(--cm-surface-1)', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>当前状态</h2>
                    {active.length === 0 ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <Badge tone="success" icon={CircleCheck}>正常</Badge>
                            <span style={{ color: 'var(--cm-text-secondary)' }}>没有生效中的急停。</span>
                        </div>
                    ) : (
                        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                            {active.map((k) => (
                                <li key={k.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: 12, borderRadius: 'var(--cm-radius-md)', border: '1px solid color-mix(in srgb, var(--cm-status-failed) 35%, transparent)', background: 'color-mix(in srgb, var(--cm-status-failed) 6%, transparent)' }}>
                                    <Badge tone="failed" icon={OctagonAlert}>生效中</Badge>
                                    <div style={{ flex: 1, minWidth: 0, lineHeight: 1.6 }}>
                                        <div><b>{SCOPE_LABEL[k.target.scope]}</b> · {describeTarget(k)}</div>
                                        <div style={{ color: 'var(--cm-text-secondary)', fontSize: 12 }}>
                                            {formatTime(k.activatedAt)} · {k.activatedBy} · 原因：{k.reason}
                                            {effectText(k) && <> · {effectText(k)}</>}
                                        </div>
                                    </div>
                                    {canAct && capabilities.releaseKillSwitch && (
                                        <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => { setReleasing(k); setReleaseError(null); setNotice(null); }}>
                                            <Undo2 size={14} strokeWidth={1.75} aria-hidden="true" />解除急停
                                        </button>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            )}

            {switches && viewer && !canAct && (
                <Notice kind="info">只有 CMASTER 管理员可以启用或解除急停。你可以查看当前状态与历史记录。</Notice>
            )}

            {switches && canAct && (
                <section aria-label="启用急停" style={{ border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)', background: 'var(--cm-surface-1)', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>启用急停</h2>
                    <div role="radiogroup" aria-label="急停粒度" style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                        {(['capability', 'client', 'user', 'global'] as const).map((s) => (
                            <label key={s} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                                <input type="radio" name="cm-ks-scope" checked={scope === s} onChange={() => setScope(s)} />
                                {s === 'global' ? '全部 MCP 调用' : `某个${SCOPE_LABEL[s]}`}
                            </label>
                        ))}
                    </div>
                    {scope === 'capability' && (
                        <div>
                            <label htmlFor="cm-ks-capability" style={labelStyle}>能力</label>
                            <select id="cm-ks-capability" style={{ ...inputStyle, maxWidth: 360 }} value={capabilityId} onChange={(e) => setCapabilityId(e.target.value)}>
                                <option value="">选择开放清单里的能力</option>
                                {entries.map((e) => <option key={e.capabilityId} value={e.capabilityId}>{e.displayName}（{e.workflowName}）</option>)}
                            </select>
                        </div>
                    )}
                    {scope === 'client' && (
                        clients.length > 0 ? (
                            <div>
                                <label htmlFor="cm-ks-client" style={labelStyle}>客户端</label>
                                <select id="cm-ks-client" style={{ ...inputStyle, maxWidth: 360 }} value={clientId} onChange={(e) => setClientId(e.target.value)}>
                                    <option value="">选择客户端</option>
                                    {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                                </select>
                            </div>
                        ) : (
                            <div>
                                <label htmlFor="cm-ks-client-id" style={labelStyle}>客户端 ID</label>
                                <input id="cm-ks-client-id" style={{ ...inputStyle, maxWidth: 360 }} value={clientId} onChange={(e) => setClientId(e.target.value.trim())} />
                            </div>
                        )
                    )}
                    {scope === 'user' && (
                        <div>
                            <label htmlFor="cm-ks-user" style={labelStyle}>用户 ID</label>
                            <input id="cm-ks-user" style={{ ...inputStyle, maxWidth: 360 }} value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="例如 u-zhangsan" />
                        </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <button
                            type="button"
                            style={buttonStyle('danger', { disabled: targetMissing || alreadyStopped })}
                            disabled={targetMissing || alreadyStopped}
                            title={alreadyStopped ? '已经在急停中，在「当前状态」里查看或解除' : undefined}
                            onClick={openConfirm}
                        >
                            <OctagonAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                            {scope === 'global' ? '停止全部 MCP 调用…' : '急停…'}
                        </button>
                        {alreadyStopped && <span style={{ fontSize: 12, color: 'var(--cm-text-secondary)' }}>已经在急停中，在「当前状态」里查看或解除。</span>}
                    </div>
                </section>
            )}

            {switches && history.length > 0 && (
                <section aria-label="历史记录">
                    <button type="button" style={buttonStyle('ghost', { size: 'sm' })} aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}>
                        {showHistory ? '收起历史记录' : `查看历史记录（${history.length}）`}
                    </button>
                    {showHistory && (
                        <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {history.map((k) => (
                                <li key={k.id} style={{ display: 'flex', gap: 12, alignItems: 'flex-start', lineHeight: 1.6 }}>
                                    <Badge tone="skipped" icon={Undo2}>已解除</Badge>
                                    <div>
                                        <div><b>{SCOPE_LABEL[k.target.scope]}</b> · {describeTarget(k)}</div>
                                        <div style={{ color: 'var(--cm-text-secondary)', fontSize: 12 }}>
                                            启用 {formatTime(k.activatedAt)} · {k.activatedBy} · {k.reason}；解除 {formatTime(k.releasedAt)} · {k.releasedBy ?? '—'} · {k.releaseReason ?? '—'}
                                        </div>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            )}

            {confirming && (
                <KillSwitchDialog
                    provider={capabilities}
                    theme={theme}
                    target={confirming.target}
                    targetName={confirming.name}
                    onClose={() => setConfirming(null)}
                    onDone={(k) => {
                        track('kill_switch_changed', { action: 'activate', scope: k.target.scope });
                        setConfirming(null);
                        setNotice(`已启用急停：${SCOPE_LABEL[k.target.scope]} · ${describeTarget(k)}${effectText(k) ? `（${effectText(k)}）` : ''}。`);
                        setNonce((n) => n + 1);
                    }}
                />
            )}
            {releasing && (
                <AdminDialog
                    title={`解除「${describeTarget(releasing)}」的急停？`}
                    theme={theme}
                    onClose={() => { if (!busy) { setReleasing(null); setReleaseReason(''); } }}
                    footer={
                        <>
                            <button type="button" style={buttonStyle('secondary')} disabled={busy} onClick={() => { setReleasing(null); setReleaseReason(''); }}>保持急停</button>
                            <button type="button" style={buttonStyle('primary', { disabled: busy || !releaseReason.trim() })} disabled={busy || !releaseReason.trim()} onClick={release}>
                                {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                                解除急停
                            </button>
                        </>
                    }
                >
                    <div>{releaseNote(releasing.target)}</div>
                    <div>
                        <label htmlFor="cm-ks-release-reason" style={labelStyle}>解除原因（写入审计）</label>
                        <input id="cm-ks-release-reason" style={inputStyle} value={releaseReason} onChange={(e) => setReleaseReason(e.target.value)} placeholder="例如：问题已排查并修复" />
                    </div>
                    {releaseError && <Notice kind="error">{releaseError}</Notice>}
                </AdminDialog>
            )}
        </div>
    );
}
