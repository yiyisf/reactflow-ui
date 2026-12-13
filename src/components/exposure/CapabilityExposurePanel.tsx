import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { CircleCheck, CircleX, Clock, LoaderCircle, Sparkles } from 'lucide-react';
import type { WorkflowDef } from '../../types/conductor';
import type {
    CapabilityAnalysis,
    CapabilityExposure,
    CapabilityExposureProvider,
    CapabilitySideEffects,
    CapabilityViewer,
    KillSwitch,
    OutputDisclosure,
} from '../../exposure/types';
import { activeFor, activeGlobal } from './killSwitchModel';
import { ModalShell } from '../onboarding/ModalShell';
import {
    Badge,
    Notice,
    buttonStyle,
    codeStyle,
    errorMessage,
    formatTime,
    inputStyle,
    isAbortError,
    labelStyle,
    sectionTitleStyle,
    useDelayedFlag,
} from './ui';
import { REVIEW_LABEL, RISK_LABEL, canSubmitExposure, localExposureChecks, outputFields, sideEffectsBlock } from './checks';

export interface CapabilityExposurePanelProps {
    provider: CapabilityExposureProvider;
    /** 当前画布上的流程定义：名称与版本对应流程库里的已发布版本 */
    workflowDef: WorkflowDef;
    onClose: () => void;
    /** 提交或撤回后回调（埋点用） */
    onChanged?: (event: { type: 'submitted' | 'withdrawn'; capabilityId: string }) => void;
}

const DISCLOSURE_OPTIONS: Array<{ value: OutputDisclosure; label: string }> = [
    { value: 'human_only', label: '只给人看' },
    { value: 'mask', label: '打码后返回' },
    { value: 'return', label: '返回给智能体' },
];

interface Loaded {
    viewer: CapabilityViewer;
    exposure: CapabilityExposure | null;
    analysis: CapabilityAnalysis;
}

/**
 * 「登记为 AI 能力」（v1.4.0，设计 5.2、6.3）。
 * 能力负责人填写给模型看的说明、输出披露、是否允许团队数字人调用，提交平台评审；也可以撤回。
 * 开放条件以服务端对已发布版本的分析为准；当前画布的检查结果作为提示。
 */
export function CapabilityExposurePanel({ provider, workflowDef, onClose, onChanged }: CapabilityExposurePanelProps) {
    const titleId = useId();
    const name = workflowDef.name;
    const version = workflowDef.version ?? 1;

    const [loaded, setLoaded] = useState<Loaded | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);

    const [description, setDescription] = useState('');
    const [allowShared, setAllowShared] = useState(false);
    const [disclosure, setDisclosure] = useState<Record<string, OutputDisclosure>>({});
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [withdrawing, setWithdrawing] = useState(false);
    const [withdrawReason, setWithdrawReason] = useState('');
    // 副作用与回滚（beta.1，设计 5.2）
    const [sideKind, setSideKind] = useState<CapabilitySideEffects['kind']>('read');
    const [reversible, setReversible] = useState(true);
    const [rollbackId, setRollbackId] = useState('');
    const [sideNote, setSideNote] = useState('');
    /** 回滚能力的候选：已登记的能力（宿主提供开放清单时） */
    const [rollbackOptions, setRollbackOptions] = useState<Array<{ id: string; label: string }>>([]);

    useEffect(() => {
        const ac = new AbortController();
        Promise.all([
            provider.getViewer(ac.signal),
            provider.getExposure(name, version, ac.signal),
            provider.analyze(name, version, ac.signal),
        ]).then(
            ([viewer, exposure, analysis]) => {
                if (ac.signal.aborted) return;
                setLoaded({ viewer, exposure, analysis });
                setLoadError(null);
                setDescription(exposure?.description ?? workflowDef.description ?? '');
                setAllowShared(exposure?.allowSharedClients ?? false);
                setDisclosure(exposure?.outputDisclosure ?? {});
                setSideKind(exposure?.sideEffects?.kind ?? 'read');
                setReversible(exposure?.sideEffects?.reversible ?? true);
                setRollbackId(exposure?.sideEffects?.rollbackCapabilityId ?? '');
                setSideNote(exposure?.sideEffects?.note ?? '');
            },
            (e: unknown) => {
                if (ac.signal.aborted || isAbortError(e)) return;
                setLoadError(errorMessage(e, '读取能力登记信息失败'));
            },
        );
        return () => ac.abort();
        // workflowDef.description 只作为首次填写的默认值
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [provider, name, version, nonce]);

    // 急停状态（beta.1）：全局或这个能力已急停时提示；读不到不影响登记
    const [switches, setSwitches] = useState<KillSwitch[]>([]);
    useEffect(() => {
        if (typeof provider.listKillSwitches !== 'function') return;
        const ac = new AbortController();
        provider.listKillSwitches(ac.signal).then((list) => { if (!ac.signal.aborted) setSwitches(list); }, () => {});
        return () => ac.abort();
    }, [provider]);

    // 回滚能力的候选只是便利，读不到也不影响登记
    useEffect(() => {
        if (typeof provider.listOpenList !== 'function') return;
        const ac = new AbortController();
        provider.listOpenList(ac.signal).then(
            (list) => {
                if (!ac.signal.aborted) {
                    setRollbackOptions(list.filter((e) => e.workflowName !== name).map((e) => ({ id: e.capabilityId, label: e.displayName })));
                }
            },
            () => {},
        );
        return () => ac.abort();
    }, [provider, name]);

    const sideEffects: CapabilitySideEffects = useMemo(() => ({
        kind: sideKind,
        reversible: sideKind === 'read' ? true : reversible,
        ...(sideKind !== 'read' && reversible && rollbackId.trim() ? { rollbackCapabilityId: rollbackId.trim() } : {}),
        ...(sideNote.trim() ? { note: sideNote.trim() } : {}),
    }), [sideKind, reversible, rollbackId, sideNote]);
    const sideBlock = sideEffectsBlock(sideEffects);

    const showSpinner = useDelayedFlag(!loaded && !loadError);
    const local = useMemo(() => localExposureChecks(workflowDef), [workflowDef]);
    const fields = useMemo(() => outputFields(workflowDef), [workflowDef]);
    const gate = canSubmitExposure(loaded?.analysis ?? null, description, sideEffects);
    const exposure = loaded?.exposure ?? null;

    const submit = useCallback(async () => {
        if (!loaded || !gate.ok) return;
        setBusy(true);
        setActionError(null);
        try {
            const r = await provider.submit({
                workflowName: name,
                version,
                description: description.trim(),
                outputDisclosure: Object.fromEntries(fields.map((f) => [f, disclosure[f] ?? 'human_only'])),
                allowSharedClients: allowShared,
                owner: loaded.viewer.user,
                sideEffects,
            });
            setNotice('已提交，等待平台评审。评审通过后，管理员在开放清单里决定是否经 MCP 开放。');
            setNonce((n) => n + 1);
            onChanged?.({ type: 'submitted', capabilityId: r.capabilityId });
        } catch (e) {
            setActionError(errorMessage(e, '提交失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [loaded, gate.ok, provider, name, version, description, fields, disclosure, allowShared, sideEffects, onChanged]);

    const withdraw = useCallback(async () => {
        if (!exposure || !withdrawReason.trim()) return;
        setBusy(true);
        setActionError(null);
        try {
            await provider.withdraw(exposure.capabilityId, withdrawReason.trim());
            setNotice('已撤回登记。这个流程不再作为 AI 能力开放。');
            setWithdrawing(false);
            setWithdrawReason('');
            setNonce((n) => n + 1);
            onChanged?.({ type: 'withdrawn', capabilityId: exposure.capabilityId });
        } catch (e) {
            setActionError(errorMessage(e, '撤回失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [exposure, withdrawReason, provider, onChanged]);

    const footer = loaded ? (
        <>
            {exposure && !withdrawing && (
                <button type="button" style={{ ...buttonStyle('ghost', { disabled: busy }), marginRight: 'auto' }} disabled={busy} onClick={() => setWithdrawing(true)}>
                    撤回登记
                </button>
            )}
            <button type="button" style={buttonStyle('secondary')} onClick={onClose}>取消</button>
            <button
                type="button"
                style={buttonStyle('primary', { disabled: busy || !gate.ok })}
                disabled={busy || !gate.ok}
                title={gate.ok ? undefined : gate.reason}
                onClick={submit}
            >
                {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                {exposure ? '更新并重新提交评审' : '提交评审'}
            </button>
        </>
    ) : (
        <button type="button" style={buttonStyle('secondary')} onClick={onClose}>取消</button>
    );

    return (
        <ModalShell titleId={titleId} title="登记为 AI 能力" onClose={onClose} footer={footer} width={600}>
            <div className="cm-exposure-root" style={{ display: 'flex', flexDirection: 'column', gap: 16, fontSize: 13, color: 'var(--cm-text-primary)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" style={{ color: 'var(--cm-ai)' }} />
                    <span style={codeStyle}>{name}</span>
                    <span style={{ color: 'var(--cm-text-muted)' }}>v{version}</span>
                    {exposure && <ReviewBadge status={exposure.reviewStatus} />}
                </div>
                <div style={{ color: 'var(--cm-text-secondary)', lineHeight: 1.6 }}>
                    登记后，智能体可以经 MCP 按调用人的权限运行这个流程。是否真正开放、开放给哪些客户端，由管理员在开放清单里决定。
                </div>

                {loadError && (
                    <Notice kind="error">
                        {loadError}。
                        <button type="button" style={{ ...buttonStyle('ghost', { size: 'sm' }), marginLeft: 8 }} onClick={() => { setLoadError(null); setNonce((n) => n + 1); }}>
                            重试
                        </button>
                    </Notice>
                )}
                {showSpinner && (
                    <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--cm-text-muted)' }}>
                        <LoaderCircle size={16} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />
                        正在读取登记信息与开放条件…
                    </div>
                )}

                {loaded && (
                    <>
                        {activeGlobal(switches) && (
                            <Notice kind="warning">
                                MCP 已全局急停（原因：{activeGlobal(switches)!.reason}）：智能体现在不能经 MCP 运行能力。登记不受影响，解除后生效。
                            </Notice>
                        )}
                        {exposure && activeFor(switches, 'capability', exposure.capabilityId) && (
                            <Notice kind="warning">
                                这个能力已急停（原因：{activeFor(switches, 'capability', exposure.capabilityId)!.reason}）：智能体现在不能经 MCP 运行它。由管理员在 MCP 急停页面解除。
                            </Notice>
                        )}
                        {notice && <Notice kind="info">{notice}</Notice>}
                        {exposure?.reviewStatus === 'rejected' && exposure.reviewComment && (
                            <Notice kind="warning">评审意见：{exposure.reviewComment}</Notice>
                        )}

                        <section>
                            <h3 style={sectionTitleStyle}>风险级别</h3>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                <Badge tone="neutral">{RISK_LABEL[loaded.analysis.riskLevel]}</Badge>
                                {loaded.analysis.riskReasons.map((r) => (
                                    <span key={`${r.taskRef}-${r.action}`} style={{ color: 'var(--cm-text-muted)', fontSize: 12 }}>
                                        依据：<span style={codeStyle}>{r.taskRef}</span> {r.action}
                                    </span>
                                ))}
                            </div>
                        </section>

                        <section>
                            <h3 style={sectionTitleStyle}>开放条件（已发布版本 v{version}）</h3>
                            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {loaded.analysis.blockers.length === 0
                                    ? <CheckRow ok label="满足开放条件" />
                                    : loaded.analysis.blockers.map((b, i) => <CheckRow key={i} ok={false} label={b.message} />)}
                            </ul>
                        </section>

                        <section>
                            <h3 style={sectionTitleStyle}>当前画布的检查</h3>
                            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {local.map((c) => <CheckRow key={c.id} ok={c.ok} label={c.label} fix={c.fix} />)}
                            </ul>
                            <div style={{ marginTop: 6, fontSize: 12, color: 'var(--cm-text-muted)' }}>
                                按当前画布上的定义检查，发布新版本后才会体现在上面的开放条件里。
                            </div>
                        </section>

                        <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                            <div>
                                <label htmlFor={`${titleId}-desc`} style={labelStyle}>给模型看的说明</label>
                                <textarea
                                    id={`${titleId}-desc`}
                                    rows={3}
                                    style={{ ...inputStyle, resize: 'vertical' }}
                                    value={description}
                                    onChange={(e) => setDescription(e.target.value)}
                                    placeholder="这个能力做什么、什么时候用、需要哪些参数。智能体据此判断是否调用"
                                />
                            </div>

                            {fields.length > 0 && (
                                <div>
                                    <span style={labelStyle}>输出披露（未设置的字段只给人看）</span>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                        {fields.map((f) => (
                                            <div key={f} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                                <span style={{ ...codeStyle, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{f}</span>
                                                <select
                                                    aria-label={`${f} 的披露方式`}
                                                    style={{ ...inputStyle, width: 140, flex: 'none' }}
                                                    value={disclosure[f] ?? 'human_only'}
                                                    onChange={(e) => setDisclosure((d) => ({ ...d, [f]: e.target.value as OutputDisclosure }))}
                                                >
                                                    {DISCLOSURE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                                                </select>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            <fieldset style={{ margin: 0, padding: 0, border: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
                                <legend style={{ ...labelStyle, padding: 0 }}>副作用与回滚</legend>
                                <div role="radiogroup" aria-label="副作用" style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                                    {([['read', '只读'], ['write', '会修改'], ['delete', '会删除']] as const).map(([k, label]) => (
                                        <label key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                                            <input type="radio" name={`${titleId}-side`} checked={sideKind === k} onChange={() => setSideKind(k)} />
                                            {label}
                                        </label>
                                    ))}
                                </div>
                                {sideKind !== 'read' && (
                                    <>
                                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                                            <input type="checkbox" checked={reversible} onChange={(e) => setReversible(e.target.checked)} />
                                            可逆：出问题时能恢复到运行前的状态
                                        </label>
                                        {reversible && (
                                            <div>
                                                <label htmlFor={`${titleId}-rollback`} style={labelStyle}>回滚用的能力（可选，填能力 ID 或从已登记的能力里选）</label>
                                                <input
                                                    id={`${titleId}-rollback`}
                                                    list={`${titleId}-rollback-options`}
                                                    style={inputStyle}
                                                    value={rollbackId}
                                                    onChange={(e) => setRollbackId(e.target.value)}
                                                    placeholder="例如 cap-12"
                                                />
                                                <datalist id={`${titleId}-rollback-options`}>
                                                    {rollbackOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                                                </datalist>
                                            </div>
                                        )}
                                    </>
                                )}
                                <div>
                                    <label htmlFor={`${titleId}-side-note`} style={labelStyle}>补充说明（可选）</label>
                                    <input
                                        id={`${titleId}-side-note`}
                                        style={inputStyle}
                                        value={sideNote}
                                        onChange={(e) => setSideNote(e.target.value)}
                                        placeholder="例如：只新增快照，不改动原云主机"
                                    />
                                </div>
                                {sideBlock && <Notice kind="warning">{sideBlock}。如果能恢复，勾选「可逆」并填写回滚能力。</Notice>}
                            </fieldset>

                            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
                                <input type="checkbox" checked={allowShared} onChange={(e) => setAllowShared(e.target.checked)} style={{ marginTop: 3 }} />
                                <span>
                                    允许团队数字人调用
                                    <span style={{ display: 'block', fontSize: 12, color: 'var(--cm-text-muted)', lineHeight: 1.6 }}>
                                        团队数字人以负责人的名义调用，群里任何人都能借它发起运行。只对风险可控、流程内有审批的能力打开。
                                    </span>
                                </span>
                            </label>

                            <div style={{ fontSize: 12, color: 'var(--cm-text-muted)' }}>
                                负责人：{loaded.viewer.user.name}
                                {exposure && <> · 上次更新 {formatTime(exposure.updatedAt)}</>}
                            </div>
                        </section>

                        {withdrawing && exposure && (
                            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                <label htmlFor={`${titleId}-withdraw`} style={labelStyle}>撤回原因</label>
                                <input
                                    id={`${titleId}-withdraw`}
                                    style={inputStyle}
                                    value={withdrawReason}
                                    onChange={(e) => setWithdrawReason(e.target.value)}
                                    placeholder="例如：流程下线、改由其他能力替代"
                                />
                                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                                    <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => { setWithdrawing(false); setWithdrawReason(''); }}>
                                        保留登记
                                    </button>
                                    <button
                                        type="button"
                                        style={buttonStyle('danger', { size: 'sm', disabled: busy || !withdrawReason.trim() })}
                                        disabled={busy || !withdrawReason.trim()}
                                        onClick={withdraw}
                                    >
                                        撤回登记，停止开放
                                    </button>
                                </div>
                            </section>
                        )}

                        {actionError && <Notice kind="error">{actionError}</Notice>}
                    </>
                )}
            </div>
        </ModalShell>
    );
}

function ReviewBadge({ status }: { status: CapabilityExposure['reviewStatus'] }) {
    if (status === 'approved') return <Badge tone="success" icon={CircleCheck}>{REVIEW_LABEL.approved}</Badge>;
    if (status === 'rejected') return <Badge tone="failed" icon={CircleX}>{REVIEW_LABEL.rejected}</Badge>;
    return <Badge tone="pending" icon={Clock}>{REVIEW_LABEL.pending}</Badge>;
}

function CheckRow({ ok, label, fix }: { ok: boolean; label: string; fix?: string }) {
    return (
        <li style={{ display: 'flex', gap: 8, alignItems: 'flex-start', listStyle: 'none' }}>
            {ok ? (
                <Badge tone="success" icon={CircleCheck}>满足</Badge>
            ) : (
                <Badge tone="failed" icon={CircleX}>不满足</Badge>
            )}
            <span style={{ lineHeight: '22px' }}>
                {label}
                {!ok && fix && <span style={{ display: 'block', fontSize: 12, color: 'var(--cm-text-muted)', lineHeight: 1.6 }}>{fix}</span>}
            </span>
        </li>
    );
}
