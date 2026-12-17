/**
 * SessionManager — 会话生命周期、持久化自动保存与多浏览器标签页协调控制器
 *
 * 将 `AiStore`、`SessionStorageProvider` 与 `MultiTabCoordinator` 串联为独立可测的控制器：
 * - 挂载恢复：区分「当前标签刷新（F5）」「冷启动重开」与「多开/复制新浏览器标签」，确保多标签默认拥有独立 AI 会话；
 * - StrictMode 兼容：支持 `dispose()` 后再次 `initialize()` 重新激活订阅与跨标签信道；
 * - 防抖落盘与无损冲突合并：只有产生有效内容后才落盘；已删除的会话绝不回写复活；乐观并发冲突时按消息与记忆时间戳无损合并，并在异步前后严格校验 `activeSessionId`；
 * - 集中式跨标签生成互斥锁：`acquireTurnLock()` 供 `AgentRunner` 在发送入口统一拦截，拿不到锁直接拒绝并发写。
 */

import type { StoreApi, UseBoundStore } from 'zustand';
import type { AiStore } from '../../store/aiStore';
import type { WorkflowDef } from '../../types/conductor';
import {
    createBrowserSessionStorageProvider,
    createMemorySessionStorageProvider,
    deriveSessionTitle,
    isMeaningfulSession,
    mergeConflictedSession,
    migrateLegacyDraftIfNeeded,
    SessionConflictError,
    type ConversationSession,
    type ConversationSessionMeta,
    type SessionScope,
    type SessionStorageProvider,
} from './sessionStorage';
import {
    MultiTabCoordinator,
    type TabBroadcastBus,
    type TabSessionStorageLike,
} from './multiTabCoordinator';

export interface SessionManagerOptions {
    aiStore: UseBoundStore<StoreApi<AiStore>>;
    provider?: SessionStorageProvider;
    /** 为 false 时仅在内存中维护多会话，不写入浏览器持久化存储（默认 false，保持 SDK 向后兼容） */
    persist?: boolean;
    /** 租户/宿主隔离命名空间（传给 provider.list 隔离不同应用） */
    namespace?: string;
    /** 当前画布流程名（仅写入会话元数据供 UI「仅当前流程」筛选，不在存储查询层硬过滤） */
    workflowName?: string;
    /** 兼容旧 scope 传参 */
    scope?: SessionScope;
    /** 显式指定的初始会话 ID（受控或深链接恢复） */
    initialSessionId?: string;
    /** 兼容旧版 draftPersist.key，首次初始化时自动迁移或恢复草稿（统一由本控制器接管，避免双路竞态） */
    legacyDraftKey?: string | null;
    /** 旧版草稿被恢复时的通知回调（用于展示「已恢复编辑 · 放弃恢复」横幅） */
    onLegacyDraftRestored?: (savedAt: number) => void;
    /** 是否允许在恢复/切换会话时用会话内保存的 workflowDef 更新未受控画布（默认 true） */
    restoreWorkflowOnLoad?: boolean;
    /** 读取当前编辑中的工作流定义（随会话保存草稿） */
    getWorkflowDef?: () => WorkflowDef | null;
    /** 未受控画布模式下恢复会话关联的工作流草稿 */
    onRestoreWorkflowDef?: (def: WorkflowDef | null) => void;
    /** 当前会话切换或新建时回调宿主 */
    onSessionChange?: (session: ConversationSessionMeta) => void;
    /** 中止当前正在运行的 AgentRunner */
    onAbortRunner?: () => void;
    /** 单测注入：自定义跨标签广播总线 */
    tabBus?: TabBroadcastBus;
    /** 单测注入：自定义标签级 sessionStorage */
    tabStorage?: TabSessionStorageLike | null;
    /** 单测注入：跨标签探测等待时间（毫秒） */
    probeTimeoutMs?: number;
    /** 单测注入：跨标签生成锁租约 TTL（毫秒） */
    lockLeaseTtlMs?: number;
    /** 自动保存防抖间隔（毫秒，默认 250ms） */
    debounceMs?: number;
}

function makeSessionId(): string {
    return `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export class SessionManager {
    readonly provider: SessionStorageProvider;
    readonly coordinator: MultiTabCoordinator;

    private readonly aiStore: UseBoundStore<StoreApi<AiStore>>;
    private readonly isPersistent: boolean;
    private namespace: string;
    private currentWorkflowName: string | undefined;
    private sessionsCache: ConversationSessionMeta[] = [];
    private listeners = new Set<() => void>();
    private saveTimer: ReturnType<typeof setTimeout> | null = null;
    private unsubscribeStore: (() => void) | null = null;
    private customTitledIds = new Set<string>();
    /** 已删除的会话 ID 墓碑集合：防止异步或切换前的 flushSave 将已删会话重新写回存储 */
    private deletedSessionIds = new Set<string>();
    private suppressAutoSave = false;
    private disposed = false;
    private initialized = false;
    private initRunId = 0;
    private acquiringTurnLock = false;
    private activeTurnLockRelease: (() => void) | null = null;

    constructor(private readonly options: SessionManagerOptions) {
        this.aiStore = options.aiStore;
        this.namespace = options.namespace || options.scope?.namespace || 'default';
        this.currentWorkflowName = options.workflowName ?? options.scope?.workflowName;
        this.isPersistent = Boolean(options.provider) || options.persist !== false;
        this.provider = options.provider
            ?? (this.isPersistent
                ? createBrowserSessionStorageProvider()
                : createMemorySessionStorageProvider());

        this.coordinator = new MultiTabCoordinator({
            namespace: this.namespace,
            bus: options.tabBus,
            tabStorage: options.tabStorage,
            probeTimeoutMs: options.probeTimeoutMs,
            lockLeaseTtlMs: options.lockLeaseTtlMs,
            onRemoteSessionUpdated: info => {
                void this.handleRemoteSessionUpdated(info.sessionId, info.revision);
            },
            onRemoteSessionRemoved: sessionId => {
                void this.handleRemoteSessionRemoved(sessionId);
            },
            onRemoteTurnLockChanged: locked => {
                this.aiStore.getState().setRemoteLockedByTab(locked);
            },
        });

        this.bindStoreSubscription();
    }

    /** 订阅会话目录列表变更（供 React UI 使用） */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    getSessions(): ConversationSessionMeta[] {
        return this.sessionsCache;
    }

    /** 更新命名空间或当前关联流程名（查询存储只按 namespace 隔离，workflowName 仅写入保存记录供 UI 筛选） */
    updateScope(nextScope?: SessionScope): void {
        if (nextScope?.namespace) {
            this.namespace = nextScope.namespace;
        }
        this.currentWorkflowName = nextScope?.workflowName;
    }

    private tenantListScope(): SessionScope {
        return { namespace: this.namespace };
    }

    /**
     * 供 AgentRunner 在发送/续跑入口统一调用的生成互斥锁（同标签不可重入 + 跨标签互斥）：
     * - 本标签已有正在拿锁或运行中的生成轮次时，不可重入，直接返回 null（不触发 remoteLockedByTab）；
     * - 其他浏览器标签页持有锁时，置 `remoteLockedByTab = true` 并返回 null。
     */
    async acquireTurnLock(): Promise<(() => void) | null> {
        const sessionId = this.aiStore.getState().activeSessionId;
        if (!sessionId) return () => {};
        if (this.acquiringTurnLock || this.activeTurnLockRelease) {
            return null;
        }
        this.acquiringTurnLock = true;
        try {
            const release = await this.coordinator.tryAcquireTurnLock(sessionId);
            if (!release) {
                this.aiStore.getState().setRemoteLockedByTab(true);
                return null;
            }
            if (this.disposed || this.aiStore.getState().activeSessionId !== sessionId) {
                release();
                return null;
            }
            let released = false;
            const wrappedRelease = () => {
                if (released) return;
                released = true;
                if (this.activeTurnLockRelease === wrappedRelease) {
                    this.activeTurnLockRelease = null;
                }
                release();
            };
            this.activeTurnLockRelease = wrappedRelease;
            return wrappedRelease;
        } finally {
            this.acquiringTurnLock = false;
        }
    }

    /**
     * 初始化并决策本浏览器标签应挂载哪个会话。
     * 兼容 React `<StrictMode>`：若此前因 StrictMode 模拟卸载调用过 `dispose()`，再次调用会自动重连信道与订阅。
     */
    async initialize(): Promise<void> {
        if (this.disposed) {
            this.disposed = false;
            this.initialized = false;
            this.coordinator.reconnect();
            if (!this.unsubscribeStore) {
                this.bindStoreSubscription();
            }
        }
        if (this.initialized) return;
        this.initialized = true;
        const runId = ++this.initRunId;
        const isStaleRun = () => this.disposed || runId !== this.initRunId;

        let migratedDraft: { session: ConversationSession; newlyMigrated: boolean } | null = null;
        if (this.options.legacyDraftKey) {
            migratedDraft = await migrateLegacyDraftIfNeeded(
                this.options.legacyDraftKey,
                this.provider,
                {
                    namespace: this.namespace,
                    ...(this.currentWorkflowName ? { workflowName: this.currentWorkflowName } : {}),
                },
            );
            if (isStaleRun()) return;
        }

        // 纯内存模式且无旧版草稿也无显式 initialSessionId：直接绑定当前空白会话，不发生意外跨刷新恢复
        if (!this.isPersistent && !migratedDraft && !this.options.initialSessionId) {
            const currentId = this.aiStore.getState().activeSessionId;
            this.coordinator.setActiveSession(currentId);
            this.emitChange();
            return;
        }

        const [peerActiveIds, allSaved] = await Promise.all([
            this.coordinator.probePeerActiveSessions(),
            this.provider.list(this.tenantListScope()).catch(() => [] as ConversationSessionMeta[]),
        ]);
        if (isStaleRun()) return;
        this.sessionsCache = allSaved;

        const explicitId = this.options.initialSessionId;
        const rememberedId = this.coordinator.getTabRememberedSessionId();

        let targetToLoad: string | null = null;
        let isLegacyRestoreBanner = false;

        if (explicitId) {
            targetToLoad = explicitId;
        } else if (rememberedId && !peerActiveIds.has(rememberedId)) {
            // 本标签原地刷新（F5）
            targetToLoad = rememberedId;
        } else if (migratedDraft && !peerActiveIds.has(migratedDraft.session.id) && (!this.isPersistent || migratedDraft.newlyMigrated)) {
            // 显式开启了 draftPersist：优先恢复迁移过来的草稿，避免与会话初始化竞态
            targetToLoad = migratedDraft.session.id;
            isLegacyRestoreBanner = true;
        } else if (this.isPersistent && peerActiveIds.size === 0 && allSaved.length > 0) {
            // 冷启动打开首个标签：恢复最近一次会话
            targetToLoad = allSaved[0].id;
            if (migratedDraft && targetToLoad === migratedDraft.session.id) {
                isLegacyRestoreBanner = true;
            }
        }

        if (targetToLoad && !this.deletedSessionIds.has(targetToLoad)) {
            const loaded = await this.provider.get(targetToLoad).catch(() => null);
            if (isStaleRun()) return;
            if (loaded) {
                const allowWfRestore = this.options.restoreWorkflowOnLoad !== false;
                this.applyLoadedSession(loaded, { restoreWorkflow: allowWfRestore });
                if (isLegacyRestoreBanner || (this.options.legacyDraftKey && loaded.id === `migrated_${this.options.legacyDraftKey}`)) {
                    this.options.onLegacyDraftRestored?.(loaded.updatedAt);
                }
                this.emitChange();
                return;
            }
            if (explicitId) {
                this.aiStore.getState().setActiveSessionMeta({ id: explicitId, title: '新会话', revision: 0 });
                this.coordinator.setActiveSession(explicitId);
                this.emitChange();
                return;
            }
        }

        // 多标签新开页或尚无任何历史记录：开启本标签专属的独立新会话
        const freshId = makeSessionId();
        this.suppressAutoSave = true;
        try {
            this.aiStore.getState().hydrateSession({
                sessionId: freshId,
                title: '新会话',
                revision: 0,
                messages: [],
                pendingProposal: null,
            });
        } finally {
            this.suppressAutoSave = false;
        }
        this.coordinator.setActiveSession(freshId);
        this.emitChange();
    }

    /** 刷新会话列表缓存（仅按 namespace 查询，保留所有流程的会话供前端切换和过滤） */
    async refreshList(): Promise<ConversationSessionMeta[]> {
        try {
            const list = await this.provider.list(this.tenantListScope());
            if (!this.disposed) {
                this.sessionsCache = list.filter(item => !this.deletedSessionIds.has(item.id));
                this.emitChange();
            }
            return this.sessionsCache;
        } catch (err: unknown) {
            this.aiStore.getState().setSessionSaveError(err instanceof Error ? err.message : '读取会话列表失败');
            return this.sessionsCache;
        }
    }

    /** 立即把当前会话落盘（已删除的会话或无实际内容的空白会话跳过） */
    async flushSave(): Promise<boolean> {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.disposed || this.suppressAutoSave) return false;

        const s = this.aiStore.getState();
        const targetId = s.activeSessionId;
        if (!targetId || this.deletedSessionIds.has(targetId)) {
            return false;
        }

        const meaningful = isMeaningfulSession({
            messages: s.messages,
            sessionNotes: s.sessionNotes,
            pendingProposal: s.pendingProposal,
            durableCheckpoint: s.durableCheckpoint,
        });
        if (!meaningful && s.sessionRevision === 0) {
            return false;
        }

        // 自动从首条用户消息生成标题（未手动重命名时）
        let title = s.activeSessionTitle;
        if ((!title || title === '新会话') && !this.customTitledIds.has(targetId)) {
            const derived = deriveSessionTitle(s.messages, '新会话');
            if (derived !== title) {
                title = derived;
                this.suppressAutoSave = true;
                s.setActiveSessionMeta({ title });
                this.suppressAutoSave = false;
            }
        }

        const existingMeta = this.sessionsCache.find(m => m.id === targetId);
        const wfDef = this.options.getWorkflowDef?.() ?? null;
        const wfName = existingMeta?.scope?.workflowName || wfDef?.name || this.currentWorkflowName;
        const recordScope: SessionScope = {
            namespace: this.namespace,
            ...(wfName ? { workflowName: wfName } : {}),
        };
        const now = Date.now();
        const record: ConversationSession = {
            id: targetId,
            title: title || '新会话',
            scope: recordScope,
            messages: s.messages,
            sessionNotes: s.sessionNotes,
            rollingSummary: s.rollingSummary,
            pendingProposal: s.pendingProposal,
            durableCheckpoint: s.durableCheckpoint,
            workflowDef: wfDef,
            undoStack: s.undoStack,
            lastPromptTokens: s.lastPromptTokens,
            messageCount: s.messages.filter(m => m.id !== 'welcome').length,
            factCount: s.sessionNotes.length,
            hasSummary: !!s.rollingSummary?.summary,
            createdAt: existingMeta?.createdAt ?? now,
            updatedAt: now,
            revision: s.sessionRevision,
        };

        try {
            const saved = await this.provider.save(record, {
                expectedRevision: s.sessionRevision > 0 ? s.sessionRevision : undefined,
            });
            if (this.disposed || this.deletedSessionIds.has(record.id)) return false;
            if (this.aiStore.getState().activeSessionId === record.id) {
                this.suppressAutoSave = true;
                this.aiStore.getState().setActiveSessionMeta({ revision: saved.revision });
                this.aiStore.getState().setSessionSaveError(null);
                this.suppressAutoSave = false;
            }
            this.coordinator.notifySessionUpdated(record.id, saved.revision, saved.updatedAt);
            await this.refreshList();
            return true;
        } catch (err: unknown) {
            if (this.deletedSessionIds.has(record.id)) return false;
            if (err instanceof SessionConflictError) {
                // 乐观锁冲突：无损合并本地未落盘改动与远端最新快照，且写入前后严格核对 activeSessionId
                const merged = mergeConflictedSession(record, err.current, {
                    preferLocalTitle: this.customTitledIds.has(record.id),
                });
                try {
                    const retry = await this.provider.save(merged, { expectedRevision: err.current.revision });
                    if (this.disposed || this.deletedSessionIds.has(record.id)) return false;
                    const curState = this.aiStore.getState();
                    if (curState.activeSessionId === record.id) {
                        if (!curState.isStreaming) {
                            this.applyLoadedSession(
                                { ...merged, revision: retry.revision, updatedAt: retry.updatedAt },
                                { restoreWorkflow: false },
                            );
                        } else {
                            this.suppressAutoSave = true;
                            curState.setActiveSessionMeta({ revision: retry.revision });
                            curState.setSessionSaveError(null);
                            this.suppressAutoSave = false;
                        }
                    }
                    this.coordinator.notifySessionUpdated(record.id, retry.revision, retry.updatedAt);
                    await this.refreshList();
                    return true;
                } catch (retryErr: unknown) {
                    if (this.aiStore.getState().activeSessionId === record.id) {
                        const detail = retryErr instanceof Error ? retryErr.message : '版本冲突合并失败';
                        this.aiStore.getState().setSessionSaveError(`会话在其他页面已被修改，自动合并失败：${detail}`);
                    }
                    return false;
                }
            }
            if (this.aiStore.getState().activeSessionId === record.id) {
                const msg = err instanceof Error ? err.message : '';
                this.aiStore.getState().setSessionSaveError(
                    msg ? `会话保存失败：${msg}` : '会话保存失败，请检查浏览器存储权限或剩余空间。',
                );
            }
            return false;
        }
    }

    /** 新建并切换到空白独立会话 */
    async createNewSession(title = '新会话', opts?: { skipFlush?: boolean }): Promise<string> {
        if (!opts?.skipFlush) {
            await this.flushSave();
        } else if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        this.options.onAbortRunner?.();
        this.releaseTurnLockIfHeld();

        const id = makeSessionId();
        this.deletedSessionIds.delete(id);
        if (title !== '新会话') {
            this.customTitledIds.add(id);
        }
        this.suppressAutoSave = true;
        try {
            this.aiStore.getState().hydrateSession({
                sessionId: id,
                title,
                revision: 0,
                messages: [],
                pendingProposal: null,
            });
            this.aiStore.getState().setSessionSaveError(null);
        } finally {
            this.suppressAutoSave = false;
        }
        this.coordinator.setActiveSession(id);
        const now = Date.now();
        const meta: ConversationSessionMeta = {
            id,
            title,
            scope: {
                namespace: this.namespace,
                ...(this.currentWorkflowName ? { workflowName: this.currentWorkflowName } : {}),
            },
            messageCount: 0,
            factCount: 0,
            hasSummary: false,
            createdAt: now,
            updatedAt: now,
            revision: 0,
        };
        this.options.onSessionChange?.(meta);
        this.emitChange();
        return id;
    }

    /** 切换到指定历史会话 */
    async switchSession(sessionId: string, opts?: { skipFlush?: boolean }): Promise<boolean> {
        if (this.deletedSessionIds.has(sessionId)) return false;
        if (sessionId === this.aiStore.getState().activeSessionId && !opts?.skipFlush) return true;
        if (!opts?.skipFlush) {
            await this.flushSave();
        } else if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        this.options.onAbortRunner?.();
        this.releaseTurnLockIfHeld();

        const target = await this.provider.get(sessionId).catch(() => null);
        if (!target || this.deletedSessionIds.has(sessionId)) return false;

        const allowWfRestore = this.options.restoreWorkflowOnLoad !== false;
        this.applyLoadedSession(target, { restoreWorkflow: allowWfRestore });
        this.options.onSessionChange?.(target);
        this.emitChange();
        return true;
    }

    /** 重命名会话 */
    async renameSession(sessionId: string, newTitle: string): Promise<boolean> {
        const trimmed = newTitle.trim();
        if (!trimmed || this.deletedSessionIds.has(sessionId)) return false;
        this.customTitledIds.add(sessionId);

        if (sessionId === this.aiStore.getState().activeSessionId) {
            this.aiStore.getState().setActiveSessionMeta({ title: trimmed });
            await this.flushSave();
            return true;
        }

        const target = await this.provider.get(sessionId).catch(() => null);
        if (!target) return false;
        const saved = await this.provider.save({ ...target, title: trimmed }).catch(() => null);
        if (!saved) return false;
        this.coordinator.notifySessionUpdated(sessionId, saved.revision, saved.updatedAt);
        await this.refreshList();
        return true;
    }

    /** 删除指定会话：先打删除墓碑并取消待执行自动保存，防止后续 switchSession / createNewSession 将其写回复活 */
    async deleteSession(sessionId: string): Promise<void> {
        this.deletedSessionIds.add(sessionId);
        const isCurrent = sessionId === this.aiStore.getState().activeSessionId;
        if (isCurrent) {
            if (this.saveTimer) {
                clearTimeout(this.saveTimer);
                this.saveTimer = null;
            }
            this.options.onAbortRunner?.();
            this.releaseTurnLockIfHeld();
        }
        await this.provider.remove(sessionId).catch(err => {
            this.aiStore.getState().setSessionSaveError(err instanceof Error ? err.message : '删除会话失败');
        });
        this.customTitledIds.delete(sessionId);
        this.coordinator.notifySessionRemoved(sessionId);
        const list = await this.refreshList();

        if (isCurrent) {
            if (list.length > 0) {
                const peerIds = await this.coordinator.probePeerActiveSessions();
                const free = list.find(item => !peerIds.has(item.id) && !this.deletedSessionIds.has(item.id));
                if (free) {
                    const switched = await this.switchSession(free.id, { skipFlush: true });
                    if (switched) return;
                }
            }
            await this.createNewSession('新会话', { skipFlush: true });
        }
    }

    private applyLoadedSession(session: ConversationSession, opts: { restoreWorkflow: boolean }): void {
        this.suppressAutoSave = true;
        try {
            this.aiStore.getState().hydrateSession({
                sessionId: session.id,
                title: session.title,
                revision: session.revision,
                messages: session.messages,
                pendingProposal: session.pendingProposal,
                durableCheckpoint: session.durableCheckpoint,
                sessionNotes: session.sessionNotes,
                rollingSummary: session.rollingSummary,
                undoStack: session.undoStack,
                lastPromptTokens: session.lastPromptTokens,
            });
            this.aiStore.getState().setSessionSaveError(null);
            if (opts.restoreWorkflow && session.workflowDef) {
                this.options.onRestoreWorkflowDef?.(session.workflowDef);
            }
        } finally {
            this.suppressAutoSave = false;
        }
        this.coordinator.setActiveSession(session.id);
    }

    private async handleRemoteSessionUpdated(sessionId: string, remoteRevision: number): Promise<void> {
        if (this.deletedSessionIds.has(sessionId)) return;
        await this.refreshList();
        const s = this.aiStore.getState();
        if (s.activeSessionId === sessionId && !s.isStreaming && remoteRevision > s.sessionRevision) {
            const latest = await this.provider.get(sessionId).catch(() => null);
            if (latest && !this.disposed && !this.aiStore.getState().isStreaming && this.aiStore.getState().activeSessionId === sessionId) {
                this.applyLoadedSession(latest, { restoreWorkflow: false });
            }
        }
    }

    private async handleRemoteSessionRemoved(sessionId: string): Promise<void> {
        this.deletedSessionIds.add(sessionId);
        const s = this.aiStore.getState();
        if (s.activeSessionId === sessionId) {
            if (this.saveTimer) {
                clearTimeout(this.saveTimer);
                this.saveTimer = null;
            }
            if (!s.isStreaming) {
                await this.refreshList();
                await this.createNewSession('新会话', { skipFlush: true });
                return;
            }
        }
        await this.refreshList();
    }

    private bindStoreSubscription(): void {
        const debounceMs = this.options.debounceMs ?? 250;
        let prevRefs = this.pickWatchedState();

        this.unsubscribeStore = this.aiStore.subscribe(state => {
            if (this.suppressAutoSave || this.disposed) {
                prevRefs = this.pickWatchedState();
                return;
            }

            const nextRefs = this.pickWatchedState();
            const changed =
                nextRefs.messages !== prevRefs.messages ||
                nextRefs.sessionNotes !== prevRefs.sessionNotes ||
                nextRefs.rollingSummary !== prevRefs.rollingSummary ||
                nextRefs.pendingProposal !== prevRefs.pendingProposal ||
                nextRefs.durableCheckpoint !== prevRefs.durableCheckpoint ||
                nextRefs.activeSessionTitle !== prevRefs.activeSessionTitle;
            prevRefs = nextRefs;

            if (!changed || state.isStreaming || this.deletedSessionIds.has(state.activeSessionId)) return;

            if (this.saveTimer) clearTimeout(this.saveTimer);
            this.saveTimer = setTimeout(() => {
                this.saveTimer = null;
                void this.flushSave();
            }, debounceMs);
        });
    }

    private pickWatchedState() {
        const s = this.aiStore.getState();
        return {
            messages: s.messages,
            sessionNotes: s.sessionNotes,
            rollingSummary: s.rollingSummary,
            pendingProposal: s.pendingProposal,
            durableCheckpoint: s.durableCheckpoint,
            activeSessionTitle: s.activeSessionTitle,
        };
    }

    private releaseTurnLockIfHeld(): void {
        this.acquiringTurnLock = false;
        if (this.activeTurnLockRelease) {
            const fn = this.activeTurnLockRelease;
            this.activeTurnLockRelease = null;
            fn();
        }
    }

    private emitChange(): void {
        for (const fn of Array.from(this.listeners)) {
            fn();
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.initialized = false;
        this.initRunId++;
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        this.releaseTurnLockIfHeld();
        this.unsubscribeStore?.();
        this.unsubscribeStore = null;
        this.coordinator.dispose();
    }
}
