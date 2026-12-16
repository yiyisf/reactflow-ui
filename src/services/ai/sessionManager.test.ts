import { describe, it, expect } from 'vitest';
import { createAiStore } from '../../store/aiStore';
import { createMemorySessionStorageProvider, SessionConflictError, type SessionStorageProvider } from './sessionStorage';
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
    it('cold reopen restores the latest persisted session (messages + memory notes + rollingSummary)', async () => {
        const sharedProvider = createMemorySessionStorageProvider();
        const hub = createInMemoryTabBusHub();

        // 第一次打开浏览器标签：写入对话与记忆并落盘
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

        // 模拟关闭浏览器后重新打开一个新标签（全新 sessionStorage）：自动恢复刚才的会话与全部记忆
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

        // 标签页 A 打开并进行了对话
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

        // 标签页 B 同时新开（全新空白 sessionStorage）：探测到标签 A 存活并占用 sessionIdA，自动开启独立会话 B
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
        expect(storeB.getState().messages).toHaveLength(1); // 仅欢迎语，不混入标签 A 的对话

        // 标签页 C 通过浏览器「复制标签页」从标签 A 复制（携带了标签 A 的 sessionStorage 键！）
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
        // 因为标签 A 仍然存活占用 sessionIdA，复制出的标签 C 自动分叉出独立会话，绝不篡改标签 A！
        expect(sessionIdC).not.toBe(sessionIdA);
        expect(sessionIdC).not.toBe(sessionIdB);

        // 标签 B 独立写入自己的会话，与标签 A 互不覆盖，且两边都能在会话目录中看到彼此
        storeB.getState().addMessage({ role: 'user', content: '标签 B 的风控流程' });
        await mgrB.flushSave();

        expect(storeA.getState().messages.some(m => m.content.includes('标签 B'))).toBe(false);
        expect(mgrA.getSessions().map(s => s.id)).toEqual(expect.arrayContaining([sessionIdA, sessionIdB]));

        // 模拟标签 A 原地刷新（F5）：先卸载旧 mgrA，再用同一个 tabStorageA 重新挂载 -> 恢复自己的 sessionIdA！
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

    it('synchronizes updates and turn locks live when two tabs explicitly view the same session', async () => {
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
        const sharedId = storeA.getState().activeSessionId;
        storeA.getState().addMessage({ role: 'user', content: '初始需求' });
        await mgrA.flushSave();

        const storeB = createAiStore(false);
        const mgrB = new SessionManager({
            aiStore: storeB,
            provider: sharedProvider,
            tabBus: hub.createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 5,
        });
        await mgrB.initialize();
        // 用户在标签 B 中主动点击切换到与标签 A 相同的会话
        await mgrB.switchSession(sharedId);
        expect(storeB.getState().activeSessionId).toBe(sharedId);

        // 标签 A 开始流式生成 -> 标签 B 立即收到 remoteLockedByTab = true
        storeA.getState().setStreaming(true);
        await new Promise(r => setTimeout(r, 10));
        expect(storeB.getState().remoteLockedByTab).toBe(true);

        // 标签 A 完成回复并落盘 -> 标签 B 释放锁并热更新最新消息
        storeA.getState().addMessage({ role: 'assistant', content: '来自标签 A 的新回复' });
        storeA.getState().setStreaming(false);
        await mgrA.flushSave();
        await new Promise(r => setTimeout(r, 15));

        expect(storeB.getState().remoteLockedByTab).toBe(false);
        expect(storeB.getState().messages.some(m => m.content === '来自标签 A 的新回复')).toBe(true);

        mgrA.dispose();
        mgrB.dispose();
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
        // 以过期的 expectedRevision=1 保存时触发乐观并发冲突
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

        // 模拟磁盘满 / 后端故障 Provider：错误显式写入 store.sessionSaveError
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

    it('migrates legacy localStorage draftPersist into SessionStorageProvider on first boot', async () => {
        const draftKey = 'legacy_draft_migration_test';
        saveDraft(draftKey, {
            workflowDef: null,
            messages: [
                { id: 'welcome', role: 'assistant', content: '欢迎', timestamp: 1 },
                { id: 'u1', role: 'user', content: '旧版本保存的草稿需求', timestamp: 2 },
            ],
            pendingProposal: null,
            sessionNotes: [{ id: 'n1', text: '旧草稿的会话记忆', at: 2 }],
            savedAt: 1000,
        });

        const provider = createMemorySessionStorageProvider();
        const store = createAiStore(false);
        const mgr = new SessionManager({
            aiStore: store,
            provider,
            legacyDraftKey: draftKey,
            tabBus: createInMemoryTabBusHub().createBus(),
            tabStorage: createTabStorage(),
            probeTimeoutMs: 0,
        });
        await mgr.initialize();

        expect(store.getState().messages.some(m => m.content === '旧版本保存的草稿需求')).toBe(true);
        expect(store.getState().sessionNotes[0]?.text).toBe('旧草稿的会话记忆');
        clearDraft(draftKey);
        mgr.dispose();
    });
});
