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
 * 3. 同会话并发生成互斥锁：
 *    - 同一会话同一时刻只允许一个标签运行 AI 生成（优先使用 Web Locks API，辅以广播租约），
 *      另一标签实时感知 `remoteLockedByTab` 状态，避免双写冲突。
 */

export type MultiTabMessage =
    | { type: 'query_active_sessions'; requesterTabId: string }
    | { type: 'active_session_announce'; tabId: string; sessionId: string; isGenerating: boolean }
    | { type: 'session_updated'; tabId: string; sessionId: string; revision: number; updatedAt: number }
    | { type: 'session_removed'; tabId: string; sessionId: string }
    | { type: 'turn_lock'; tabId: string; sessionId: string; locked: boolean };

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

export interface MultiTabCoordinatorOptions {
    /** 命名空间（用于区分不同宿主页面的 sessionStorage 键与广播通道） */
    namespace?: string;
    /** 自定义广播总线（单测注入） */
    bus?: TabBroadcastBus;
    /** 自定义标签级存储（默认 window.sessionStorage，单测可注入独立对象模拟每个标签） */
    tabStorage?: TabSessionStorageLike | null;
    /** 探测存活标签占用的等待窗口（毫秒，默认浏览器 45ms，内存单测可设为 5ms） */
    probeTimeoutMs?: number;
    /** 远端更新了某个会话时回调 */
    onRemoteSessionUpdated?: (info: { sessionId: string; revision: number; updatedAt: number }) => void;
    /** 远端删除了某个会话时回调 */
    onRemoteSessionRemoved?: (sessionId: string) => void;
    /** 当前会话的跨标签生成锁状态变化时回调 */
    onRemoteTurnLockChanged?: (lockedByOtherTab: boolean) => void;
}

export class MultiTabCoordinator {
    /** 每次页面加载在内存中全新生成，即使「复制标签页」也不会与原标签撞 ID */
    readonly tabId: string = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    private readonly bus: TabBroadcastBus;
    private readonly tabStorage: TabSessionStorageLike | null;
    private readonly storageKey: string;
    private readonly probeTimeoutMs: number;
    private readonly unsubscribe: () => void;

    private activeSessionId = '';
    private isGenerating = false;
    /** 其他存活标签当前占用的 sessionId -> tabId */
    private peerSessions = new Map<string, { tabId: string; isGenerating: boolean }>();
    /** 其他标签正在生成中的 sessionId -> tabId */
    private peerGeneratingLocks = new Map<string, string>();

    constructor(private readonly options: MultiTabCoordinatorOptions = {}) {
        const ns = options.namespace || 'default';
        this.storageKey = `cmaster_tab_active_session:${ns}`;
        this.bus = options.bus ?? createBrowserBroadcastBus(`cmaster_ai_sessions_bus:${ns}`);
        this.tabStorage = options.tabStorage !== undefined ? options.tabStorage : defaultTabSessionStorage();
        this.probeTimeoutMs = options.probeTimeoutMs ?? (typeof BroadcastChannel === 'undefined' ? 0 : 45);

        this.unsubscribe = this.bus.subscribe(msg => this.handleMessage(msg));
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
                    this.peerSessions.set(msg.sessionId, { tabId: msg.tabId, isGenerating: msg.isGenerating });
                    if (msg.isGenerating) {
                        this.peerGeneratingLocks.set(msg.sessionId, msg.tabId);
                        if (msg.sessionId === this.activeSessionId) {
                            this.options.onRemoteTurnLockChanged?.(true);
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
                        this.peerGeneratingLocks.set(msg.sessionId, msg.tabId);
                    } else if (this.peerGeneratingLocks.get(msg.sessionId) === msg.tabId) {
                        this.peerGeneratingLocks.delete(msg.sessionId);
                    }
                    if (msg.sessionId === this.activeSessionId) {
                        this.options.onRemoteTurnLockChanged?.(this.isLockedByPeer(this.activeSessionId));
                    }
                }
                break;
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
        const holder = this.peerGeneratingLocks.get(sessionId);
        return !!holder && holder !== this.tabId;
    }

    /**
     * 在当前会话上申请跨标签单轮生成互斥锁：
     * - 若另一标签正在同一会话中流式生成，返回 null（拒绝并发写）；
     * - 支持 Web Locks API 时同时加浏览器级互斥锁（标签崩溃也会自动释放），返回释放函数。
     */
    async tryAcquireTurnLock(sessionId: string = this.activeSessionId): Promise<(() => void) | null> {
        if (!sessionId) return () => {};
        if (this.isLockedByPeer(sessionId)) return null;

        const announceAcquire = () => {
            this.isGenerating = true;
            this.bus.postMessage({ type: 'turn_lock', tabId: this.tabId, sessionId, locked: true });
        };
        const announceRelease = () => {
            this.isGenerating = false;
            this.bus.postMessage({ type: 'turn_lock', tabId: this.tabId, sessionId, locked: false });
        };

        type NavWithLocks = Navigator & {
            locks?: {
                request: (
                    name: string,
                    opts: { ifAvailable: boolean },
                    cb: (lock: unknown) => Promise<void> | void,
                ) => Promise<void>;
            };
        };
        const navLocks = typeof navigator !== 'undefined' ? (navigator as NavWithLocks).locks : undefined;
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
                        // Web Locks 不可用时降级为广播锁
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
        if (this.isGenerating && this.activeSessionId) {
            this.bus.postMessage({
                type: 'turn_lock',
                tabId: this.tabId,
                sessionId: this.activeSessionId,
                locked: false,
            });
        }
        this.unsubscribe();
        this.bus.close();
    }
}
