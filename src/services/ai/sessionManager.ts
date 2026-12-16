/**
 * SessionManager — 会话生命周期、持久化自动保存与多浏览器标签页协调控制器
 *
 * 将 `AiStore`、`SessionStorageProvider` 与 `MultiTabCoordinator` 串联为独立可测的控制器：
 * - 挂载恢复：区分「当前标签刷新（F5）」「冷启动重开」与「多开/复制新浏览器标签」，确保多标签默认拥有独立 AI 会话；
 * - 防抖落盘：对话、会话记忆、滚动摘要、待确认提案或断点变化时自动持久化，只有产生有效内容后才落盘，避免空会话污染列表；
 * - 错误显式反馈：存储空间不足或后端保存异常时写入 `aiStore.sessionSaveError`，不再静默丢数据；
 * - 跨标签实时同步：会话目录实时刷新；两个标签查看同一会话时自动同步远端更新并感知远端生成锁。
 */

import type { StoreApi, UseBoundStore } from 'zustand';
import type { AiStore } from '../../store/aiStore';
import type { WorkflowDef } from '../../types/conductor';
import {
    createBrowserSessionStorageProvider,
    deriveSessionTitle,
    isMeaningfulSession,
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
    /** 为 false 时仅在内存中维护多会话，不写入浏览器持久化存储 */
    persist?: boolean;
    scope?: SessionScope;
    /** 显式指定的初始会话 ID（受控或深链接恢复） */
    initialSessionId?: string;
    /** 兼容旧版 draftPersist.key，首次初始化时自动迁移进会话存储 */
    legacyDraftKey?: string | null;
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
    private scope: SessionScope | undefined;
    private sessionsCache: ConversationSessionMeta[] = [];
    private listeners = new Set<() => void>();
    private saveTimer: ReturnType<typeof setTimeout> | null = null;
    private unsubscribeStore: (() => void) | null = null;
    private customTitledIds = new Set<string>();
    private suppressAutoSave = false;
    private disposed = false;
    private initialized = false;
    private activeTurnLockRelease: (() => void) | null = null;

    constructor(private readonly options: SessionManagerOptions) {
        this.aiStore = options.aiStore;
        this.scope = options.scope;
        this.provider = options.provider
            ?? (options.persist === false
                ? createInMemoryEphemeralProvider()
                : createBrowserSessionStorageProvider());

        const ns = options.scope?.namespace || 'default';
        this.coordinator = new MultiTabCoordinator({
            namespace: ns,
            bus: options.tabBus,
            tabStorage: options.tabStorage,
            probeTimeoutMs: options.probeTimeoutMs,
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

    updateScope(nextScope?: SessionScope): void {
        this.scope = nextScope;
    }

    /**
     * 初始化并决策本浏览器标签应挂载哪个会话：
     * 1. 若传入了 `initialSessionId`，加载或以此 ID 初始化；
     * 2. 若本标签 `sessionStorage` 记有 `rememberedId` 且未被其他存活标签占用（即本标签 F5 刷新），恢复该会话；
     * 3. 若当前浏览器已有其他存活标签正在打开（新开标签或复制标签），为本标签自动创建独立新会话，互不干扰；
     * 4. 若当前没有其他存活标签（例如重新打开浏览器），自动恢复最近一次保存的会话。
     */
    async initialize(): Promise<void> {
        if (this.initialized || this.disposed) return;
        this.initialized = true;

        if (this.options.legacyDraftKey) {
            await migrateLegacyDraftIfNeeded(this.options.legacyDraftKey, this.provider, this.scope);
        }

        const [peerActiveIds, allSaved] = await Promise.all([
            this.coordinator.probePeerActiveSessions(),
            this.provider.list(this.scope).catch(() => [] as ConversationSessionMeta[]),
        ]);
        if (this.disposed) return;
        this.sessionsCache = allSaved;

        const explicitId = this.options.initialSessionId;
        const rememberedId = this.coordinator.getTabRememberedSessionId();

        let targetToLoad: string | null = null;
        if (explicitId) {
            targetToLoad = explicitId;
        } else if (rememberedId && !peerActiveIds.has(rememberedId)) {
            // 本标签原地刷新（F5）
            targetToLoad = rememberedId;
        } else if (peerActiveIds.size === 0 && allSaved.length > 0) {
            // 冷启动打开首个标签：恢复最近一次会话
            targetToLoad = allSaved[0].id;
        }

        if (targetToLoad) {
            const loaded = await this.provider.get(targetToLoad).catch(() => null);
            if (this.disposed) return;
            if (loaded) {
                this.applyLoadedSession(loaded, { restoreWorkflow: true });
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

    /** 刷新会话列表缓存 */
    async refreshList(): Promise<ConversationSessionMeta[]> {
        try {
            const list = await this.provider.list(this.scope);
            if (!this.disposed) {
                this.sessionsCache = list;
                this.emitChange();
            }
            return list;
        } catch (err: unknown) {
            this.aiStore.getState().setSessionSaveError(err instanceof Error ? err.message : '读取会话列表失败');
            return this.sessionsCache;
        }
    }

    /** 立即把当前会话落盘（在会话已有实际内容或曾落盘过时执行） */
    async flushSave(): Promise<boolean> {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.disposed || this.suppressAutoSave) return false;

        const s = this.aiStore.getState();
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
        if ((!title || title === '新会话') && !this.customTitledIds.has(s.activeSessionId)) {
            const derived = deriveSessionTitle(s.messages, '新会话');
            if (derived !== title) {
                title = derived;
                this.suppressAutoSave = true;
                s.setActiveSessionMeta({ title });
                this.suppressAutoSave = false;
            }
        }

        const wfDef = this.options.getWorkflowDef?.() ?? null;
        const effectiveScope: SessionScope | undefined = wfDef?.name
            ? { ...this.scope, workflowName: wfDef.name }
            : this.scope;
        const existingMeta = this.sessionsCache.find(m => m.id === s.activeSessionId);
        const now = Date.now();
        const record: ConversationSession = {
            id: s.activeSessionId,
            title: title || '新会话',
            scope: effectiveScope,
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
            if (this.disposed) return false;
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
            if (err instanceof SessionConflictError) {
                // 另一标签已写入更高版本：若本标签未在流式生成中，同步最新远端快照；否则对齐基线版本号后重试一次
                if (!this.aiStore.getState().isStreaming) {
                    this.applyLoadedSession(err.current, { restoreWorkflow: false });
                    await this.refreshList();
                    return false;
                }
                try {
                    const retry = await this.provider.save({ ...record, revision: err.current.revision });
                    this.suppressAutoSave = true;
                    this.aiStore.getState().setActiveSessionMeta({ revision: retry.revision });
                    this.aiStore.getState().setSessionSaveError(null);
                    this.suppressAutoSave = false;
                    this.coordinator.notifySessionUpdated(record.id, retry.revision, retry.updatedAt);
                    await this.refreshList();
                    return true;
                } catch (retryErr: unknown) {
                    this.aiStore.getState().setSessionSaveError(retryErr instanceof Error ? retryErr.message : '保存会话失败');
                    return false;
                }
            }
            const msg = err instanceof Error ? err.message : '';
            this.aiStore.getState().setSessionSaveError(
                msg ? `会话保存失败：${msg}` : '会话保存失败，请检查浏览器存储权限或剩余空间。',
            );
            return false;
        }
    }

    /** 新建并切换到空白独立会话 */
    async createNewSession(title = '新会话'): Promise<string> {
        await this.flushSave();
        this.options.onAbortRunner?.();
        this.releaseTurnLockIfHeld();

        const id = makeSessionId();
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
            scope: this.scope,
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
    async switchSession(sessionId: string): Promise<boolean> {
        if (sessionId === this.aiStore.getState().activeSessionId) return true;
        await this.flushSave();
        this.options.onAbortRunner?.();
        this.releaseTurnLockIfHeld();

        const target = await this.provider.get(sessionId).catch(() => null);
        if (!target) return false;

        this.applyLoadedSession(target, { restoreWorkflow: true });
        this.options.onSessionChange?.(target);
        this.emitChange();
        return true;
    }

    /** 重命名会话 */
    async renameSession(sessionId: string, newTitle: string): Promise<boolean> {
        const trimmed = newTitle.trim();
        if (!trimmed) return false;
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

    /** 删除指定会话；若删除的是当前激活会话，自动切到下一个未占用会话或新建空白会话 */
    async deleteSession(sessionId: string): Promise<void> {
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
            this.aiStore.getState().setSessionSaveError(err?.message ?? '删除会话失败');
        });
        this.customTitledIds.delete(sessionId);
        this.coordinator.notifySessionRemoved(sessionId);
        const list = await this.refreshList();

        if (isCurrent) {
            if (list.length > 0) {
                const peerIds = await this.coordinator.probePeerActiveSessions();
                const free = list.find(item => !peerIds.has(item.id));
                if (free) {
                    await this.switchSession(free.id);
                    return;
                }
            }
            await this.createNewSession();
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
        await this.refreshList();
        const s = this.aiStore.getState();
        if (s.activeSessionId === sessionId && !s.isStreaming && remoteRevision > s.sessionRevision) {
            const latest = await this.provider.get(sessionId).catch(() => null);
            if (latest && !this.disposed && !this.aiStore.getState().isStreaming) {
                this.applyLoadedSession(latest, { restoreWorkflow: false });
            }
        }
    }

    private async handleRemoteSessionRemoved(sessionId: string): Promise<void> {
        await this.refreshList();
        const s = this.aiStore.getState();
        if (s.activeSessionId === sessionId && !s.isStreaming) {
            await this.createNewSession();
        }
    }

    private bindStoreSubscription(): void {
        const debounceMs = this.options.debounceMs ?? 250;
        let prevRefs = this.pickWatchedState();

        this.unsubscribeStore = this.aiStore.subscribe(state => {
            // 同步流式生成跨标签互斥锁广播
            if (state.isStreaming && !this.activeTurnLockRelease) {
                void this.coordinator.tryAcquireTurnLock(state.activeSessionId).then(release => {
                    if (release) {
                        if (this.aiStore.getState().isStreaming && !this.disposed) {
                            this.activeTurnLockRelease = release;
                        } else {
                            release();
                        }
                    }
                });
            } else if (!state.isStreaming && this.activeTurnLockRelease) {
                this.releaseTurnLockIfHeld();
            }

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

            if (!changed || state.isStreaming) return;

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
        this.disposed = true;
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        this.releaseTurnLockIfHeld();
        this.unsubscribeStore?.();
        this.unsubscribeStore = null;
        this.coordinator.dispose();
        this.listeners.clear();
    }
}

function createInMemoryEphemeralProvider(): SessionStorageProvider {
    const map = new Map<string, ConversationSession>();
    return {
        async list() {
            return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
        },
        async get(id) {
            return map.get(id) ?? null;
        },
        async save(session) {
            const rev = (map.get(session.id)?.revision ?? 0) + 1;
            const updatedAt = Date.now();
            map.set(session.id, { ...session, revision: rev, updatedAt });
            return { revision: rev, updatedAt };
        },
        async remove(id) {
            map.delete(id);
        },
    };
}
