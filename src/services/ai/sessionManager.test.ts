import { describe, it, expect, afterEach, vi } from 'vitest';
import { createAiStore } from '../../store/aiStore';
import { createLibraryStore } from '../../store/libraryStore';
import { ToolRegistry } from './toolRegistry';
import { AgentRunner } from './agentRunner';
import {
    createBrowserSessionStorageProvider,
    createMemorySessionStorageProvider,
    mergeConflictedSession,
    SessionConflictError,
    type ConversationSession,
    type SessionStorageProvider,
} from './sessionStorage';
import { createInMemoryTabBusHub, type TabSessionStorageLike } from './multiTabCoordinator';
import { SessionManager } from './sessionManager';
import { saveDraft, clearDraft } from './draftPersistence';

function createTabStorage(initial?: Record<string, string>): TabSessionStorageLike {
    const map = new Map<string, string>(Object.entries(initial ?? {}));
    return {
        getItem: k => map.get(k) ?? null,
        setItem: (k, v) => { map.set(k, v); },
        removeItem: k => { map.delete(k); },
    };
}

describe('SessionManager & Multi-Tab Session Isolation', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('cold reopen restores the latest persisted session (messages + memory notes + rollingSummary)', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        const store1 = createAiStore(false);
        const tabStorage1 = createTabStorage();
        const mgr1 = new SessionManager({
            aiStore: store1,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: tabStorage1,
            probeTimeoutMs: 5,
            debounceMs: 10,
        });
        await mgr1.initialize();
        const firstSessionId = store1.getState().activeSessionId;

        store1.getState().addMessage({ role: 'user', content: '创建跨境退款审批流程' });
        store1.getState().addMessage({ role: 'assistant', content: '已为你设计跨境退款审批流。' });
        store1.getState().addSessionNote('所有任务引用名加 ref_ 前缀', { key: 'prefix', source: 'user' });
        store1.getState().setRollingSummary({
            summary: '#### 业务目标与范围\n跨境退款审批',
            boundaryMessageId: 'm1',
            updatedAt: Date.now(),
            coveredCount: 2,
        });
        await mgr1.flushSave();
        expect(store1.getState().activeSessionTitle).toContain('创建跨境退款审批流程');
        mgr1.dispose();

        const store2 = createAiStore(false);
        const mgr2 = new SessionManager({
            aiStore: store2,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
        });
        await mgr2.initialize();

        expect(store2.getState().activeSessionId).toBe(firstSessionId);
        expect(store2.getState().messages.some(m => m.content.includes('创建跨境退款审批流程'))).toBe(true);
        expect(store2.getState().sessionNotes[0]?.text).toBe('所有任务引用名加 ref_ 前缀');
        expect(store2.getState().rollingSummary?.summary).toContain('跨境退款审批');
        mgr2.dispose();
    });

    it('multiple browser tabs open simultaneously get independent AI sessions (even when duplicating a tab)', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        const storeA = createAiStore(false);
        const tabStorageA = createTabStorage();
        const mgrA = new SessionManager({
            aiStore: storeA,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: tabStorageA,
            probeTimeoutMs: 5,
        });
        await mgrA.initialize();
        const sessionIdA = storeA.getState().activeSessionId;
        storeA.getState().addMessage({ role: 'user', content: '标签 A 的订单流程' });
        await mgrA.flushSave();

        const storeB = createAiStore(false);
        const mgrB = new SessionManager({
            aiStore: storeB,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 10,
        });
        await mgrB.initialize();
        const sessionIdB = storeB.getState().activeSessionId;
        expect(sessionIdB).not.toBe(sessionIdA);
        expect(storeB.getState().messages).toHaveLength(1);

        const clonedStorageC = createTabStorage({
            'cmaster_tab_active_session:default': sessionIdA,
        });
        const storeC = createAiStore(false);
        const mgrC = new SessionManager({
            aiStore: storeC,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: clonedStorageC,
            probeTimeoutMs: 10,
        });
        await mgrC.initialize();
        const sessionIdC = storeC.getState().activeSessionId;
        expect(sessionIdC).not.toBe(sessionIdA);
        expect(sessionIdC).not.toBe(sessionIdB);

        storeB.getState().addMessage({ role: 'user', content: '标签 B 的风控流程' });
        await mgrB.flushSave();

        expect(storeA.getState().messages.some(m => m.content.includes('标签 B'))).toBe(false);
        expect(mgrA.getSessions().map(s => s.id)).toEqual(expect.arrayContaining([sessionIdA, sessionIdB]));

        mgrA.dispose();
        const storeAReloaded = createAiStore(false);
        const mgrAReloaded = new SessionManager({
            aiStore: storeAReloaded,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: tabStorageA,
            probeTimeoutMs: 10,
        });
        await mgrAReloaded.initialize();
        expect(storeAReloaded.getState().activeSessionId).toBe(sessionIdA);
        expect(storeAReloaded.getState().messages.some(m => m.content.includes('标签 A 的订单流程'))).toBe(true);

        mgrAReloaded.dispose();
        mgrB.dispose();
        mgrC.dispose();
    });

    it('[Review #1] deleting the active session never re-saves or resurrects it locally or in peer tabs', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        const storeA = createAiStore(false);
        const mgrA = new SessionManager({
            aiStore: storeA,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
        });
        await mgrA.initialize();
        const doomedId = storeA.getState().activeSessionId;
        storeA.getState().addMessage({ role: 'user', content: '即将被删除的会话' });
        await mgrA.flushSave();
        expect(await sharedProvider.get(doomedId)).not.toBeNull();

        // 另一标签 B 也正在查看同一个 doomedId
        const storeB = createAiStore(false);
        const mgrB = new SessionManager({
            aiStore: storeB,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
        });
        await mgrB.initialize();
        await mgrB.switchSession(doomedId);
        expect(storeB.getState().activeSessionId).toBe(doomedId);

        // 标签 A 删除当前激活会话 -> 本地切换新会话且远端标签 B 收到通知切换新会话，存储中绝不复活 doomedId
        await mgrA.deleteSession(doomedId);
        await new Promise(r => setTimeout(r, 20));

        expect(await sharedProvider.get(doomedId)).toBeNull();
        expect((await sharedProvider.list()).some(s => s.id === doomedId)).toBe(false);
        expect(storeA.getState().activeSessionId).not.toBe(doomedId);
        expect(storeB.getState().activeSessionId).not.toBe(doomedId);

        mgrA.dispose();
        mgrB.dispose();
    });

    it('[Review #2] survives React StrictMode mount -> dispose -> remount without losing auto-save or cross-tab sync', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        const store = createAiStore(false);
        const mgr = new SessionManager({
            aiStore: store,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
            debounceMs: 10,
        });

        // 模拟 StrictMode：首次挂载立即 cleanup dispose，随即二次挂载 initialize
        const firstInit = mgr.initialize();
        mgr.dispose();
        await firstInit;
        await mgr.initialize();

        const activeId = store.getState().activeSessionId;
        store.getState().addMessage({ role: 'user', content: 'StrictMode 二次挂载后的新消息' });
        // 等待防抖自动落盘生效（验证 store 订阅已重新激活）
        await new Promise(r => setTimeout(r, 35));

        const persisted = await sharedProvider.get(activeId);
        expect(persisted).not.toBeNull();
        expect(persisted?.messages.some(m => m.content.includes('StrictMode 二次挂载'))).toBe(true);
        mgr.dispose();
    });

    it('[Review #3] persist=false stays ephemeral across mounts, while legacyDraftKey restores once without race overwrite', async () => {
        const hub = createInMemoryTabBusHub();
        const store = createAiStore(false);
        const ephemeralMgr = new SessionManager({
            aiStore: store,
            persist: false,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 0,
        });
        await ephemeralMgr.initialize();
        expect(store.getState().messages).toHaveLength(1);
        ephemeralMgr.dispose();

        // 开启 legacyDraftKey（即便 persist=false，即经典 draftPersist 模式）：顺序恢复一次且触发横幅回调，不被空会话覆盖
        const draftKey = 'review3_draft_key';
        saveDraft(draftKey, {
            workflowDef: null,
            messages: [
                { id: 'welcome', role: 'assistant', content: '欢迎', timestamp: 1 },
                { id: 'u1', role: 'user', content: '草稿恢复不竞态', timestamp: 2 },
            ],
            pendingProposal: null,
            sessionNotes: [{ id: 'n1', text: '草稿里的约定', at: 2 }],
            savedAt: 12345,
        });
        let bannerSavedAt: number | null = null;
        const draftStore = createAiStore(false);
        const draftMgr = new SessionManager({
            aiStore: draftStore,
            persist: false,
            legacyDraftKey: draftKey,
            onLegacyDraftRestored: ts => { bannerSavedAt = ts; },
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
        });
        await draftMgr.initialize();

        expect(draftStore.getState().messages.some(m => m.content === '草稿恢复不竞态')).toBe(true);
        expect(draftStore.getState().sessionNotes[0]?.text).toBe('草稿里的约定');
        expect(bannerSavedAt).toBeGreaterThan(0);

        clearDraft(draftKey);
        draftMgr.dispose();
    });

    it('[Review #4 & #7] centralizes turn lock in AgentRunner and auto-releases stale locks on tab close or crash TTL expiry', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        const storeA = createAiStore(false);
        const busA = hub.createBus();
        const mgrA = new SessionManager({
            aiStore: storeA,
            provider: sharedProvider,
            tabBus: busA,
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
            lockLeaseTtlMs: 60,
        });
        await mgrA.initialize();
        const sharedId = storeA.getState().activeSessionId;
        storeA.getState().addMessage({ role: 'user', content: '共享会话起点' });
        await mgrA.flushSave();

        const storeB = createAiStore(false);
        const mgrB = new SessionManager({
            aiStore: storeB,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
            lockLeaseTtlMs: 60,
        });
        await mgrB.initialize();
        await mgrB.switchSession(sharedId);

        // 标签 A 持有生成锁
        const releaseA = await mgrA.acquireTurnLock();
        expect(releaseA).not.toBeNull();
        expect(storeB.getState().remoteLockedByTab).toBe(true);

        // 标签 B 尝试直接调用 AgentRunner.send -> 在入口被集中锁拦截，不污染消息也不调用模型
        let modelCalledInB = false;
        storeB.getState().setConfig({
            apiKey: '',
            transport: {
                type: 'custom',
                stream: async function* () {
                    modelCalledInB = true;
                    yield { type: 'text', content: '不应执行' };
                    yield { type: 'done' };
                },
            },
        });
        const runnerB = new AgentRunner(
            () => ({}),
            {
                aiStore: storeB,
                libraryStore: createLibraryStore(),
                toolRegistry: new ToolRegistry(),
                acquireTurnLock: () => mgrB.acquireTurnLock(),
            },
        );
        const msgCountBefore = storeB.getState().messages.length;
        await runnerB.send('绕过 UI 尝试发送');
        expect(modelCalledInB).toBe(false);
        expect(storeB.getState().messages).toHaveLength(msgCountBefore);

        // 模拟标签 A 浏览器进程崩溃（直接静默断开总线并停止心跳，不发送 turn_lock:false 也不调 dispose）
        releaseA?.();
        // 重新手工注入一条无后续心跳的远端锁消息以模拟崩溃瞬间遗留的锁
        const ghostBus = hub.createBus();
        ghostBus.postMessage({ type: 'turn_lock', tabId: 'crashed_tab_99', sessionId: sharedId, locked: true });
        expect(storeB.getState().remoteLockedByTab).toBe(true);
        ghostBus.close();

        // 等待租约 TTL（60ms）到期 -> 标签 B 自动清理崩溃死锁，恢复可发送状态！
        await new Promise(r => setTimeout(r, 95));
        expect(storeB.getState().remoteLockedByTab).toBe(false);

        await runnerB.send('死锁自愈后正常发送');
        expect(modelCalledInB).toBe(true);

        mgrA.dispose();
        mgrB.dispose();
    });

    it('[Review #11] prevents concurrent duplicate turns within the same tab when send() is called back-to-back before acquireTurnLock resolves', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();
        const store = createAiStore(false);
        const mgr = new SessionManager({
            aiStore: store,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 0,
        });
        await mgr.initialize();

        let modelCallCount = 0;
        store.getState().setConfig({
            apiKey: '',
            transport: {
                type: 'custom',
                stream: async function* () {
                    modelCallCount++;
                    await new Promise(r => setTimeout(r, 25));
                    yield { type: 'text', content: `回复 #${modelCallCount}` };
                    yield { type: 'done' };
                },
            },
        });

        // 模拟真实浏览器 navigator.locks 异步延迟一个宏任务才授予锁
        const delayedAcquire = async () => {
            await new Promise(r => setTimeout(r, 15));
            return mgr.acquireTurnLock();
        };

        const runner = new AgentRunner(
            () => ({}),
            {
                aiStore: store,
                libraryStore: createLibraryStore(),
                toolRegistry: new ToolRegistry(),
                acquireTurnLock: delayedAcquire,
            },
        );

        // 同一事件循环内连续触发两次 send（如双击追问芯片、或排队自动发送与手动发送撞车）
        await Promise.all([
            runner.send('快速双击第一下'),
            runner.send('快速双击第二下'),
        ]);

        const userMessages = store.getState().messages.filter(m => m.role === 'user');
        expect(userMessages).toHaveLength(1);
        expect(userMessages[0].content).toBe('快速双击第一下');
        expect(modelCallCount).toBe(1);
        // 本标签并发拦截不应误触发「另一浏览器标签页正在生成」提示
        expect(store.getState().remoteLockedByTab).toBe(false);

        // 第一轮正常结束后，下一轮依然可以正常发起（锁已被干净释放）
        await runner.send('第一轮结束后的正常第二轮');
        expect(store.getState().messages.filter(m => m.role === 'user')).toHaveLength(2);
        expect(modelCallCount).toBe(2);

        // 直接验证 SessionManager.acquireTurnLock 本身不可重入（防止同标签多调用方复用同一个 release 句柄）
        const [lock1, lock2] = await Promise.all([mgr.acquireTurnLock(), mgr.acquireTurnLock()]);
        expect(lock1).not.toBeNull();
        expect(lock2).toBeNull();
        const lockWhileHeld = await mgr.acquireTurnLock();
        expect(lockWhileHeld).toBeNull();
        expect(store.getState().remoteLockedByTab).toBe(false);
        lock1?.();

        mgr.dispose();
    });

    it('[Review #5] merges local unsaved edits on SessionConflictError and never leaks revision after session switch', async () => {
        const local: ConversationSession = {
            id: 's_merge',
            title: '本地改名标题',
            messages: [
                { id: 'welcome', role: 'assistant', content: '欢迎', timestamp: 1 },
                { id: 'm1', role: 'user', content: '共同消息', timestamp: 10 },
                { id: 'm_local', role: 'user', content: '本地新增提问', timestamp: 30 },
            ],
            sessionNotes: [{ id: 'n_local', text: '本地新固定的记忆', source: 'user', at: 30 }],
            rollingSummary: null,
            pendingProposal: null,
            durableCheckpoint: null,
            messageCount: 2,
            factCount: 1,
            hasSummary: false,
            createdAt: 1,
            updatedAt: 30,
            revision: 1,
        };
        const remote: ConversationSession = {
            ...local,
            title: '远端标题',
            messages: [
                { id: 'welcome', role: 'assistant', content: '欢迎', timestamp: 1 },
                { id: 'm1', role: 'user', content: '共同消息', timestamp: 10 },
                { id: 'm_remote', role: 'assistant', content: '远端新增回复', timestamp: 20 },
            ],
            sessionNotes: [{ id: 'n_remote', text: '远端保存的记忆', source: 'tool', at: 20 }],
            revision: 2,
        };
        const merged = mergeConflictedSession(local, remote, { preferLocalTitle: true });
        expect(merged.title).toBe('本地改名标题');
        expect(merged.messages.map(m => m.id)).toEqual(['welcome', 'm1', 'm_remote', 'm_local']);
        expect(merged.sessionNotes.map(n => n.text)).toEqual(['远端保存的记忆', '本地新固定的记忆']);

        // 验证集成流：两个管理器产生版本冲突时，本地新固定的记忆与远端新消息合并落盘不丢失，且切走会话不串 revision
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();
        const store1 = createAiStore(false);
        const mgr1 = new SessionManager({
            aiStore: store1,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 0,
        });
        await mgr1.initialize();
        const sid = store1.getState().activeSessionId;
        store1.getState().addMessage({ role: 'user', content: '第一轮' });
        await mgr1.flushSave(); // rev = 1

        // 模拟远端直接向 provider 写入 rev = 2（未通过广播同步到 store1）
        const latestOnServer = (await sharedProvider.get(sid))!;
        await sharedProvider.save({
            ...latestOnServer,
            messages: [...latestOnServer.messages, { id: 'remote_m2', role: 'assistant', content: '远端回复', timestamp: Date.now() + 5 }],
        });

        // 本地添加一条记忆并 flushSave（本地仍以为 expectedRevision=1，触发 SessionConflictError 自动无损合并为 rev=3）
        store1.getState().addSessionNote('本地未保存的重要约定', { source: 'user' });
        const ok = await mgr1.flushSave();
        expect(ok).toBe(true);
        expect(store1.getState().sessionRevision).toBe(3);
        expect(store1.getState().sessionNotes.some(n => n.text === '本地未保存的重要约定')).toBe(true);
        expect(store1.getState().messages.some(m => m.id === 'remote_m2')).toBe(true);

        mgr1.dispose();
    });

    it('[Review #6 & #10] IndexedDB provider reads only session_meta on list() and rejects when transaction aborts at commit', async () => {
        // 构造轻量 IndexedDB 桩以验证：1) list() 只访问 session_meta 不调 sessions.getAll()；2) tx.onabort 拒绝 Promise
        let simulateQuotaAbortOnPut = false;
        let fullSessionsGetAllCalls = 0;
        const storesData: Record<string, Map<string, unknown>> = {
            sessions: new Map(),
            session_meta: new Map(),
        };

        const fakeDb = {
            objectStoreNames: {
                contains: (name: string) => name in storesData,
            },
            transaction: (names: string | string[], _mode: string) => {
                const storeList = Array.isArray(names) ? names : [names];
                const tx: {
                    error: Error | null;
                    oncomplete: (() => void) | null;
                    onabort: (() => void) | null;
                    onerror: (() => void) | null;
                    abort: () => void;
                    objectStore: (name: string) => unknown;
                } = {
                    error: null,
                    oncomplete: null,
                    onabort: null,
                    onerror: null,
                    abort() {
                        queueMicrotask(() => tx.onabort?.());
                    },
                    objectStore(name: string) {
                        if (!storeList.includes(name)) throw new Error(`store ${name} not in tx`);
                        const map = storesData[name];
                        return {
                            getAll() {
                                if (name === 'sessions') fullSessionsGetAllCalls++;
                                const req: { result: unknown[]; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                                    result: Array.from(map.values()),
                                    onsuccess: null,
                                    onerror: null,
                                };
                                queueMicrotask(() => req.onsuccess?.());
                                return req;
                            },
                            get(id: string) {
                                const req: { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                                    result: map.get(id),
                                    onsuccess: null,
                                    onerror: null,
                                };
                                queueMicrotask(() => req.onsuccess?.());
                                return req;
                            },
                            put(val: { id: string }) {
                                const req: { onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                                    onsuccess: null,
                                    onerror: null,
                                };
                                queueMicrotask(() => {
                                    if (simulateQuotaAbortOnPut) {
                                        // 模拟 put 请求先成功，但事务提交阶段因配额超限触发 tx.onabort
                                        req.onsuccess?.();
                                        tx.error = new Error('QuotaExceededError: 磁盘配额不足');
                                        tx.onabort?.();
                                        return;
                                    }
                                    map.set(val.id, val);
                                    req.onsuccess?.();
                                    // 同一轮微任务末尾提交事务（仅触发一次）
                                    if (name === 'session_meta') {
                                        queueMicrotask(() => tx.oncomplete?.());
                                    }
                                });
                                return req;
                            },
                            delete(id: string) {
                                map.delete(id);
                                if (name === 'session_meta') {
                                    queueMicrotask(() => tx.oncomplete?.());
                                }
                                return {};
                            },
                        };
                    },
                };
                return tx;
            },
        };

        vi.stubGlobal('indexedDB', {
            open: () => {
                const req: { result: unknown; onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                    result: fakeDb,
                    onupgradeneeded: null,
                    onsuccess: null,
                    onerror: null,
                };
                queueMicrotask(() => req.onsuccess?.());
                return req;
            },
        });

        const idbProvider = createBrowserSessionStorageProvider({ dbName: 'test_idb_v2' });
        const sample: ConversationSession = {
            id: 'idb_1',
            title: '元数据分离测试',
            messages: [{ id: 'u1', role: 'user', content: '长对话内容'.repeat(200), timestamp: 1 }],
            sessionNotes: [],
            rollingSummary: null,
            pendingProposal: null,
            durableCheckpoint: null,
            messageCount: 1,
            factCount: 0,
            hasSummary: false,
            createdAt: 1,
            updatedAt: 1,
            revision: 0,
        };

        const saved = await idbProvider.save(sample);
        expect(saved.revision).toBe(1);

        const listed = await idbProvider.list();
        expect(listed).toHaveLength(1);
        expect(listed[0].title).toBe('元数据分离测试');
        // 关键性能断言：list() 完全没有读取全量 sessions 表！
        expect(fullSessionsGetAllCalls).toBe(0);

        // 模拟事务在提交阶段 abort（QuotaExceededError）：save() 必须 reject 而非误判成功！
        simulateQuotaAbortOnPut = true;
        await expect(idbProvider.save({ ...sample, revision: 1 })).rejects.toThrow('QuotaExceededError');
    });

    it('[Review #9] keeps all workflows visible in SessionManager.getSessions() while tagging each session with its workflowName', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        const store = createAiStore(false);
        const mgr = new SessionManager({
            aiStore: store,
            provider: sharedProvider,
            namespace: 'tenant_a',
            workflowName: 'order_flow',
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 0,
        });
        await mgr.initialize();
        store.getState().addMessage({ role: 'user', content: '订单流程会话' });
        await mgr.flushSave();

        // 切换画布到 payment_flow 并新建第二个会话
        mgr.updateScope({ namespace: 'tenant_a', workflowName: 'payment_flow' });
        await mgr.createNewSession();
        store.getState().addMessage({ role: 'user', content: '支付流程会话' });
        await mgr.flushSave();

        // 存储查询层只按 tenant_a 隔离，因此会话列表同时包含 order_flow 与 payment_flow，供前端开关自由过滤
        const allInTenant = mgr.getSessions();
        expect(allInTenant).toHaveLength(2);
        expect(allInTenant.map(s => s.scope?.workflowName).sort()).toEqual(['order_flow', 'payment_flow']);

        mgr.dispose();
    });

    it('surfaces storage write failures explicitly in sessionSaveError instead of swallowing them, and enforces optimistic revisions', async () => {
        const mem = createMemorySessionStorageProvider();
        await mem.save({
            id: 's1',
            title: '测试并发',
            messages: [],
            sessionNotes: [],
            rollingSummary: null,
            pendingProposal: null,
            durableCheckpoint: null,
            messageCount: 0,
            factCount: 0,
            hasSummary: false,
            createdAt: 1,
            updatedAt: 1,
            revision: 0,
        });
        await mem.save({
            id: 's1',
            title: '测试并发 v2',
            messages: [],
            sessionNotes: [],
            rollingSummary: null,
            pendingProposal: null,
            durableCheckpoint: null,
            messageCount: 0,
            factCount: 0,
            hasSummary: false,
            createdAt: 1,
            updatedAt: 2,
            revision: 1,
        });
        await expect(
            mem.save(
                {
                    id: 's1',
                    title: '过期写入',
                    messages: [],
                    sessionNotes: [],
                    rollingSummary: null,
                    pendingProposal: null,
                    durableCheckpoint: null,
                    messageCount: 0,
                    factCount: 0,
                    hasSummary: false,
                    createdAt: 1,
                    updatedAt: 3,
                    revision: 1,
                },
                { expectedRevision: 1 },
            ),
        ).rejects.toBeInstanceOf(SessionConflictError);

        const brokenProvider: SessionStorageProvider = {
            async list() { return []; },
            async get() { return null; },
            async save() { throw new Error('浏览器存储配额已满'); },
            async remove() {},
        };
        const store = createAiStore(false);
        const mgr = new SessionManager({
            aiStore: store,
            provider: brokenProvider,
            tabBus: createInMemoryTabBusHub().createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 0,
        });
        await mgr.initialize();
        store.getState().addMessage({ role: 'user', content: '触发保存' });
        const ok = await mgr.flushSave();
        expect(ok).toBe(false);
        expect(store.getState().sessionSaveError).toContain('浏览器存储配额已满');
        mgr.dispose();
    });
});
