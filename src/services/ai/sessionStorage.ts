/**
 * Session Storage Provider & Browser IndexedDB Implementation
 *
 * 架构定位：
 * - 定义与宿主后端无关的 `SessionStorageProvider` 契约（与 `LibraryProvider` 同级扩展点，
 *   可通过 `<AiWorkflowIDE sessionProvider={...} />` 或 `<WorkflowIdeProvider providers={{ sessions }} />` 注入服务端存储）；
 * - 默认提供浏览器端 `createBrowserSessionStorageProvider`：优先使用 IndexedDB（突破 localStorage 5MB 上限），
 *   在无 IndexedDB 环境（SSR / Node 单测 / 受限沙箱）自动回退到内存或 localStorage 存储；
 * - 内置乐观并发控制（`expectedRevision` -> `SessionConflictError`），配合多标签页协调器防止跨标签静默覆盖。
 */

import type { WorkflowDef } from '../../types/conductor';
import type { AiChatMessage, DurableSessionCheckpoint, ProposedChange } from '../../store/aiStore';
import type { RollingSummaryState, SessionNote } from './conversationMemory';
import { loadDraft } from './draftPersistence';

export interface SessionScope {
    /** 宿主命名空间（同一域名下多应用/多租户隔离） */
    namespace?: string;
    /** 关联的流程名称（用于按流程归组与筛选） */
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

/** 提取会话摘要元数据 */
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

function matchesScope(session: ConversationSessionMeta, scope?: SessionScope): boolean {
    if (!scope) return true;
    if (scope.namespace && (session.scope?.namespace ?? 'default') !== scope.namespace) {
        return false;
    }
    if (scope.workflowName && session.scope?.workflowName && session.scope.workflowName !== scope.workflowName) {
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

// ─── 浏览器端 IndexedDB 存储实现（无 5MB 限制，带自动回退） ───────────────────

const DEFAULT_IDB_NAME = 'cmaster_ai_sessions_v1';
const IDB_STORE_NAME = 'sessions';
const MAX_STORED_SESSIONS = 100;

function hasIndexedDB(): boolean {
    try {
        return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
        return false;
    }
}

function openSessionsDb(dbName: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
                const store = db.createObjectStore(IDB_STORE_NAME, { keyPath: 'id' });
                store.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('无法打开浏览器 IndexedDB 会话数据库'));
    });
}

export interface BrowserSessionStorageOptions {
    /** IndexedDB 数据库名（默认 cmaster_ai_sessions_v1） */
    dbName?: string;
    /** 最多保留的历史会话数，超出时自动清理最旧会话（默认 100） */
    maxSessions?: number;
}

/**
 * 创建浏览器端默认会话存储 Provider：
 * - 支持 IndexedDB 时写入 IndexedDB（单库容量充裕，适合长对话与多会话断点）；
 * - 不支持 IndexedDB（如单元测试或隐私受限容器）时自动退回内存实现，保证接口行为完全一致。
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
                const tx = db.transaction(IDB_STORE_NAME, 'readonly');
                const store = tx.objectStore(IDB_STORE_NAME);
                const req = store.getAll();
                req.onsuccess = () => {
                    const rows = (req.result ?? []) as ConversationSession[];
                    const metas = rows
                        .map(toSessionMeta)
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

            const result = await new Promise<{ revision: number; updatedAt: number }>((resolve, reject) => {
                const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
                const store = tx.objectStore(IDB_STORE_NAME);
                const getReq = store.get(session.id);

                getReq.onsuccess = () => {
                    const existing = getReq.result as ConversationSession | undefined;
                    if (
                        existing &&
                        saveOpts?.expectedRevision !== undefined &&
                        existing.revision > saveOpts.expectedRevision
                    ) {
                        tx.abort();
                        reject(new SessionConflictError(existing));
                        return;
                    }
                    const nextRevision = (existing?.revision ?? session.revision ?? 0) + 1;
                    const updatedAt = Date.now();
                    const record: ConversationSession = {
                        ...structuredCloneSafe(session),
                        createdAt: existing?.createdAt ?? session.createdAt ?? updatedAt,
                        updatedAt,
                        revision: nextRevision,
                        ...pickComputedCounts(session),
                    };
                    const putReq = store.put(record);
                    putReq.onsuccess = () => resolve({ revision: nextRevision, updatedAt });
                    putReq.onerror = () => reject(putReq.error ?? new Error('写入会话数据失败，请检查浏览器存储空间'));
                };
                getReq.onerror = () => reject(getReq.error ?? new Error('校验会话版本失败'));
            });

            // 异步清理超出上限的最旧会话，不阻塞当前保存
            void pruneOldSessions(db, maxSessions);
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
                const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
                const req = tx.objectStore(IDB_STORE_NAME).delete(id);
                req.onsuccess = () => resolve();
                req.onerror = () => reject(req.error ?? new Error('删除会话失败'));
            });
        },
    };
}

async function pruneOldSessions(db: IDBDatabase, maxSessions: number): Promise<void> {
    if (maxSessions <= 0) return;
    return new Promise<void>(resolve => {
        try {
            const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
            const store = tx.objectStore(IDB_STORE_NAME);
            const allReq = store.getAll();
            allReq.onsuccess = () => {
                const rows = ((allReq.result ?? []) as ConversationSession[]).sort((a, b) => b.updatedAt - a.updatedAt);
                for (let i = maxSessions; i < rows.length; i++) {
                    store.delete(rows[i].id);
                }
                resolve();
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
): Promise<ConversationSession | null> {
    const migratedId = `migrated_${draftKey}`;
    const existing = await provider.get(migratedId).catch(() => null);
    if (existing) return null;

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
    return { ...session, revision: saved.revision, updatedAt: saved.updatedAt };
}
