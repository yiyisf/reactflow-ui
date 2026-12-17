/**
 * Session Storage Provider & Browser IndexedDB Implementation
 *
 * 架构定位：
 * - 定义与宿主后端无关的 `SessionStorageProvider` 契约（与 `LibraryProvider` 同级扩展点，
 *   可通过 `<AiWorkflowIDE sessionProvider={...} />` 或 `<WorkflowIdeProvider providers={{ sessions }} />` 注入服务端存储）；
 * - 默认提供浏览器端 `createBrowserSessionStorageProvider`：
 *   - 使用 IndexedDB 双表结构（`sessions` 存完整内容，`session_meta` 仅存轻量目录元数据），`list()` 只读轻量元数据表，避免反序列化全量历史消息；
 *   - 严格在事务 `tx.oncomplete` 时确认落盘成功，在 `tx.onabort` / `tx.onerror`（如 `QuotaExceededError`）时显式失败上抛；
 *   - 在无 IndexedDB 环境（SSR / Node 单测 / 受限沙箱）自动回退到内存实现；
 * - 内置乐观并发控制（`expectedRevision` -> `SessionConflictError`）与无损冲突合并辅助函数 `mergeConflictedSession`。
 */

import type { WorkflowDef } from '../../types/conductor';
import type { AiChatMessage, DurableSessionCheckpoint, ProposedChange } from '../../store/aiStore';
import { appendSessionNote, type RollingSummaryState, type SessionNote } from './conversationMemory';
import { loadDraft } from './draftPersistence';

export interface SessionScope {
    /** 宿主命名空间（同一域名下多应用/多租户隔离） */
    namespace?: string;
    /** 关联的流程名称（记录在会话元数据上供界面筛选；存储层 list 默认只按 namespace 隔离租户） */
    workflowName?: string;
}

export interface ConversationSessionMeta {
    id: string;
    title: string;
    scope?: SessionScope;
    messageCount: number;
    factCount: number;
    hasSummary: boolean;
    /** 最近一条有效消息预览 */
    preview?: string;
    createdAt: number;
    updatedAt: number;
    /** 乐观并发版本号，每次成功保存递增 1 */
    revision: number;
}

export interface ConversationSession extends ConversationSessionMeta {
    messages: AiChatMessage[];
    sessionNotes: SessionNote[];
    rollingSummary: RollingSummaryState | null;
    pendingProposal: ProposedChange | null;
    durableCheckpoint: DurableSessionCheckpoint | null;
    /** 未受控模式下随会话保存的工作流草稿 */
    workflowDef?: WorkflowDef | null;
    undoStack?: WorkflowDef[];
    lastPromptTokens?: number;
}

export class SessionConflictError extends Error {
    readonly current: ConversationSession;
    constructor(current: ConversationSession) {
        super(`会话已被其他页面更新（当前版本 v${current.revision}）`);
        this.name = 'SessionConflictError';
        this.current = current;
    }
}

export interface SessionSaveOptions {
    /** 乐观并发校验：传入本地持有的版本号；若存储中的版本更高则抛出 SessionConflictError */
    expectedRevision?: number;
    signal?: AbortSignal;
}

/**
 * 会话存储扩展点契约。
 * 当前默认使用浏览器端 IndexedDB 实现；未来对接服务端持久化与跨设备同步时，只需实现此接口并传入 `sessionProvider` 或 `providers.sessions`。
 */
export interface SessionStorageProvider {
    /** 列出匹配的会话元数据（按 updatedAt 降序） */
    list(scope?: SessionScope, signal?: AbortSignal): Promise<ConversationSessionMeta[]>;
    /** 读取指定会话的完整内容 */
    get(id: string, signal?: AbortSignal): Promise<ConversationSession | null>;
    /** 创建或更新会话；支持 expectedRevision 乐观锁 */
    save(session: ConversationSession, options?: SessionSaveOptions): Promise<{ revision: number; updatedAt: number }>;
    /** 删除指定会话 */
    remove(id: string, signal?: AbortSignal): Promise<void>;
}

// ─── 辅助纯函数 ──────────────────────────────────────────────────────────────

/** 从首条用户消息自动提炼简明会话标题（不额外消耗模型调用，用户可随时重命名） */
export function deriveSessionTitle(messages: AiChatMessage[], fallback = '新会话'): string {
    const firstUser = messages.find(m => m.role === 'user' && m.content.trim());
    if (!firstUser) return fallback;
    const clean = firstUser.content
        .replace(/\s+/g, ' ')
        .replace(/^(请|帮我|麻烦|我想|需要|能否)+/, '')
        .trim();
    const src = clean || firstUser.content.replace(/\s+/g, ' ').trim();
    return src.length > 22 ? `${src.slice(0, 22)}…` : src;
}

/** 判断会话是否有实际内容（避免仅含欢迎语的空会话污染列表） */
export function isMeaningfulSession(session: Pick<ConversationSession, 'messages' | 'sessionNotes' | 'pendingProposal' | 'durableCheckpoint'>): boolean {
    return (
        session.messages.some(m => m.id !== 'welcome') ||
        session.sessionNotes.length > 0 ||
        !!session.pendingProposal ||
        !!session.durableCheckpoint
    );
}

/** 提取轻量会话摘要元数据（不含完整消息、断点历史与画布 JSON） */
export function toSessionMeta(session: ConversationSession): ConversationSessionMeta {
    const nonWelcome = session.messages.filter(m => m.id !== 'welcome');
    const lastMsg = nonWelcome[nonWelcome.length - 1];
    const preview = lastMsg
        ? lastMsg.content.replace(/```[\s\S]*?```/g, '[代码块]').replace(/\s+/g, ' ').trim().slice(0, 60)
        : undefined;
    return {
        id: session.id,
        title: session.title || deriveSessionTitle(session.messages),
        scope: session.scope,
        messageCount: nonWelcome.length,
        factCount: session.sessionNotes?.length ?? 0,
        hasSummary: !!session.rollingSummary?.summary,
        preview,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        revision: session.revision,
    };
}

/**
 * 乐观并发冲突无损合并：
 * 当两个标签页先后修改了同一个会话时，按 ID 与时间戳合并双方的消息、固定事实和标题，避免本地未落盘改动被远端快照静默覆盖。
 */
export function mergeConflictedSession(
    local: ConversationSession,
    remote: ConversationSession,
    options?: { preferLocalTitle?: boolean },
): ConversationSession {
    // 1. 合并消息：保留 welcome 在首条，其余按消息 id 去重（同一 id 取内容更完整/更新的一条），再按 timestamp 保序
    const welcome = remote.messages.find(m => m.id === 'welcome') ?? local.messages.find(m => m.id === 'welcome');
    const byId = new Map<string, AiChatMessage>();
    for (const m of remote.messages) {
        if (m.id !== 'welcome') byId.set(m.id, m);
    }
    for (const m of local.messages) {
        if (m.id === 'welcome') continue;
        const existing = byId.get(m.id);
        if (!existing || m.timestamp >= existing.timestamp) {
            byId.set(m.id, m);
        }
    }
    const sortedNonWelcome = Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp);
    const mergedMessages = welcome ? [welcome, ...sortedNonWelcome] : sortedNonWelcome;

    // 2. 合并会话记忆（按时间先后追加，同 key 或同文本自动以较新一条为准）
    const allNotes = [...(remote.sessionNotes ?? []), ...(local.sessionNotes ?? [])].sort((a, b) => a.at - b.at);
    let mergedNotes: SessionNote[] = [];
    for (const n of allNotes) {
        mergedNotes = appendSessionNote(mergedNotes, n.text, {
            key: n.key,
            category: n.category,
            source: n.source,
            pinnedMessageId: n.pinnedMessageId,
            now: n.at,
        });
    }

    // 3. 滚动摘要取覆盖更多或更新时间更晚的一份
    let mergedSummary = remote.rollingSummary ?? local.rollingSummary;
    if (remote.rollingSummary && local.rollingSummary) {
        mergedSummary = local.rollingSummary.updatedAt >= remote.rollingSummary.updatedAt
            ? local.rollingSummary
            : remote.rollingSummary;
    }

    const title = options?.preferLocalTitle && local.title && local.title !== '新会话'
        ? local.title
        : (remote.title && remote.title !== '新会话' ? remote.title : local.title);

    const nonWelcomeCount = mergedMessages.filter(m => m.id !== 'welcome').length;
    return {
        ...remote,
        ...local,
        title: title || deriveSessionTitle(mergedMessages),
        scope: local.scope ?? remote.scope,
        messages: mergedMessages,
        sessionNotes: mergedNotes,
        rollingSummary: mergedSummary,
        pendingProposal: local.pendingProposal ?? remote.pendingProposal,
        durableCheckpoint: local.durableCheckpoint ?? remote.durableCheckpoint,
        messageCount: nonWelcomeCount,
        factCount: mergedNotes.length,
        hasSummary: !!mergedSummary?.summary,
        createdAt: Math.min(remote.createdAt || Date.now(), local.createdAt || Date.now()),
        updatedAt: Date.now(),
        revision: remote.revision,
    };
}

function matchesScope(session: ConversationSessionMeta, scope?: SessionScope): boolean {
    if (!scope) return true;
    if (scope.namespace && (session.scope?.namespace ?? 'default') !== scope.namespace) {
        return false;
    }
    if (scope.workflowName && session.scope?.workflowName !== scope.workflowName) {
        return false;
    }
    return true;
}

// ─── 内存会话存储实现（用于单测及无持久化场景） ───────────────────────────────

export function createMemorySessionStorageProvider(): SessionStorageProvider {
    const map = new Map<string, ConversationSession>();

    return {
        async list(scope) {
            return Array.from(map.values())
                .map(toSessionMeta)
                .filter(meta => matchesScope(meta, scope))
                .sort((a, b) => b.updatedAt - a.updatedAt);
        },

        async get(id) {
            const found = map.get(id);
            return found ? structuredCloneSafe(found) : null;
        },

        async save(session, options) {
            const existing = map.get(session.id);
            if (
                existing &&
                options?.expectedRevision !== undefined &&
                existing.revision > options.expectedRevision
            ) {
                throw new SessionConflictError(structuredCloneSafe(existing));
            }
            const nextRevision = (existing?.revision ?? session.revision ?? 0) + 1;
            const updatedAt = Date.now();
            const stored: ConversationSession = {
                ...structuredCloneSafe(session),
                createdAt: existing?.createdAt ?? session.createdAt ?? updatedAt,
                updatedAt,
                revision: nextRevision,
                ...pickComputedCounts(session),
            };
            map.set(session.id, stored);
            return { revision: nextRevision, updatedAt };
        },

        async remove(id) {
            map.delete(id);
        },
    };
}

function pickComputedCounts(session: ConversationSession) {
    const nonWelcome = session.messages.filter(m => m.id !== 'welcome');
    return {
        messageCount: nonWelcome.length,
        factCount: session.sessionNotes?.length ?? 0,
        hasSummary: !!session.rollingSummary?.summary,
    };
}

function structuredCloneSafe<T>(val: T): T {
    return JSON.parse(JSON.stringify(val)) as T;
}

// ─── 浏览器端 IndexedDB 存储实现（元数据表分离 + 事务级提交确认） ─────────────

const DEFAULT_IDB_NAME = 'cmaster_ai_sessions_v1';
const IDB_VERSION = 2;
const IDB_STORE_NAME = 'sessions';
const IDB_META_STORE_NAME = 'session_meta';
const MAX_STORED_SESSIONS = 100;
const PRUNE_MIN_INTERVAL_MS = 60_000;

function hasIndexedDB(): boolean {
    try {
        return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
        return false;
    }
}

function openSessionsDb(dbName: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName, IDB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            let sessionStore: IDBObjectStore;
            if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
                sessionStore = db.createObjectStore(IDB_STORE_NAME, { keyPath: 'id' });
                sessionStore.createIndex('updatedAt', 'updatedAt', { unique: false });
            } else {
                sessionStore = req.transaction!.objectStore(IDB_STORE_NAME);
            }

            if (!db.objectStoreNames.contains(IDB_META_STORE_NAME)) {
                const metaStore = db.createObjectStore(IDB_META_STORE_NAME, { keyPath: 'id' });
                metaStore.createIndex('updatedAt', 'updatedAt', { unique: false });
                // 若从 v1 升级上来，把已有会话的轻量元数据回填进 session_meta
                const cursorReq = sessionStore.openCursor();
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        const row = cursor.value as ConversationSession;
                        metaStore.put(toSessionMeta(row));
                        cursor.continue();
                    }
                };
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('无法打开浏览器 IndexedDB 会话数据库'));
    });
}

export interface BrowserSessionStorageOptions {
    /** IndexedDB 数据库名（默认 cmaster_ai_sessions_v1） */
    dbName?: string;
    /** 最多保留的历史会话数，超出时在新建会话后按轻量元数据清理最旧会话（默认 100） */
    maxSessions?: number;
}

/**
 * 创建浏览器端默认会话存储 Provider：
 * - `list()` 仅读取轻量 `session_meta` 表，不反序列化历史消息与画布定义；
 * - `save()` / `remove()` 在同一事务内原子更新 `sessions` 与 `session_meta`，且严格等待 `tx.oncomplete` 后才确认成功；
 * - 不支持 IndexedDB 时自动退回内存实现。
 */
export function createBrowserSessionStorageProvider(
    options?: BrowserSessionStorageOptions,
): SessionStorageProvider {
    if (!hasIndexedDB()) {
        return createMemorySessionStorageProvider();
    }

    const dbName = options?.dbName || DEFAULT_IDB_NAME;
    const maxSessions = options?.maxSessions ?? MAX_STORED_SESSIONS;
    let dbPromise: Promise<IDBDatabase> | null = null;
    let fallback: SessionStorageProvider | null = null;
    let lastPruneAt = 0;

    const getDb = (): Promise<IDBDatabase> => {
        if (!dbPromise) {
            dbPromise = openSessionsDb(dbName).catch(err => {
                dbPromise = null;
                throw err;
            });
        }
        return dbPromise;
    };

    const getFallback = () => {
        if (!fallback) fallback = createMemorySessionStorageProvider();
        return fallback;
    };

    return {
        async list(scope) {
            let db: IDBDatabase;
            try {
                db = await getDb();
            } catch {
                return getFallback().list(scope);
            }
            return new Promise<ConversationSessionMeta[]>((resolve, reject) => {
                const tx = db.transaction(IDB_META_STORE_NAME, 'readonly');
                const store = tx.objectStore(IDB_META_STORE_NAME);
                const req = store.getAll();
                req.onsuccess = () => {
                    const metas = ((req.result ?? []) as ConversationSessionMeta[])
                        .filter(m => matchesScope(m, scope))
                        .sort((a, b) => b.updatedAt - a.updatedAt);
                    resolve(metas);
                };
                req.onerror = () => reject(req.error ?? new Error('读取会话列表失败'));
            });
        },

        async get(id) {
            let db: IDBDatabase;
            try {
                db = await getDb();
            } catch {
                return getFallback().get(id);
            }
            return new Promise<ConversationSession | null>((resolve, reject) => {
                const tx = db.transaction(IDB_STORE_NAME, 'readonly');
                const req = tx.objectStore(IDB_STORE_NAME).get(id);
                req.onsuccess = () => resolve((req.result as ConversationSession | undefined) ?? null);
                req.onerror = () => reject(req.error ?? new Error('读取会话详情失败'));
            });
        },

        async save(session, saveOpts) {
            let db: IDBDatabase;
            try {
                db = await getDb();
            } catch {
                return getFallback().save(session, saveOpts);
            }

            let isNewRecord = false;
            const result = await new Promise<{ revision: number; updatedAt: number }>((resolve, reject) => {
                const tx = db.transaction([IDB_STORE_NAME, IDB_META_STORE_NAME], 'readwrite');
                const store = tx.objectStore(IDB_STORE_NAME);
                const metaStore = tx.objectStore(IDB_META_STORE_NAME);

                let pendingResult: { revision: number; updatedAt: number } | null = null;
                let abortReason: Error | null = null;
                let settled = false;

                const rejectOnce = (err: Error) => {
                    if (!settled) {
                        settled = true;
                        reject(err);
                    }
                };

                tx.oncomplete = () => {
                    if (!settled) {
                        settled = true;
                        if (pendingResult) {
                            resolve(pendingResult);
                        } else {
                            reject(new Error('会话保存事务未写入任何结果'));
                        }
                    }
                };

                tx.onabort = () => {
                    rejectOnce(
                        abortReason ??
                        tx.error ??
                        new Error('写入会话数据事务中止，请检查浏览器存储空间是否已满'),
                    );
                };

                tx.onerror = () => {
                    rejectOnce(
                        abortReason ??
                        tx.error ??
                        new Error('写入会话数据失败，请检查浏览器存储空间'),
                    );
                };

                const getReq = store.get(session.id);
                getReq.onsuccess = () => {
                    const existing = getReq.result as ConversationSession | undefined;
                    if (
                        existing &&
                        saveOpts?.expectedRevision !== undefined &&
                        existing.revision > saveOpts.expectedRevision
                    ) {
                        abortReason = new SessionConflictError(existing);
                        tx.abort();
                        return;
                    }
                    isNewRecord = !existing;
                    const nextRevision = (existing?.revision ?? session.revision ?? 0) + 1;
                    const updatedAt = Date.now();
                    const record: ConversationSession = {
                        ...structuredCloneSafe(session),
                        createdAt: existing?.createdAt ?? session.createdAt ?? updatedAt,
                        updatedAt,
                        revision: nextRevision,
                        ...pickComputedCounts(session),
                    };
                    pendingResult = { revision: nextRevision, updatedAt };
                    store.put(record);
                    metaStore.put(toSessionMeta(record));
                };
                getReq.onerror = () => {
                    abortReason = getReq.error ?? new Error('校验会话版本失败');
                };
            });

            // 仅在插入新会话且距上次清理超过节流窗口时，基于轻量 session_meta 异步淘汰超限旧会话
            const now = Date.now();
            if (isNewRecord && maxSessions > 0 && now - lastPruneAt >= PRUNE_MIN_INTERVAL_MS) {
                lastPruneAt = now;
                void pruneOldSessionsByMeta(db, maxSessions);
            }
            return result;
        },

        async remove(id) {
            let db: IDBDatabase;
            try {
                db = await getDb();
            } catch {
                return getFallback().remove(id);
            }
            return new Promise<void>((resolve, reject) => {
                const tx = db.transaction([IDB_STORE_NAME, IDB_META_STORE_NAME], 'readwrite');
                let settled = false;
                tx.oncomplete = () => {
                    if (!settled) {
                        settled = true;
                        resolve();
                    }
                };
                tx.onabort = () => {
                    if (!settled) {
                        settled = true;
                        reject(tx.error ?? new Error('删除会话事务中止'));
                    }
                };
                tx.onerror = () => {
                    if (!settled) {
                        settled = true;
                        reject(tx.error ?? new Error('删除会话失败'));
                    }
                };
                tx.objectStore(IDB_STORE_NAME).delete(id);
                tx.objectStore(IDB_META_STORE_NAME).delete(id);
            });
        },
    };
}

async function pruneOldSessionsByMeta(db: IDBDatabase, maxSessions: number): Promise<void> {
    if (maxSessions <= 0) return;
    return new Promise<void>(resolve => {
        try {
            const readTx = db.transaction(IDB_META_STORE_NAME, 'readonly');
            const allReq = readTx.objectStore(IDB_META_STORE_NAME).getAll();
            allReq.onsuccess = () => {
                const metas = ((allReq.result ?? []) as ConversationSessionMeta[]).sort((a, b) => b.updatedAt - a.updatedAt);
                if (metas.length <= maxSessions) {
                    resolve();
                    return;
                }
                const victimIds = metas.slice(maxSessions).map(m => m.id);
                const delTx = db.transaction([IDB_STORE_NAME, IDB_META_STORE_NAME], 'readwrite');
                delTx.oncomplete = () => resolve();
                delTx.onabort = () => resolve();
                delTx.onerror = () => resolve();
                const sStore = delTx.objectStore(IDB_STORE_NAME);
                const mStore = delTx.objectStore(IDB_META_STORE_NAME);
                for (const id of victimIds) {
                    sStore.delete(id);
                    mStore.delete(id);
                }
            };
            allReq.onerror = () => resolve();
        } catch {
            resolve();
        }
    });
}

// ─── 旧版 localStorage 草稿迁移（平滑兼容 draftPersist） ──────────────────────

export async function migrateLegacyDraftIfNeeded(
    draftKey: string,
    provider: SessionStorageProvider,
    scope?: SessionScope,
): Promise<{ session: ConversationSession; newlyMigrated: boolean } | null> {
    const migratedId = `migrated_${draftKey}`;
    const existing = await provider.get(migratedId).catch(() => null);
    if (existing) return { session: existing, newlyMigrated: false };

    const legacy = loadDraft(draftKey);
    if (!legacy) return null;
    const hasMessages = Array.isArray(legacy.messages) && legacy.messages.some(m => m.id !== 'welcome');
    if (!hasMessages && !legacy.workflowDef && !legacy.pendingProposal && !legacy.durableCheckpoint) {
        return null;
    }

    const now = legacy.savedAt || Date.now();
    const messages = legacy.messages ?? [];
    const session: ConversationSession = {
        id: migratedId,
        title: deriveSessionTitle(messages, legacy.workflowDef?.name ? `${legacy.workflowDef.name} 草稿` : '恢复的会话'),
        scope,
        messages,
        sessionNotes: legacy.sessionNotes ?? [],
        rollingSummary: legacy.rollingSummary ?? null,
        pendingProposal: legacy.pendingProposal ?? null,
        durableCheckpoint: legacy.durableCheckpoint ?? null,
        workflowDef: legacy.workflowDef ?? null,
        messageCount: messages.filter(m => m.id !== 'welcome').length,
        factCount: legacy.sessionNotes?.length ?? 0,
        hasSummary: !!legacy.rollingSummary?.summary,
        createdAt: now,
        updatedAt: now,
        revision: 0,
    };
    const saved = await provider.save(session).catch(() => null);
    if (!saved) return null;
    return {
        session: { ...session, revision: saved.revision, updatedAt: saved.updatedAt },
        newlyMigrated: true,
    };
}
