/**
 * Multi-Tab Session Coordinator — 多浏览器标签页独立会话与并发同步协调器
 *
 * 解决三个核心多标签场景：
 * 1. 多标签独立会话：
 *    - 当前标签页刷新（F5）时，通过 `window.sessionStorage` 恢复本标签正在进行的会话；
 *    - 新开第二个浏览器标签页（或「复制标签页」）时，通过跨标签信道探测已打开标签占用的会话：
 *      若最近会话已被另一存活标签占用，新标签自动开启独立的新会话，互不串话、互不覆盖；
 *      若没有其他存活标签占用（例如关掉浏览器后重新打开），自动恢复最近一次保存的会话。
 * 2. 跨标签会话目录与内容实时同步：
 *    - 任一标签新建、更新、重命名或删除会话时，广播通知其余标签实时刷新会话列表；
 *    - 若两个标签显式切换到同一个会话查看，远端保存新版本后自动热更新同步。
 * 3. 同会话并发生成互斥锁与崩溃自愈：
 *    - 同一会话同一时刻只允许一个标签运行 AI 生成（Web Locks API + 租约心跳广播）；
 *    - 标签关闭时通过 `pagehide` 立即广播释放；标签异常崩溃未发释放消息时，通过租约 TTL 到期 + `navigator.locks.query()` 自动解除死锁；
 *    - 支持 `reconnect()`，兼容 React `<StrictMode>` 的「挂载 → 清理 → 重新挂载」生命周期。
 */

export type MultiTabMessage =
    | { type: 'query_active_sessions'; requesterTabId: string }
    | { type: 'active_session_announce'; tabId: string; sessionId: string; isGenerating: boolean }
    | { type: 'session_updated'; tabId: string; sessionId: string; revision: number; updatedAt: number }
    | { type: 'session_removed'; tabId: string; sessionId: string }
    | { type: 'turn_lock'; tabId: string; sessionId: string; locked: boolean }
    | { type: 'tab_closed'; tabId: string };

/** 跨标签广播总线抽象（默认基于浏览器 BroadcastChannel；单测可注入内存总线模拟多标签） */
export interface TabBroadcastBus {
    postMessage(msg: MultiTabMessage): void;
    subscribe(handler: (msg: MultiTabMessage) => void): () => void;
    close(): void;
}

/** 创建浏览器原生 BroadcastChannel 总线（不支持时降级为空操作总线） */
export function createBrowserBroadcastBus(channelName = 'cmaster_ai_sessions_bus_v1'): TabBroadcastBus {
    if (typeof BroadcastChannel === 'undefined') {
        return {
            postMessage: () => {},
            subscribe: () => () => {},
            close: () => {},
        };
    }
    const bc = new BroadcastChannel(channelName);
    return {
        postMessage(msg) {
            try {
                bc.postMessage(msg);
            } catch {
                // ignore closed channel
            }
        },
        subscribe(handler) {
            const listener = (ev: MessageEvent<MultiTabMessage>) => {
                if (ev?.data && typeof ev.data.type === 'string') {
                    handler(ev.data);
                }
            };
            bc.addEventListener('message', listener);
            return () => bc.removeEventListener('message', listener);
        },
        close() {
            try {
                bc.close();
            } catch {
                // ignore
            }
        },
    };
}

/** 创建内存广播中心（用于单测在同一进程内确定性模拟多个浏览器标签页） */
export function createInMemoryTabBusHub(): { createBus: () => TabBroadcastBus } {
    const listeners = new Set<(msg: MultiTabMessage) => void>();
    return {
        createBus(): TabBroadcastBus {
            const localHandlers = new Set<(msg: MultiTabMessage) => void>();
            return {
                postMessage(msg) {
                    for (const fn of Array.from(listeners)) {
                        if (!localHandlers.has(fn)) {
                            fn(msg);
                        }
                    }
                },
                subscribe(handler) {
                    localHandlers.add(handler);
                    listeners.add(handler);
                    return () => {
                        localHandlers.delete(handler);
                        listeners.delete(handler);
                    };
                },
                close() {
                    for (const fn of localHandlers) {
                        listeners.delete(fn);
                    }
                    localHandlers.clear();
                },
            };
        },
    };
}

export interface TabSessionStorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

function defaultTabSessionStorage(): TabSessionStorageLike | null {
    try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
            return window.sessionStorage;
        }
    } catch {
        // SecurityError in sandboxed iframe
    }
    return null;
}

type NavLocksApi = {
    request: (
        name: string,
        opts: { ifAvailable: boolean },
        cb: (lock: unknown) => Promise<void> | void,
    ) => Promise<void>;
    query?: () => Promise<{ held?: Array<{ name?: string }> }>;
};

function getNavigatorLocks(): NavLocksApi | undefined {
    if (typeof navigator === 'undefined') return undefined;
    return (navigator as Navigator & { locks?: NavLocksApi }).locks;
}

export interface MultiTabCoordinatorOptions {
    /** 命名空间（用于区分不同宿主页面的 sessionStorage 键与广播通道） */
    namespace?: string;
    /** 自定义广播总线（单测注入） */
    bus?: TabBroadcastBus;
    /** 自定义标签级存储（默认 window.sessionStorage，单测可注入独立对象模拟每个标签） */
    tabStorage?: TabSessionStorageLike | null;
    /** 探测存活标签占用的等待窗口（毫秒，默认浏览器 45ms，内存单测可设为 5ms） */
    probeTimeoutMs?: number;
    /** 跨标签生成锁的租约超时时间（毫秒，默认 8000ms；超时未收到心跳且无真实 Web Lock 时自动释放死锁） */
    lockLeaseTtlMs?: number;
    /** 远端更新了某个会话时回调 */
    onRemoteSessionUpdated?: (info: { sessionId: string; revision: number; updatedAt: number }) => void;
    /** 远端删除了某个会话时回调 */
    onRemoteSessionRemoved?: (sessionId: string) => void;
    /** 当前会话的跨标签生成锁状态变化时回调 */
    onRemoteTurnLockChanged?: (lockedByOtherTab: boolean) => void;
}

const DEFAULT_LOCK_LEASE_TTL_MS = 8000;

export class MultiTabCoordinator {
    /** 每次页面加载在内存中全新生成，即使「复制标签页」也不会与原标签撞 ID */
    readonly tabId: string = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    private readonly channelName: string;
    private readonly tabStorage: TabSessionStorageLike | null;
    private readonly storageKey: string;
    private readonly probeTimeoutMs: number;
    private readonly lockLeaseTtlMs: number;
    private readonly lockHeartbeatMs: number;

    private bus: TabBroadcastBus;
    private unsubscribe: (() => void) | null = null;
    private removePageHideListener: (() => void) | null = null;
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private expiryCheckTimer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;

    private activeSessionId = '';
    private isGenerating = false;
    /** 其他存活标签当前占用的 sessionId -> { tabId, isGenerating } */
    private peerSessions = new Map<string, { tabId: string; isGenerating: boolean }>();
    /** 其他标签正在生成中的 sessionId -> { tabId, expiresAt } */
    private peerGeneratingLocks = new Map<string, { tabId: string; expiresAt: number }>();

    constructor(private readonly options: MultiTabCoordinatorOptions = {}) {
        const ns = options.namespace || 'default';
        this.channelName = `cmaster_ai_sessions_bus:${ns}`;
        this.storageKey = `cmaster_tab_active_session:${ns}`;
        this.bus = options.bus ?? createBrowserBroadcastBus(this.channelName);
        this.tabStorage = options.tabStorage !== undefined ? options.tabStorage : defaultTabSessionStorage();
        this.probeTimeoutMs = options.probeTimeoutMs ?? (typeof BroadcastChannel === 'undefined' ? 0 : 45);
        this.lockLeaseTtlMs = options.lockLeaseTtlMs ?? DEFAULT_LOCK_LEASE_TTL_MS;
        this.lockHeartbeatMs = Math.max(15, Math.floor(this.lockLeaseTtlMs / 3));

        this.attachListeners();
    }

    private attachListeners(): void {
        this.unsubscribe = this.bus.subscribe(msg => this.handleMessage(msg));
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            const onPageHide = () => {
                this.bus.postMessage({ type: 'tab_closed', tabId: this.tabId });
            };
            window.addEventListener('pagehide', onPageHide);
            this.removePageHideListener = () => window.removeEventListener('pagehide', onPageHide);
        }
    }

    /** React StrictMode 重新挂载时恢复信道订阅 */
    reconnect(): void {
        if (!this.disposed) return;
        this.disposed = false;
        if (!this.options.bus) {
            this.bus = createBrowserBroadcastBus(this.channelName);
        }
        this.attachListeners();
        if (this.activeSessionId) {
            this.bus.postMessage({
                type: 'active_session_announce',
                tabId: this.tabId,
                sessionId: this.activeSessionId,
                isGenerating: this.isGenerating,
            });
        }
    }

    private handleMessage(msg: MultiTabMessage): void {
        switch (msg.type) {
            case 'query_active_sessions':
                if (msg.requesterTabId !== this.tabId && this.activeSessionId) {
                    this.bus.postMessage({
                        type: 'active_session_announce',
                        tabId: this.tabId,
                        sessionId: this.activeSessionId,
                        isGenerating: this.isGenerating,
                    });
                }
                break;

            case 'active_session_announce':
                if (msg.tabId !== this.tabId) {
                    // 清理该远端标签之前可能占用的其他会话记录
                    for (const [sid, info] of Array.from(this.peerSessions.entries())) {
                        if (info.tabId === msg.tabId && sid !== msg.sessionId) {
                            this.peerSessions.delete(sid);
                        }
                    }
                    this.peerSessions.set(msg.sessionId, { tabId: msg.tabId, isGenerating: msg.isGenerating });

                    if (msg.isGenerating) {
                        this.recordPeerLock(msg.sessionId, msg.tabId);
                    } else {
                        // 收到明确的非生成态声明时，一并清除该标签残留的生成锁
                        for (const [sid, lock] of Array.from(this.peerGeneratingLocks.entries())) {
                            if (lock.tabId === msg.tabId) {
                                this.peerGeneratingLocks.delete(sid);
                                if (sid === this.activeSessionId) {
                                    this.options.onRemoteTurnLockChanged?.(false);
                                }
                            }
                        }
                    }
                }
                break;

            case 'session_updated':
                if (msg.tabId !== this.tabId) {
                    this.options.onRemoteSessionUpdated?.({
                        sessionId: msg.sessionId,
                        revision: msg.revision,
                        updatedAt: msg.updatedAt,
                    });
                }
                break;

            case 'session_removed':
                if (msg.tabId !== this.tabId) {
                    this.options.onRemoteSessionRemoved?.(msg.sessionId);
                }
                break;

            case 'turn_lock':
                if (msg.tabId !== this.tabId) {
                    if (msg.locked) {
                        this.recordPeerLock(msg.sessionId, msg.tabId);
                    } else if (this.peerGeneratingLocks.get(msg.sessionId)?.tabId === msg.tabId) {
                        this.peerGeneratingLocks.delete(msg.sessionId);
                        if (msg.sessionId === this.activeSessionId) {
                            this.options.onRemoteTurnLockChanged?.(false);
                        }
                    }
                }
                break;

            case 'tab_closed':
                if (msg.tabId !== this.tabId) {
                    this.purgePeerTab(msg.tabId);
                }
                break;
        }
    }

    private recordPeerLock(sessionId: string, tabId: string): void {
        const wasLocked = this.isLockedByPeer(sessionId);
        this.peerGeneratingLocks.set(sessionId, {
            tabId,
            expiresAt: Date.now() + this.lockLeaseTtlMs,
        });
        this.scheduleExpiryCheck();
        if (!wasLocked && sessionId === this.activeSessionId) {
            this.options.onRemoteTurnLockChanged?.(true);
        }
    }

    private purgePeerTab(tabId: string): void {
        for (const [sid, info] of Array.from(this.peerSessions.entries())) {
            if (info.tabId === tabId) this.peerSessions.delete(sid);
        }
        let activeLockCleared = false;
        for (const [sid, lock] of Array.from(this.peerGeneratingLocks.entries())) {
            if (lock.tabId === tabId) {
                this.peerGeneratingLocks.delete(sid);
                if (sid === this.activeSessionId) activeLockCleared = true;
            }
        }
        if (activeLockCleared) {
            this.options.onRemoteTurnLockChanged?.(false);
        }
    }

    private scheduleExpiryCheck(): void {
        if (this.expiryCheckTimer) {
            clearTimeout(this.expiryCheckTimer);
            this.expiryCheckTimer = null;
        }
        if (this.peerGeneratingLocks.size === 0 || this.disposed) return;

        let earliest = Infinity;
        for (const lock of this.peerGeneratingLocks.values()) {
            if (lock.expiresAt < earliest) earliest = lock.expiresAt;
        }
        const delay = Math.max(10, earliest - Date.now() + 5);
        this.expiryCheckTimer = setTimeout(() => {
            this.expiryCheckTimer = null;
            void this.sweepExpiredPeerLocks();
        }, delay);
    }

    /** 扫描已超时的远端租约：若浏览器 Web Locks 也确认无人持有，自动释放死锁（解决远端标签崩溃不解锁问题） */
    private async sweepExpiredPeerLocks(): Promise<void> {
        if (this.disposed) return;
        const now = Date.now();
        const expiredSessionIds: string[] = [];
        for (const [sid, lock] of this.peerGeneratingLocks.entries()) {
            if (lock.expiresAt <= now) {
                expiredSessionIds.push(sid);
            }
        }
        if (expiredSessionIds.length === 0) {
            this.scheduleExpiryCheck();
            return;
        }

        const heldLockNames = await this.queryHeldWebLocks();
        let activeChanged = false;
        for (const sid of expiredSessionIds) {
            const cur = this.peerGeneratingLocks.get(sid);
            if (!cur || cur.expiresAt > Date.now()) continue;
            if (heldLockNames && heldLockNames.has(`cmaster_ai_turn:${sid}`)) {
                // 浏览器确认 Web Lock 仍被存活标签持有，顺延一个租约周期
                cur.expiresAt = Date.now() + this.lockLeaseTtlMs;
            } else {
                this.peerGeneratingLocks.delete(sid);
                if (sid === this.activeSessionId) activeChanged = true;
            }
        }
        if (activeChanged) {
            this.options.onRemoteTurnLockChanged?.(this.isLockedByPeer(this.activeSessionId));
        }
        this.scheduleExpiryCheck();
    }

    private async queryHeldWebLocks(): Promise<Set<string> | null> {
        const navLocks = getNavigatorLocks();
        if (!navLocks || typeof navLocks.query !== 'function') return null;
        try {
            const snapshot = await navLocks.query();
            const names = new Set<string>();
            for (const item of snapshot?.held ?? []) {
                if (item?.name) names.add(item.name);
            }
            return names;
        } catch {
            return null;
        }
    }

    /** 读取本标签 sessionStorage 中记录的会话 ID（刷新页面时存在） */
    getTabRememberedSessionId(): string | null {
        try {
            return this.tabStorage?.getItem(this.storageKey) ?? null;
        } catch {
            return null;
        }
    }

    /**
     * 探测当前浏览器中其他存活标签正在占用的所有会话 ID。
     * 用于挂载时决策：本标签应该恢复历史会话，还是开启独立新会话以避免多标签串话。
     */
    async probePeerActiveSessions(): Promise<Set<string>> {
        this.peerSessions.clear();
        this.bus.postMessage({ type: 'query_active_sessions', requesterTabId: this.tabId });
        if (this.probeTimeoutMs > 0) {
            await new Promise(resolve => setTimeout(resolve, this.probeTimeoutMs));
        }
        return new Set(this.peerSessions.keys());
    }

    /** 绑定本标签当前激活的会话 ID，并写入本标签的 sessionStorage */
    setActiveSession(sessionId: string): void {
        this.activeSessionId = sessionId;
        try {
            this.tabStorage?.setItem(this.storageKey, sessionId);
        } catch {
            // ignore storage quota / disabled
        }
        this.bus.postMessage({
            type: 'active_session_announce',
            tabId: this.tabId,
            sessionId,
            isGenerating: this.isGenerating,
        });
        this.options.onRemoteTurnLockChanged?.(this.isLockedByPeer(sessionId));
    }

    isLockedByPeer(sessionId: string = this.activeSessionId): boolean {
        const lock = this.peerGeneratingLocks.get(sessionId);
        if (!lock || lock.tabId === this.tabId) return false;
        if (lock.expiresAt <= Date.now()) {
            // 已过期，触发异步清理；无 Web Locks 时立即视为已释放
            const navLocks = getNavigatorLocks();
            if (!navLocks || typeof navLocks.query !== 'function') {
                this.peerGeneratingLocks.delete(sessionId);
                return false;
            }
            void this.sweepExpiredPeerLocks();
        }
        return true;
    }

    private startLockHeartbeat(sessionId: string): void {
        this.stopLockHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (!this.isGenerating || this.disposed) {
                this.stopLockHeartbeat();
                return;
            }
            this.bus.postMessage({ type: 'turn_lock', tabId: this.tabId, sessionId, locked: true });
        }, this.lockHeartbeatMs);
    }

    private stopLockHeartbeat(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    /**
     * 在当前会话上申请跨标签单轮生成互斥锁：
     * - 若另一标签正在同一会话中流式生成（且锁未失效），返回 null（拒绝并发写）；
     * - 支持 Web Locks API 时同时加浏览器级互斥锁（标签崩溃也会由内核自动释放），并启动租约心跳。
     */
    async tryAcquireTurnLock(sessionId: string = this.activeSessionId): Promise<(() => void) | null> {
        if (!sessionId) return () => {};
        const navLocks = getNavigatorLocks();

        if (this.isLockedByPeer(sessionId)) {
            // 若浏览器支持 locks.query()，核实远端 Web Lock 是否真的还存活（防崩溃陈旧锁误拦）
            const held = await this.queryHeldWebLocks();
            if (held && !held.has(`cmaster_ai_turn:${sessionId}`)) {
                this.peerGeneratingLocks.delete(sessionId);
                if (sessionId === this.activeSessionId) {
                    this.options.onRemoteTurnLockChanged?.(false);
                }
            } else {
                return null;
            }
        }

        const announceAcquire = () => {
            this.isGenerating = true;
            this.bus.postMessage({ type: 'turn_lock', tabId: this.tabId, sessionId, locked: true });
            this.startLockHeartbeat(sessionId);
        };
        const announceRelease = () => {
            this.stopLockHeartbeat();
            this.isGenerating = false;
            this.bus.postMessage({ type: 'turn_lock', tabId: this.tabId, sessionId, locked: false });
        };

        if (navLocks && typeof navLocks.request === 'function') {
            return new Promise<(() => void) | null>(resolve => {
                let releaseHold: (() => void) | null = null;
                navLocks
                    .request(
                        `cmaster_ai_turn:${sessionId}`,
                        { ifAvailable: true },
                        (lock: unknown) => {
                            if (!lock) {
                                resolve(null);
                                return;
                            }
                            announceAcquire();
                            return new Promise<void>(holdResolve => {
                                releaseHold = () => {
                                    announceRelease();
                                    holdResolve();
                                };
                                resolve(() => {
                                    if (releaseHold) {
                                        const fn = releaseHold;
                                        releaseHold = null;
                                        fn();
                                    }
                                });
                            });
                        },
                    )
                    .catch(() => {
                        announceAcquire();
                        resolve(() => announceRelease());
                    });
            });
        }

        announceAcquire();
        return () => announceRelease();
    }

    /** 通知其他标签某个会话已落盘更新 */
    notifySessionUpdated(sessionId: string, revision: number, updatedAt: number): void {
        this.bus.postMessage({
            type: 'session_updated',
            tabId: this.tabId,
            sessionId,
            revision,
            updatedAt,
        });
    }

    /** 通知其他标签某个会话已删除 */
    notifySessionRemoved(sessionId: string): void {
        this.bus.postMessage({
            type: 'session_removed',
            tabId: this.tabId,
            sessionId,
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.stopLockHeartbeat();
        if (this.expiryCheckTimer) {
            clearTimeout(this.expiryCheckTimer);
            this.expiryCheckTimer = null;
        }
        if (this.isGenerating && this.activeSessionId) {
            this.isGenerating = false;
            this.bus.postMessage({
                type: 'turn_lock',
                tabId: this.tabId,
                sessionId: this.activeSessionId,
                locked: false,
            });
        }
        this.bus.postMessage({ type: 'tab_closed', tabId: this.tabId });
        this.removePageHideListener?.();
        this.removePageHideListener = null;
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.bus.close();
    }
}
