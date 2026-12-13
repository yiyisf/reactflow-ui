import { Fragment, useCallback, useEffect, useState } from 'react';
import { Ban, CircleCheck, CircleX, LoaderCircle, RefreshCw, ShieldAlert, TriangleAlert, UsersRound } from 'lucide-react';
import type { AdminAgentGrant, AgentActivity, AgentClient, AgentGrant, AgentGrantProvider, CapabilityExposureProvider, ClientRegistration } from '../../exposure/types';
import { KillSwitchDialog } from './KillSwitchDialog';
import type { IdeEventName, TelemetrySink } from '../../telemetry/types';
import { useAdminTelemetry } from '../../telemetry/useTelemetry';
import { AdminDialog } from './AdminDialog';
import { Badge, Notice, buttonStyle, codeStyle, errorMessage, formatTime, inputStyle, isAbortError, labelStyle, useDelayedFlag } from './ui';
import { OUTCOME_LABEL, REGISTRATION_LABEL, SCOPE_LABEL, daysLeft, isUnverifiedClient } from './grantModel';

export interface AgentGrantManagerProps {
    provider: AgentGrantProvider;
    /** 宿主管理页的主题；组件根节点带 data-mode */
    theme?: 'dark' | 'light';
    /** 当前用户是否为 CMASTER 管理员；是且宿主提供了 listClients 时显示「全部客户端」 */
    isAdmin?: boolean;
    /**
     * 可选（beta.1）：提供且实现了 activateKillSwitch 时，「全部客户端」每行用「急停」代替「停用客户端」，
     * 操作进入急停记录，可以在 MCP 急停页面查看与解除
     */
    capabilities?: CapabilityExposureProvider;
    /** 可选：接入埋点（行内急停上报 `kill_switch_changed`，`ide` 记为 `admin`） */
    telemetry?: TelemetrySink;
}

type Tab = 'mine' | 'clients';

/**
 * 智能体授权管理（v1.4.0，设计 4.5）：用户查看自己授权过的智能体、它们替自己做了什么，并可以撤销；
 * 管理员查看全部客户端并可以停用。独立组件：宿主挂在自己的管理页上。
 */
export function AgentGrantManager({ provider, theme = 'dark', isAdmin = false, capabilities, telemetry }: AgentGrantManagerProps) {
    const track = useAdminTelemetry(telemetry);
    const showClients = isAdmin && typeof provider.listClients === 'function';
    const [tab, setTab] = useState<Tab>('mine');
    return (
        <div data-mode={theme} data-brand="orange" className="cm-exposure-root" style={{ background: 'var(--cm-canvas)', color: 'var(--cm-text-primary)', padding: 24, fontSize: 13, colorScheme: theme, minHeight: '100%', boxSizing: 'border-box' }}>
            <h1 style={{ margin: '0 0 8px', fontSize: 18, fontWeight: 700 }}>智能体授权</h1>
            <p style={{ margin: '0 0 16px', color: 'var(--cm-text-secondary)', lineHeight: 1.6 }}>
                智能体只能在你授权的范围内、以你的权限调用 CMASTER。在浏览器里退出登录不会撤销这些授权，要撤销请在这里操作；离职或调岗时会自动撤销。
            </p>
            {showClients && (
                <div role="tablist" aria-label="授权管理" style={{ display: 'flex', gap: 4, marginBottom: 16, borderBottom: '1px solid var(--cm-border-default)' }}>
                    {([['mine', '我的授权'], ['clients', '全部客户端']] as const).map(([k, label]) => (
                        <button
                            key={k}
                            role="tab"
                            type="button"
                            aria-selected={tab === k}
                            onClick={() => setTab(k)}
                            style={{
                                background: 'transparent', border: 'none', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer',
                                padding: '8px 12px', marginBottom: -1,
                                color: tab === k ? 'var(--cm-text-primary)' : 'var(--cm-text-secondary)',
                                borderBottom: tab === k ? '2px solid var(--color-accent)' : '2px solid transparent',
                            }}
                        >
                            {label}
                        </button>
                    ))}
                </div>
            )}
            {tab === 'mine' || !showClients ? <MyGrants provider={provider} theme={theme} /> : <AllClients provider={provider} theme={theme} capabilities={capabilities} track={track} />}
        </div>
    );
}

function RegistrationBadge({ registration }: { registration: ClientRegistration }) {
    if (isUnverifiedClient(registration)) {
        return (
            <Badge tone="warning" icon={TriangleAlert} title="动态注册的客户端，名称由客户端自报，未经核实">
                {REGISTRATION_LABEL[registration]} · 名称未核实
            </Badge>
        );
    }
    return <Badge tone="neutral">{REGISTRATION_LABEL[registration]}</Badge>;
}

function MyGrants({ provider, theme }: { provider: AgentGrantProvider; theme: 'dark' | 'light' }) {
    const [grants, setGrants] = useState<AgentGrant[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);
    const [expanded, setExpanded] = useState<string | null>(null);
    const [revoking, setRevoking] = useState<AgentGrant | null>(null);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    useEffect(() => {
        const ac = new AbortController();
        provider.listMyGrants(ac.signal).then(
            (list) => { if (!ac.signal.aborted) { setGrants(list); setError(null); } },
            (e: unknown) => { if (!ac.signal.aborted && !isAbortError(e)) setError(errorMessage(e, '读取授权失败')); },
        );
        return () => ac.abort();
    }, [provider, nonce]);
    const spinner = useDelayedFlag(!grants && !error);

    const revoke = useCallback(async () => {
        if (!revoking) return;
        setBusy(true);
        setActionError(null);
        try {
            await provider.revoke(revoking.grantId);
            setGrants((g) => g?.filter((x) => x.grantId !== revoking.grantId) ?? null);
            setNotice(`已撤销对「${revoking.client.name}」的授权。它最迟 5 分钟后无法再以你的身份调用。`);
            if (expanded === revoking.grantId) setExpanded(null);
            setRevoking(null);
        } catch (e) {
            setActionError(errorMessage(e, '撤销失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [revoking, provider, expanded]);

    return (
        <section aria-label="我的授权" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {error && (
                <Notice kind="error">
                    {error}。
                    <button type="button" style={{ ...buttonStyle('ghost', { size: 'sm' }), marginLeft: 8 }} onClick={() => { setError(null); setNonce((n) => n + 1); }}>重试</button>
                </Notice>
            )}
            {spinner && <Loading text="正在读取授权…" />}
            {notice && <Notice kind="info">{notice}</Notice>}
            {grants && grants.length === 0 && (
                <Empty text="你还没有授权任何智能体。在智能体工具里连接 CMASTER 时，会打开授权确认页。" />
            )}
            {grants?.map((g) => {
                const left = daysLeft(g.expiresAt);
                return (
                    <article key={g.grantId} style={{ border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)', background: 'var(--cm-surface-1)', padding: 16 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{g.client.name}</h2>
                            <RegistrationBadge registration={g.client.registration} />
                            {g.client.shared && <Badge tone="ai" icon={UsersRound} title="团队数字人以你的名义调用，群里任何人都能借它发起运行">团队数字人 · 以你的名义</Badge>}
                            <span style={{ flex: 1 }} />
                            <button
                                type="button"
                                style={buttonStyle('ghost', { size: 'sm' })}
                                aria-expanded={expanded === g.grantId}
                                onClick={() => setExpanded((c) => (c === g.grantId ? null : g.grantId))}
                            >
                                {expanded === g.grantId ? '收起调用记录' : '查看调用记录'}
                            </button>
                            <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => { setRevoking(g); setActionError(null); setNotice(null); }}>
                                撤销授权
                            </button>
                        </div>
                        <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {g.scopes.map((s) => <span key={s} style={codeStyle} title={s}>{SCOPE_LABEL[s] ?? s}</span>)}
                        </div>
                        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--cm-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                            授权于 {formatTime(g.createdAt)} · 最近使用 {formatTime(g.lastUsedAt)} · {left > 0 ? `${left} 天后到期，到期需要重新授权` : '已到期，需要重新授权'}
                        </div>
                        {expanded === g.grantId && <Activity provider={provider} grantId={g.grantId} shared={g.client.shared} />}
                    </article>
                );
            })}
            {revoking && (
                <AdminDialog
                    title={`撤销对「${revoking.client.name}」的授权？`}
                    theme={theme}
                    onClose={() => { if (!busy) setRevoking(null); }}
                    footer={
                        <>
                            <button type="button" style={buttonStyle('secondary')} disabled={busy} onClick={() => setRevoking(null)}>保留授权</button>
                            <button type="button" style={buttonStyle('danger', { disabled: busy })} disabled={busy} onClick={revoke}>
                                {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                                撤销授权
                            </button>
                        </>
                    }
                >
                    <div>撤销后，{revoking.client.name} 最迟 5 分钟后无法再以你的身份调用 CMASTER；已经在运行的流程不受影响。以后要用，需要重新授权。</div>
                    {revoking.client.shared && <Notice kind="warning">这是团队数字人：撤销后，群里所有人都无法再通过它发起运行。</Notice>}
                    {actionError && <Notice kind="error">{actionError}</Notice>}
                </AdminDialog>
            )}
        </section>
    );
}

function Activity({ provider, grantId, shared }: { provider: AgentGrantProvider; grantId: string; shared: boolean }) {
    const [items, setItems] = useState<AgentActivity[] | null>(null);
    const [cursor, setCursor] = useState<string | undefined>(undefined);
    const [next, setNext] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const ac = new AbortController();
        provider.listActivity(grantId, cursor ? { cursor } : undefined, ac.signal).then(
            (r) => {
                if (ac.signal.aborted) return;
                setItems((prev) => (cursor ? [...(prev ?? []), ...r.items] : r.items));
                setNext(r.nextCursor);
                setError(null);
            },
            (e: unknown) => { if (!ac.signal.aborted && !isAbortError(e)) setError(errorMessage(e, '读取调用记录失败')); },
        );
        return () => ac.abort();
    }, [provider, grantId, cursor]);

    return (
        <div style={{ marginTop: 12, borderTop: '1px solid var(--cm-border-subtle)', paddingTop: 12 }}>
            {error && <Notice kind="error">{error}</Notice>}
            {!items && !error && <span style={{ color: 'var(--cm-text-muted)' }}>正在读取调用记录…</span>}
            {items && items.length === 0 && <span style={{ color: 'var(--cm-text-muted)' }}>还没有调用记录。</span>}
            {items && items.length > 0 && (
                <table className="cm-exposure-table">
                    <thead>
                        <tr>
                            <th scope="col">时间</th>
                            <th scope="col">调用</th>
                            <th scope="col">结果</th>
                            {shared && <th scope="col">群内请求人（平台自报，未核实）</th>}
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((a, i) => (
                            <tr key={`${a.at}-${i}`}>
                                <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{formatTime(a.at)}</td>
                                <td>
                                    <span style={codeStyle}>{a.tool}</span>
                                    {a.workflowId && <span style={{ marginLeft: 6, color: 'var(--cm-text-muted)', fontSize: 12 }}>运行 {a.workflowId}</span>}
                                </td>
                                <td>
                                    <OutcomeBadge outcome={a.outcome} />
                                    {a.reason && <div style={{ marginTop: 4, fontSize: 12, color: 'var(--cm-text-secondary)' }}>{a.reason}</div>}
                                </td>
                                {shared && <td style={{ color: 'var(--cm-text-secondary)' }}>{a.untrustedRequester ?? '—'}</td>}
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {next && (
                <button type="button" style={{ ...buttonStyle('ghost', { size: 'sm' }), marginTop: 8 }} onClick={() => setCursor(next)}>
                    加载更多
                </button>
            )}
        </div>
    );
}

function OutcomeBadge({ outcome }: { outcome: AgentActivity['outcome'] }) {
    if (outcome === 'success') return <Badge tone="success" icon={CircleCheck}>{OUTCOME_LABEL.success}</Badge>;
    if (outcome === 'denied') return <Badge tone="warning" icon={ShieldAlert}>{OUTCOME_LABEL.denied}</Badge>;
    return <Badge tone="failed" icon={CircleX}>{OUTCOME_LABEL.failed}</Badge>;
}

function AllClients({ provider, theme, capabilities, track }: {
    provider: AgentGrantProvider;
    theme: 'dark' | 'light';
    capabilities?: CapabilityExposureProvider;
    track: (name: IdeEventName, props?: Record<string, unknown>) => void;
}) {
    const [clients, setClients] = useState<AgentClient[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);
    const [disabling, setDisabling] = useState<AgentClient | null>(null);
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [expanded, setExpanded] = useState<string | null>(null);
    const [userQuery, setUserQuery] = useState('');
    const [userFilter, setUserFilter] = useState<string | null>(null);
    const canListGrants = typeof provider.listGrants === 'function';
    const killSwitch = capabilities && typeof capabilities.activateKillSwitch === 'function' ? capabilities : null;
    const [stopping, setStopping] = useState<AgentClient | null>(null);

    useEffect(() => {
        if (!provider.listClients) return;
        const ac = new AbortController();
        provider.listClients(ac.signal).then(
            (list) => { if (!ac.signal.aborted) { setClients(list); setError(null); } },
            (e: unknown) => { if (!ac.signal.aborted && !isAbortError(e)) setError(errorMessage(e, '读取客户端失败')); },
        );
        return () => ac.abort();
    }, [provider, nonce]);
    const spinner = useDelayedFlag(!clients && !error);

    const disable = useCallback(async () => {
        if (!disabling || !provider.disableClient) return;
        setBusy(true);
        setActionError(null);
        try {
            await provider.disableClient(disabling.id, reason.trim());
            setNotice(`已停用「${disabling.name}」，并吊销了它名下的全部授权。`);
            setDisabling(null);
            setReason('');
            setNonce((n) => n + 1);
        } catch (e) {
            setActionError(errorMessage(e, '停用失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [disabling, provider, reason]);

    return (
        <section aria-label="全部客户端" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {canListGrants && (
                    <form
                        role="search"
                        style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                        onSubmit={(e) => { e.preventDefault(); setUserFilter(userQuery.trim() || null); }}
                    >
                        <label htmlFor="cm-grant-user" style={{ fontSize: 12, color: 'var(--cm-text-secondary)', whiteSpace: 'nowrap' }}>按用户查找授权</label>
                        <input id="cm-grant-user" style={{ ...inputStyle, width: 200 }} value={userQuery} onChange={(e) => setUserQuery(e.target.value)} placeholder="用户 ID，例如 u-zhangsan" />
                        <button type="submit" style={buttonStyle('secondary', { size: 'sm', disabled: !userQuery.trim() })} disabled={!userQuery.trim()}>查找</button>
                        {userFilter && (
                            <button type="button" style={buttonStyle('ghost', { size: 'sm' })} onClick={() => { setUserFilter(null); setUserQuery(''); }}>清除</button>
                        )}
                    </form>
                )}
                <span style={{ flex: 1 }} />
                <button type="button" style={buttonStyle('ghost', { size: 'sm' })} onClick={() => setNonce((n) => n + 1)}>
                    <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />刷新
                </button>
            </div>
            {userFilter && canListGrants && (
                <div style={{ border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)', background: 'var(--cm-surface-1)', padding: 12 }}>
                    <h3 style={{ margin: '0 0 8px', fontSize: 13, fontWeight: 600 }}>用户 <span style={codeStyle}>{userFilter}</span> 的授权</h3>
                    <AdminGrantList key={`u-${userFilter}-${nonce}`} provider={provider} theme={theme} filter={{ userId: userFilter }} showClient onChanged={() => setNonce((n) => n + 1)} />
                </div>
            )}
            {error && <Notice kind="error">{error}</Notice>}
            {spinner && <Loading text="正在读取客户端…" />}
            {notice && <Notice kind="info">{notice}</Notice>}
            {clients && clients.length === 0 && <Empty text="还没有客户端连接过 CMASTER。" />}
            {clients && clients.length > 0 && (
                <div style={{ overflowX: 'auto', border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)', background: 'var(--cm-surface-1)' }}>
                    <table className="cm-exposure-table">
                        <thead>
                            <tr>
                                <th scope="col">客户端</th>
                                <th scope="col">注册方式</th>
                                <th scope="col">负责人</th>
                                <th scope="col">状态</th>
                                <th scope="col">授权数</th>
                                <th scope="col">最近使用</th>
                                <th scope="col"><span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>操作</span></th>
                            </tr>
                        </thead>
                        <tbody>
                            {clients.map((c) => (
                                <Fragment key={c.id}>
                                    <tr>
                                        <td>
                                            <div style={{ fontWeight: 600 }}>{c.name}</div>
                                            {c.shared && <div style={{ marginTop: 4 }}><Badge tone="ai" icon={UsersRound}>团队数字人</Badge></div>}
                                        </td>
                                        <td><RegistrationBadge registration={c.registration} /></td>
                                        <td>{c.owner?.name ?? '—'}</td>
                                        <td>
                                            {c.status === 'active'
                                                ? <Badge tone="success" icon={CircleCheck}>正常</Badge>
                                                : <Badge tone="skipped" icon={Ban}>已停用</Badge>}
                                        </td>
                                        <td style={{ fontVariantNumeric: 'tabular-nums' }}>{c.grantCount}</td>
                                        <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{formatTime(c.lastUsedAt)}</td>
                                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                            <div style={{ display: 'inline-flex', gap: 6 }}>
                                                {canListGrants && c.grantCount > 0 && (
                                                    <button
                                                        type="button"
                                                        style={buttonStyle('ghost', { size: 'sm' })}
                                                        aria-expanded={expanded === c.id}
                                                        onClick={() => setExpanded((x) => (x === c.id ? null : c.id))}
                                                    >
                                                        {expanded === c.id ? '收起授权' : '查看授权'}
                                                    </button>
                                                )}
                                                {c.status === 'active' && killSwitch && (
                                                    <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => { setStopping(c); setNotice(null); }}>
                                                        急停
                                                    </button>
                                                )}
                                                {c.status === 'active' && !killSwitch && provider.disableClient && (
                                                    <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => { setDisabling(c); setActionError(null); setNotice(null); }}>
                                                        停用客户端
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                    {expanded === c.id && canListGrants && (
                                        <tr>
                                            <td colSpan={7} style={{ background: 'var(--cm-surface-0)' }}>
                                                <AdminGrantList key={`c-${c.id}-${nonce}`} provider={provider} theme={theme} filter={{ clientId: c.id }} onChanged={() => setNonce((n) => n + 1)} />
                                            </td>
                                        </tr>
                                    )}
                                </Fragment>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {stopping && killSwitch && (
                <KillSwitchDialog
                    provider={killSwitch}
                    theme={theme}
                    target={{ scope: 'client', clientId: stopping.id }}
                    targetName={stopping.name}
                    onClose={() => setStopping(null)}
                    onDone={(k) => {
                        track('kill_switch_changed', { action: 'activate', scope: k.target.scope });
                        setStopping(null);
                        setNotice(`已急停「${stopping.name}」${k.effect?.revokedGrants ? `，吊销了 ${k.effect.revokedGrants} 个授权` : ''}。在 MCP 急停页面查看记录。`);
                        setNonce((n) => n + 1);
                    }}
                />
            )}
            {disabling && (
                <AdminDialog
                    title={`停用「${disabling.name}」？`}
                    theme={theme}
                    onClose={() => { if (!busy) { setDisabling(null); setReason(''); } }}
                    footer={
                        <>
                            <button type="button" style={buttonStyle('secondary')} disabled={busy} onClick={() => { setDisabling(null); setReason(''); }}>取消</button>
                            <button type="button" style={buttonStyle('danger', { disabled: busy || !reason.trim() })} disabled={busy || !reason.trim()} onClick={disable}>
                                {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                                停用并吊销 {disabling.grantCount} 个授权
                            </button>
                        </>
                    }
                >
                    <div>停用后，这个客户端名下的 {disabling.grantCount} 个授权全部吊销，所有用户都无法再通过它调用 CMASTER，最迟 5 分钟后生效。</div>
                    <div>
                        <label htmlFor="cm-disable-reason" style={labelStyle}>停用原因（写入审计）</label>
                        <input id="cm-disable-reason" style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：负责人调岗，待重新指定" />
                    </div>
                    {actionError && <Notice kind="error">{actionError}</Notice>}
                </AdminDialog>
            )}
        </section>
    );
}

function Loading({ text }: { text: string }) {
    return (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--cm-text-muted)' }}>
            <LoaderCircle size={16} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />{text}
        </div>
    );
}

function Empty({ text }: { text: string }) {
    return (
        <div style={{ padding: 32, textAlign: 'center', color: 'var(--cm-text-secondary)', border: '1px dashed var(--cm-border-default)', borderRadius: 'var(--cm-radius-lg)' }}>
            {text}
        </div>
    );
}

/** 管理员：某个客户端或某个用户名下的具体授权，可以撤销（beta.1，设计 4.5） */
function AdminGrantList({ provider, theme, filter, showClient = false, onChanged }: {
    provider: AgentGrantProvider;
    theme: 'dark' | 'light';
    filter: { clientId?: string; userId?: string };
    /** 按用户查看时显示客户端列 */
    showClient?: boolean;
    /** 撤销后回调（刷新客户端的授权数） */
    onChanged: () => void;
}) {
    const [items, setItems] = useState<AdminAgentGrant[] | null>(null);
    const [cursor, setCursor] = useState<string | undefined>(undefined);
    const [next, setNext] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | null>(null);
    const [revoking, setRevoking] = useState<AdminAgentGrant | null>(null);
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const { clientId, userId } = filter;

    useEffect(() => {
        if (!provider.listGrants) return;
        const ac = new AbortController();
        provider.listGrants({ clientId, userId }, cursor ? { cursor } : undefined, ac.signal).then(
            (r) => {
                if (ac.signal.aborted) return;
                setItems((prev) => (cursor ? [...(prev ?? []), ...r.items] : r.items));
                setNext(r.nextCursor);
                setError(null);
            },
            (e: unknown) => { if (!ac.signal.aborted && !isAbortError(e)) setError(errorMessage(e, '读取授权失败')); },
        );
        return () => ac.abort();
    }, [provider, clientId, userId, cursor]);

    const revoke = useCallback(async () => {
        if (!revoking || !provider.revokeGrantAsAdmin) return;
        setBusy(true);
        setActionError(null);
        try {
            await provider.revokeGrantAsAdmin(revoking.grantId, reason.trim());
            setItems((list) => list?.filter((g) => g.grantId !== revoking.grantId) ?? null);
            setRevoking(null);
            setReason('');
            onChanged();
        } catch (e) {
            setActionError(errorMessage(e, '撤销失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    }, [revoking, provider, reason, onChanged]);

    if (error) return <Notice kind="error">{error}</Notice>;
    if (!items) return <span style={{ color: 'var(--cm-text-muted)' }}>正在读取授权…</span>;
    if (items.length === 0) return <span style={{ color: 'var(--cm-text-muted)' }}>没有授权。</span>;
    return (
        <>
            <table className="cm-exposure-table">
                <thead>
                    <tr>
                        <th scope="col">授权人</th>
                        {showClient && <th scope="col">客户端</th>}
                        <th scope="col">范围</th>
                        <th scope="col">最近使用</th>
                        <th scope="col">到期</th>
                        <th scope="col"><span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>操作</span></th>
                    </tr>
                </thead>
                <tbody>
                    {items.map((g) => (
                        <tr key={g.grantId}>
                            <td>{g.user.name} <span style={{ color: 'var(--cm-text-muted)', fontSize: 12 }}>{g.user.id}</span></td>
                            {showClient && <td>{g.client.name}</td>}
                            <td>
                                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                    {g.scopes.map((sc) => <span key={sc} style={codeStyle} title={sc}>{SCOPE_LABEL[sc] ?? sc}</span>)}
                                </div>
                            </td>
                            <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{formatTime(g.lastUsedAt)}</td>
                            <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{formatTime(g.expiresAt)}</td>
                            <td style={{ textAlign: 'right' }}>
                                {provider.revokeGrantAsAdmin && (
                                    <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => { setRevoking(g); setActionError(null); }}>
                                        撤销授权
                                    </button>
                                )}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
            {next && (
                <button type="button" style={{ ...buttonStyle('ghost', { size: 'sm' }), marginTop: 8 }} onClick={() => setCursor(next)}>加载更多</button>
            )}
            {revoking && (
                <AdminDialog
                    title={`撤销「${revoking.user.name}」对「${revoking.client.name}」的授权？`}
                    theme={theme}
                    onClose={() => { if (!busy) { setRevoking(null); setReason(''); } }}
                    footer={
                        <>
                            <button type="button" style={buttonStyle('secondary')} disabled={busy} onClick={() => { setRevoking(null); setReason(''); }}>保留授权</button>
                            <button type="button" style={buttonStyle('danger', { disabled: busy || !reason.trim() })} disabled={busy || !reason.trim()} onClick={revoke}>
                                {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                                撤销授权
                            </button>
                        </>
                    }
                >
                    <div>撤销后，{revoking.user.name} 最迟 5 分钟后无法再通过 {revoking.client.name} 调用 CMASTER；已经在运行的流程不受影响。以后要用，需要本人重新授权。</div>
                    <div>
                        <label htmlFor="cm-admin-revoke-reason" style={labelStyle}>撤销原因（写入审计）</label>
                        <input id="cm-admin-revoke-reason" style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：已离岗，授权未及时清理" />
                    </div>
                    {actionError && <Notice kind="error">{actionError}</Notice>}
                </AdminDialog>
            )}
        </>
    );
}
