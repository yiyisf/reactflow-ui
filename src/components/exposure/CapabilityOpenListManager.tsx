import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { CircleCheck, CircleMinus, Eye, History, LoaderCircle, OctagonAlert, RefreshCw, RotateCcw, TriangleAlert, UsersRound } from 'lucide-react';
import type { CapabilityExposureProvider, CapabilityViewer, KillSwitch, OpenListChange, OpenListEntry } from '../../exposure/types';
import type { TelemetrySink } from '../../telemetry/types';
import { useAdminTelemetry } from '../../telemetry/useTelemetry';
import { KillSwitchDialog } from './KillSwitchDialog';
import { activeFor } from './killSwitchModel';
import { AdminDialog } from './AdminDialog';
import { RISK_LABEL, sideEffectsLabel } from './checks';
import {
    Badge, Notice, buttonStyle, codeStyle, errorMessage, formatTime, inputStyle, isAbortError, labelStyle, useDelayedFlag,
} from './ui';
import {
    CLIENT_TYPES, describeChange, draftOf, patchOf, riskOptions, validateDraft, type OpenListDraft,
} from './openListModel';

export interface CapabilityOpenListManagerProps {
    provider: CapabilityExposureProvider;
    /** 宿主管理页的主题；组件根节点带 data-mode */
    theme?: 'dark' | 'light';
    /** 可选：接入埋点（`open_list_changed`、`kill_switch_changed`，`ide` 记为 `admin`） */
    telemetry?: TelemetrySink;
}

/**
 * 开放清单管理（v1.4.0，设计 5.2.1）：哪些能力经 MCP 开放、是否允许团队数字人、允许哪些客户端类型、风险级别（只能调高）、配额。
 * 只有 CMASTER 管理员可以修改，每次修改必须填原因并留下记录。开放给谁沿用 CMASTER 按组织开放流程的权限，这里不配置。
 * 独立组件：宿主挂在自己的管理页上。
 */
export function CapabilityOpenListManager({ provider, theme = 'dark', telemetry }: CapabilityOpenListManagerProps) {
    const track = useAdminTelemetry(telemetry);
    const [viewer, setViewer] = useState<CapabilityViewer | null>(null);
    const [entries, setEntries] = useState<OpenListEntry[] | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);
    const [drafts, setDrafts] = useState<Record<string, OpenListDraft>>({});
    const [saving, setSaving] = useState<OpenListEntry | null>(null);
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [historyFor, setHistoryFor] = useState<string | null>(null);
    const [history, setHistory] = useState<OpenListChange[] | null>(null);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [historyNonce, setHistoryNonce] = useState(0);

    const supported = typeof provider.listOpenList === 'function';
    const canEdit = !!viewer?.isAdmin && typeof provider.updateOpenListEntry === 'function';
    // 急停（beta.1）：标出已急停的能力；管理员可以从行内急停
    const [switches, setSwitches] = useState<KillSwitch[]>([]);
    const [stopping, setStopping] = useState<OpenListEntry | null>(null);
    const canStop = !!viewer?.isAdmin && typeof provider.activateKillSwitch === 'function';

    useEffect(() => {
        if (!supported) return;
        const ac = new AbortController();
        Promise.all([
            provider.getViewer(ac.signal),
            provider.listOpenList!(ac.signal),
            provider.listKillSwitches ? provider.listKillSwitches(ac.signal).catch(() => []) : Promise.resolve([]),
        ]).then(
            ([v, list, ks]) => {
                if (ac.signal.aborted) return;
                setViewer(v);
                setSwitches(ks);
                setEntries(list);
                setDrafts(Object.fromEntries(list.map((e) => [e.capabilityId, draftOf(e)])));
                setLoadError(null);
            },
            (e: unknown) => {
                if (ac.signal.aborted || isAbortError(e)) return;
                setLoadError(errorMessage(e, '读取开放清单失败'));
            },
        );
        return () => ac.abort();
    }, [provider, supported, nonce]);

    useEffect(() => {
        if (!historyFor || typeof provider.listOpenListChanges !== 'function') return;
        const ac = new AbortController();
        provider.listOpenListChanges(historyFor, ac.signal).then(
            (list) => { if (!ac.signal.aborted) { setHistory(list); setHistoryError(null); } },
            (e: unknown) => { if (!ac.signal.aborted && !isAbortError(e)) setHistoryError(errorMessage(e, '读取修改记录失败')); },
        );
        return () => ac.abort();
    }, [historyFor, provider, historyNonce]);

    const showSpinner = useDelayedFlag(supported && !entries && !loadError);

    const setDraft = (id: string, patch: Partial<OpenListDraft>) =>
        setDrafts((d) => ({ ...d, [id]: { ...d[id], ...patch } }));

    const confirmSave = useCallback(async () => {
        if (!saving || !provider.updateOpenListEntry) return;
        const d = drafts[saving.capabilityId];
        setBusy(true);
        setSaveError(null);
        try {
            const patch = patchOf(saving, d);
            const next = await provider.updateOpenListEntry(saving.capabilityId, patch, reason.trim());
            const fieldCount = Object.keys(patch).length;
            track('open_list_changed', { fieldCount });
            setEntries((list) => list?.map((e) => (e.capabilityId === next.capabilityId ? next : e)) ?? null);
            setDrafts((ds) => ({ ...ds, [next.capabilityId]: draftOf(next) }));
            setNotice(`已保存「${next.displayName}」的修改，下一次调用即生效。`);
            setSaving(null);
            setReason('');
            if (historyFor === next.capabilityId) {
                setHistory(null);
                setHistoryNonce((n) => n + 1);
            }
        } catch (e) {
            setSaveError(errorMessage(e, '保存失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [saving, provider, drafts, reason, historyFor, track]);

    const pendingChanges = useMemo(() => {
        if (!saving) return [];
        const p = patchOf(saving, drafts[saving.capabilityId]);
        const diff = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, [k === 'riskOverride' ? (saving.riskOverride ?? saving.riskLevel) : saving[k as keyof OpenListEntry], v]]));
        return describeChange({ diff });
    }, [saving, drafts]);

    return (
        <div data-mode={theme} data-brand="orange" className="cm-exposure-root" style={{ background: 'var(--cm-canvas)', color: 'var(--cm-text-primary)', padding: 24, fontSize: 13, colorScheme: theme, minHeight: '100%', boxSizing: 'border-box' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
                <h1 style={{ margin: 0, fontSize: 18, fontWeight: 700, flex: 1 }}>开放清单</h1>
                {entries && (
                    <button type="button" style={buttonStyle('ghost', { size: 'sm' })} onClick={() => setNonce((n) => n + 1)}>
                        <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />刷新
                    </button>
                )}
            </div>
            <p style={{ margin: '0 0 16px', color: 'var(--cm-text-secondary)', lineHeight: 1.6 }}>
                决定哪些已登记的能力经 MCP 开放给智能体。开放给谁沿用 CMASTER 按组织开放流程的权限，这里不配置；环境与审批由流程自身控制。
            </p>

            {!supported && <Notice kind="info">宿主没有提供开放清单接口（listOpenList），这里无法显示。</Notice>}
            {loadError && (
                <Notice kind="error">
                    {loadError}。
                    <button type="button" style={{ ...buttonStyle('ghost', { size: 'sm' }), marginLeft: 8 }} onClick={() => { setLoadError(null); setNonce((n) => n + 1); }}>重试</button>
                </Notice>
            )}
            {showSpinner && (
                <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--cm-text-muted)' }}>
                    <LoaderCircle size={16} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />正在读取开放清单…
                </div>
            )}
            {entries && viewer && !canEdit && (
                <div style={{ marginBottom: 12 }}>
                    <Notice kind="info">只有 CMASTER 管理员可以修改开放清单。你可以查看当前配置和修改记录。</Notice>
                </div>
            )}
            {notice && <div style={{ marginBottom: 12 }}><Notice kind="info">{notice}</Notice></div>}

            {entries && entries.length === 0 && (
                <div style={{ padding: 32, textAlign: 'center', color: 'var(--cm-text-secondary)', border: '1px dashed var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)' }}>
                    还没有评审通过的能力。能力负责人在 IDE 里「登记为 AI 能力」并通过评审后，会出现在这里。
                </div>
            )}

            {entries && entries.length > 0 && (
                <div style={{ overflowX: 'auto', border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)', background: 'var(--cm-surface-1)' }}>
                    <table className="cm-exposure-table">
                        <thead>
                            <tr>
                                <th scope="col">能力</th>
                                <th scope="col">风险级别</th>
                                <th scope="col">副作用</th>
                                <th scope="col">经 MCP 开放</th>
                                <th scope="col">团队数字人</th>
                                <th scope="col">客户端类型</th>
                                <th scope="col">每分钟配额</th>
                                <th scope="col"><span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>操作</span></th>
                            </tr>
                        </thead>
                        <tbody>
                            {entries.map((e) => {
                                const d = drafts[e.capabilityId] ?? draftOf(e);
                                const dirty = Object.keys(patchOf(e, d)).length > 0;
                                const invalid = validateDraft(e, d);
                                const rowId = `cap-${e.capabilityId}`;
                                return (
                                    <Fragment key={e.capabilityId}>
                                        <tr>
                                            <td>
                                                <div id={rowId} style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                                    {e.displayName}
                                                    {activeFor(switches, 'capability', e.capabilityId) && (
                                                        <Badge tone="failed" icon={OctagonAlert} title={`急停原因：${activeFor(switches, 'capability', e.capabilityId)!.reason}`}>已急停</Badge>
                                                    )}
                                                </div>
                                                <div style={{ marginTop: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                                                    <span style={codeStyle}>{e.workflowName}</span>
                                                    <span style={{ color: 'var(--cm-text-muted)', fontSize: 12 }}>v{e.version}</span>
                                                </div>
                                            </td>
                                            <td>
                                                {canEdit ? (
                                                    <select
                                                        aria-label={`${e.displayName} 的风险级别`}
                                                        style={{ ...inputStyle, width: 'auto', minWidth: 170 }}
                                                        value={d.effectiveRisk}
                                                        onChange={(ev) => setDraft(e.capabilityId, { effectiveRisk: ev.target.value as OpenListDraft['effectiveRisk'] })}
                                                    >
                                                        {riskOptions(e.riskLevel).map((r) => (
                                                            <option key={r} value={r}>{RISK_LABEL[r]}{r === e.riskLevel ? '（计算结果）' : ''}</option>
                                                        ))}
                                                    </select>
                                                ) : (
                                                    <Badge tone="neutral">{RISK_LABEL[d.effectiveRisk]}</Badge>
                                                )}
                                            </td>
                                            <td><SideEffectsCell entry={e} /></td>
                                            <td>
                                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: canEdit ? 'pointer' : 'default' }}>
                                                    {canEdit && (
                                                        <input type="checkbox" checked={d.exposedViaMcp} onChange={(ev) => setDraft(e.capabilityId, { exposedViaMcp: ev.target.checked })} aria-describedby={rowId} />
                                                    )}
                                                    {d.exposedViaMcp
                                                        ? <Badge tone="success" icon={CircleCheck}>开放</Badge>
                                                        : <Badge tone="skipped" icon={CircleMinus}>不开放</Badge>}
                                                </label>
                                            </td>
                                            <td>
                                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: canEdit ? 'pointer' : 'default' }}>
                                                    {canEdit && (
                                                        <input type="checkbox" checked={d.allowSharedClients} onChange={(ev) => setDraft(e.capabilityId, { allowSharedClients: ev.target.checked })} aria-describedby={rowId} />
                                                    )}
                                                    {d.allowSharedClients
                                                        ? <Badge tone="ai" icon={UsersRound}>允许</Badge>
                                                        : <span style={{ color: 'var(--cm-text-muted)' }}>不允许</span>}
                                                </label>
                                            </td>
                                            <td>
                                                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                                                    {CLIENT_TYPES.map((t) => {
                                                        const on = d.clientTypes.includes(t.value);
                                                        return canEdit ? (
                                                            <label key={t.value} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                                                                <input
                                                                    type="checkbox"
                                                                    checked={on}
                                                                    onChange={(ev) => setDraft(e.capabilityId, {
                                                                        clientTypes: ev.target.checked ? [...d.clientTypes, t.value] : d.clientTypes.filter((x) => x !== t.value),
                                                                    })}
                                                                />
                                                                {t.label}
                                                            </label>
                                                        ) : on ? <span key={t.value}>{t.label}</span> : null;
                                                    })}
                                                </div>
                                            </td>
                                            <td>
                                                {canEdit ? (
                                                    <input
                                                        type="number"
                                                        min={1}
                                                        step={1}
                                                        aria-label={`${e.displayName} 的每分钟配额`}
                                                        style={{ ...inputStyle, width: 90 }}
                                                        value={Number.isFinite(d.quota.perMinute) ? d.quota.perMinute : ''}
                                                        onChange={(ev) => setDraft(e.capabilityId, { quota: { perMinute: ev.target.value === '' ? NaN : Number(ev.target.value) } })}
                                                    />
                                                ) : (
                                                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>{e.quota.perMinute} 次</span>
                                                )}
                                            </td>
                                            <td style={{ whiteSpace: 'nowrap' }}>
                                                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                                                    {canEdit && dirty && (
                                                        <button
                                                            type="button"
                                                            style={buttonStyle('primary', { size: 'sm', disabled: !!invalid })}
                                                            disabled={!!invalid}
                                                            title={invalid ?? undefined}
                                                            onClick={() => { setSaving(e); setSaveError(null); setNotice(null); }}
                                                        >
                                                            保存修改
                                                        </button>
                                                    )}
                                                    {canEdit && dirty && (
                                                        <button type="button" style={buttonStyle('ghost', { size: 'sm' })} onClick={() => setDraft(e.capabilityId, draftOf(e))}>
                                                            放弃
                                                        </button>
                                                    )}
                                                    {canStop && !activeFor(switches, 'capability', e.capabilityId) && (
                                                        <button type="button" style={buttonStyle('ghost', { size: 'sm' })} onClick={() => { setStopping(e); setNotice(null); }}>
                                                            <OctagonAlert size={14} strokeWidth={1.75} aria-hidden="true" />急停
                                                        </button>
                                                    )}
                                                    {typeof provider.listOpenListChanges === 'function' && (
                                                        <button
                                                            type="button"
                                                            style={buttonStyle('ghost', { size: 'sm' })}
                                                            aria-expanded={historyFor === e.capabilityId}
                                                            onClick={() => {
                                                                setHistory(null);
                                                                setHistoryError(null);
                                                                setHistoryFor((cur) => (cur === e.capabilityId ? null : e.capabilityId));
                                                            }}
                                                        >
                                                            <History size={14} strokeWidth={1.75} aria-hidden="true" />修改记录
                                                        </button>
                                                    )}
                                                </div>
                                                {canEdit && dirty && invalid && (
                                                    <div style={{ marginTop: 4, fontSize: 12, color: 'var(--cm-status-failed)', whiteSpace: 'normal', maxWidth: 220, marginLeft: 'auto' }}>{invalid}</div>
                                                )}
                                            </td>
                                        </tr>
                                        {historyFor === e.capabilityId && (
                                            <tr>
                                                <td colSpan={8} style={{ background: 'var(--cm-surface-0)' }}>
                                                    {historyError && <Notice kind="error">{historyError}</Notice>}
                                                    {!history && !historyError && <span style={{ color: 'var(--cm-text-muted)' }}>正在读取修改记录…</span>}
                                                    {history && history.length === 0 && <span style={{ color: 'var(--cm-text-muted)' }}>还没有修改记录。</span>}
                                                    {history && history.length > 0 && (
                                                        <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
                                                            {history.map((c, i) => (
                                                                <li key={`${c.at}-${i}`}>
                                                                    <span style={{ color: 'var(--cm-text-secondary)' }}>{formatTime(c.at)} · {c.by}</span>
                                                                    <span style={{ marginLeft: 8 }}>原因：{c.reason}</span>
                                                                    <ul style={{ margin: '2px 0 0', paddingLeft: 18, color: 'var(--cm-text-secondary)' }}>
                                                                        {describeChange(c).map((line) => <li key={line}>{line}</li>)}
                                                                    </ul>
                                                                </li>
                                                            ))}
                                                        </ol>
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                    </Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {stopping && (
                <KillSwitchDialog
                    provider={provider}
                    theme={theme}
                    target={{ scope: 'capability', capabilityId: stopping.capabilityId, terminateRunning: false }}
                    targetName={stopping.displayName}
                    onClose={() => setStopping(null)}
                    onDone={(k) => {
                        track('kill_switch_changed', { action: 'activate', scope: k.target.scope });
                        setStopping(null);
                        setSwitches((list) => [k, ...list.filter((x) => x.id !== k.id)]);
                        setNotice(`已急停「${stopping.displayName}」。在 MCP 急停页面解除。`);
                    }}
                />
            )}
            {saving && (
                <AdminDialog
                    title={`保存「${saving.displayName}」的修改？`}
                    theme={theme}
                    onClose={() => { if (!busy) { setSaving(null); setReason(''); } }}
                    footer={
                        <>
                            <button type="button" style={buttonStyle('secondary')} onClick={() => { setSaving(null); setReason(''); }} disabled={busy}>取消</button>
                            <button
                                type="button"
                                style={buttonStyle('primary', { disabled: busy || !reason.trim() })}
                                disabled={busy || !reason.trim()}
                                onClick={confirmSave}
                            >
                                {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                                保存，下一次调用生效
                            </button>
                        </>
                    }
                >
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {pendingChanges.map((line) => <li key={line}>{line}</li>)}
                    </ul>
                    <div style={{ color: 'var(--cm-text-secondary)' }}>
                        关闭开放后，新的计划与运行被拒绝；已经在运行的不受影响，需要停止时用急停。
                    </div>
                    <div>
                        <label htmlFor="cm-openlist-reason" style={labelStyle}>修改原因（写入修改记录）</label>
                        <input
                            id="cm-openlist-reason"
                            style={inputStyle}
                            value={reason}
                            onChange={(ev) => setReason(ev.target.value)}
                            placeholder="例如：首批试点结束，暂停开放"
                        />
                    </div>
                    {saveError && <Notice kind="error">{saveError}</Notice>}
                </AdminDialog>
            )}
        </div>
    );
}

/** 副作用（登记时声明）：只读 / 会修改 · 可逆 / 会删除 · 不可逆；不可逆用警告色 */
function SideEffectsCell({ entry }: { entry: OpenListEntry }) {
    const se = entry.sideEffects;
    const label = sideEffectsLabel(se);
    if (!se || !label) return <span style={{ color: 'var(--cm-text-muted)' }}>未声明</span>;
    const title = [se.rollbackCapabilityId ? `回滚能力：${se.rollbackCapabilityId}` : null, se.note ?? null].filter(Boolean).join('\n') || undefined;
    if (se.kind === 'read') return <Badge tone="neutral" icon={Eye} title={title}>{label}</Badge>;
    if (!se.reversible) return <Badge tone="warning" icon={TriangleAlert} title={title}>{label}</Badge>;
    return <Badge tone="neutral" icon={RotateCcw} title={title}>{label}</Badge>;
}
