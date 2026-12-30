/**
 * IdeStoresContext — per-IDE-instance state & registry isolation
 *
 * Both `<WorkflowIDE>` and `<AiWorkflowIDE>` construct an isolated set of stores
 * (`workflowStore`, `aiStore`, `libraryStore`) and registries (`toolRegistry`,
 * `ruleEngine`, `schemaRegistry`) on mount and provide them via `<IdeStoresProvider>`.
 *
 * Shared canvas/panel components read from `useActiveWorkflowStore` / `useActiveWorkflowStoreApi`
 * (and `useActiveSchemaRegistry` / `useActiveRuleEngine`), which resolve to the enclosing
 * IDE instance's stores when mounted inside an IDE, and gracefully fall back to the
 * module-level default instances when rendered standalone in unit tests or custom hosts.
 */

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useStore } from 'zustand';
import type { UseBoundStore, StoreApi } from 'zustand';
import defaultWorkflowStore, { type WorkflowStoreInstance } from './workflowStore';
import type { TaskDef } from '../types/conductor';
import type { WorkflowStore } from '../types/workflow';
import type { AiStore } from './aiStore';
import type { LibraryStore } from './libraryStore';
import type { ToolRegistry } from '../services/ai/toolRegistry';
import { ruleEngine as defaultRuleEngine, type CustomValidationRule, type RuleEngine } from '../services/ai/ruleEngine';
import { schemaRegistry as defaultSchemaRegistry, type SchemaRegistry } from '../services/ai/schemaRegistry';
import type { LibraryCatalog } from '../library/catalog';
import type { SessionManager } from '../services/ai/sessionManager';

export interface IdeCanvasEventMap {
    edgeAddNode: { id: string; source: string; target: string; edgeData?: Record<string, unknown> };
    miniTaskClick: { task: TaskDef };
    loopAddNodeRequested: { loopId: string; afterRef?: string };
    'workflow-zoom-to-fit': undefined;
    'open-ai-chat': undefined;
}

export interface IdeEventBus {
    emit<K extends keyof IdeCanvasEventMap>(
        type: K,
        ...args: IdeCanvasEventMap[K] extends undefined ? [detail?: undefined] : [detail: IdeCanvasEventMap[K]]
    ): void;
    on<K extends keyof IdeCanvasEventMap>(
        type: K,
        handler: (detail: IdeCanvasEventMap[K]) => void,
    ): () => void;
}

export function createIdeEventBus(): IdeEventBus {
    const listeners = new Map<keyof IdeCanvasEventMap, Set<(detail: unknown) => void>>();
    return {
        emit(type, ...args) {
            const set = listeners.get(type);
            if (!set) return;
            const detail = args[0];
            for (const fn of Array.from(set)) {
                fn(detail);
            }
        },
        on(type, handler) {
            let set = listeners.get(type);
            if (!set) {
                set = new Set();
                listeners.set(type, set);
            }
            const wrapped = handler as (detail: unknown) => void;
            set.add(wrapped);
            return () => {
                set?.delete(wrapped);
            };
        },
    };
}

const defaultIdeEventBus = createIdeEventBus();

export interface IdeStores {
    /** 本实例独立的画布与任务图状态（含独立的 zundo 撤销历史） */
    workflowStore?: WorkflowStoreInstance;
    aiStore: UseBoundStore<StoreApi<AiStore>>;
    libraryStore: UseBoundStore<StoreApi<LibraryStore>>;
    toolRegistry: ToolRegistry;
    /** 本实例独立的自定义校验规则引擎（解决 E27 多实例规则串扰） */
    ruleEngine?: RuleEngine;
    /** 本实例独立的任务 Schema 注册表 */
    schemaRegistry?: SchemaRegistry;
    /** 本实例独立的内部交互事件总线（避免 edgeAddNode / open-ai-chat 等全页广播串扰） */
    eventBus?: IdeEventBus;
    /** 本实例唯一标识（用于同页多实例全局键盘快捷键归属判断） */
    instanceId?: string;
    /** 本实例根 DOM 容器引用（用于判断焦点归属） */
    containerRef?: RefObject<HTMLElement | null>;
    /** 本实例的流程库目录（LibraryProvider 规范化后的单一数据源）；每个实例独立，不是全局单例 */
    libraryCatalog?: LibraryCatalog;
    /** 本实例的会话管理器（支持多会话列表、IndexedDB / 宿主 Provider 存储与多标签页协调） */
    sessionManager?: SessionManager;
    /** 是否挂载了消费 pendingAutoSend 的主对话面板（AiWorkflowIDE 为 true，WorkflowIDE 为 false） */
    hasCommandCenter?: boolean;
}

const IdeStoresContext = createContext<IdeStores | null>(null);

// ─── Multi-instance active keyboard scope registry ───────────────────────────

const mountedContainers = new Map<string, RefObject<HTMLElement | null> | undefined>();
let lastActiveInstanceId: string | null = null;
let instanceSeq = 0;

export function nextIdeInstanceId(prefix = 'cm_ide'): string {
    instanceSeq += 1;
    return `${prefix}_${instanceSeq}`;
}

/** Marks an IDE instance as the most recently interacted instance for global hotkeys. */
export function markIdeInstanceActive(instanceId: string | undefined): void {
    if (instanceId) {
        lastActiveInstanceId = instanceId;
    }
}

/**
 * Determines whether a global (`window`/`document`) keyboard shortcut listener
 * belonging to `instanceId` should handle the current key event:
 * - Single mounted IDE (or standalone test without `instanceId`): always active.
 * - Multiple mounted IDEs:
 *   1. If `document.activeElement` is inside a specific mounted IDE's container, ONLY that IDE is active.
 *   2. Otherwise (e.g. `document.activeElement` is `document.body` after clicking the ReactFlow pane or closing a modal),
 *      ONLY `lastActiveInstanceId` (or the first mounted instance if none interacted yet) is active.
 */
export function isIdeKeyboardScopeActive(
    instanceId?: string,
    containerRef?: RefObject<HTMLElement | null>,
): boolean {
    if (!instanceId || mountedContainers.size <= 1) return true;

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
        const ownEl = containerRef?.current;
        if (ownEl?.contains(activeEl)) return true;
        for (const [id, ref] of mountedContainers.entries()) {
            if (id !== instanceId && ref?.current?.contains(activeEl)) {
                return false;
            }
        }
    }

    if (lastActiveInstanceId && mountedContainers.has(lastActiveInstanceId)) {
        return lastActiveInstanceId === instanceId;
    }

    const firstMounted = mountedContainers.keys().next().value;
    return firstMounted === instanceId;
}

/** Registers a mounted IDE/editor keyboard scope and returns its cleanup function. */
export function registerIdeKeyboardScope(
    instanceId: string,
    containerRef?: RefObject<HTMLElement | null>,
): () => void {
    mountedContainers.set(instanceId, containerRef);
    if (!lastActiveInstanceId || !mountedContainers.has(lastActiveInstanceId)) {
        lastActiveInstanceId = instanceId;
    }
    return () => {
        mountedContainers.delete(instanceId);
        if (lastActiveInstanceId === instanceId) {
            lastActiveInstanceId = mountedContainers.keys().next().value ?? null;
        }
    };
}

export function IdeStoresProvider({ stores, children }: { stores: IdeStores; children: ReactNode }) {
    const { instanceId, containerRef } = stores;
    useEffect(() => {
        if (!instanceId) return;
        return registerIdeKeyboardScope(instanceId, containerRef);
    }, [instanceId, containerRef]);

    return <IdeStoresContext.Provider value={stores}>{children}</IdeStoresContext.Provider>;
}

/** Reads the per-instance stores. Throws if used outside `<IdeStoresProvider>`. */
export function useIdeStores(): IdeStores {
    const ctx = useContext(IdeStoresContext);
    if (!ctx) {
        throw new Error('useIdeStores() must be called within <IdeStoresProvider> — no IdeStoresContext.Provider found above this component.');
    }
    return ctx;
}

/** Non-throwing variant for components that may render both inside an IDE and standalone. */
export function useIdeStoresOptional(): IdeStores | null {
    return useContext(IdeStoresContext);
}

/** Returns the active WorkflowStore bound store API (`.getState()`, `.setState()`, `.temporal`). */
export function useActiveWorkflowStoreApi(): WorkflowStoreInstance {
    return useContext(IdeStoresContext)?.workflowStore ?? defaultWorkflowStore;
}

/** Subscribes to the active instance's WorkflowStore (falls back to default store when standalone). */
export function useActiveWorkflowStore(): WorkflowStore;
export function useActiveWorkflowStore<T>(selector: (state: WorkflowStore) => T): T;
export function useActiveWorkflowStore<T>(selector?: (state: WorkflowStore) => T): T | WorkflowStore {
    const store = useActiveWorkflowStoreApi();
    return useStore(store, (selector ?? ((s: WorkflowStore) => s as unknown as T)) as (state: WorkflowStore) => T);
}

/** Returns the active instance's RuleEngine (falls back to default singleton when standalone). */
export function useActiveRuleEngine(): RuleEngine {
    return useContext(IdeStoresContext)?.ruleEngine ?? defaultRuleEngine;
}

/** Returns the active instance's SchemaRegistry (falls back to default singleton when standalone). */
export function useActiveSchemaRegistry(): SchemaRegistry {
    return useContext(IdeStoresContext)?.schemaRegistry ?? defaultSchemaRegistry;
}

/** Returns the active instance's internal canvas/chat event bus (falls back to default bus when standalone). */
export function useActiveIdeEventBus(): IdeEventBus {
    return useContext(IdeStoresContext)?.eventBus ?? defaultIdeEventBus;
}

/** Returns a stable predicate checking whether this IDE instance owns the current global keyboard shortcut scope. */
export function useIsIdeKeyboardActive(): () => boolean {
    const ctx = useContext(IdeStoresContext);
    const instanceId = ctx?.instanceId;
    const containerRef = ctx?.containerRef;
    return useCallback(
        () => isIdeKeyboardScopeActive(instanceId, containerRef),
        [instanceId, containerRef],
    );
}

/**
 * Keyboard scope hook for components that may mount either inside `<IdeStoresProvider>`
 * or standalone (e.g. `<StepFlowEditor>`). Reuses the enclosing IDE scope when present,
 * or registers `fallbackContainerRef` as its own keyboard scope when standalone.
 */
export function useComponentKeyboardScope(fallbackContainerRef: RefObject<HTMLElement | null>): {
    isKeyboardActive: () => boolean;
    markActive: () => void;
} {
    const ctx = useContext(IdeStoresContext);
    const [standaloneId] = useState(() => nextIdeInstanceId('cm_standalone'));
    const effectiveId = ctx?.instanceId ?? standaloneId;
    const effectiveRef = ctx?.instanceId ? ctx.containerRef : fallbackContainerRef;
    const isStandalone = !ctx?.instanceId;

    useEffect(() => {
        if (!isStandalone) return;
        return registerIdeKeyboardScope(standaloneId, fallbackContainerRef);
    }, [isStandalone, standaloneId, fallbackContainerRef]);

    const isKeyboardActive = useCallback(
        () => isIdeKeyboardScopeActive(effectiveId, effectiveRef),
        [effectiveId, effectiveRef],
    );
    const markActive = useCallback(() => {
        markIdeInstanceActive(effectiveId);
    }, [effectiveId]);

    return { isKeyboardActive, markActive };
}

/**
 * Manages per-IDE `RuleEngine` binding and `validationRules` synchronization without
 * clobbering a host-owned `RuleEngine` attached to an injected `workflowStore`:
 * - If `validationRules` prop is provided (`!== undefined`), it takes precedence while
 *   this IDE is mounted using `ideOwnedEngine` (leaving `hostEngine`'s own rules untouched).
 * - If `validationRules` is `undefined` and `injectedStore` has its own `hostEngine`,
 *   `hostEngine` is used directly without calling `setRules([])` on it.
 * - On unmount (or when `injectedStore` changes), `injectedStore` is restored to `hostEngine`
 *   and revalidated so no IDE-scoped rules leak out.
 */
export function useManagedIdeRuleEngine(params: {
    injectedStore: WorkflowStoreInstance | undefined;
    wfStore: WorkflowStoreInstance;
    ideOwnedEngine: RuleEngine;
    validationRules: CustomValidationRule[] | undefined;
}): RuleEngine {
    const { injectedStore, wfStore, ideOwnedEngine, validationRules } = params;

    const [tracked, setTracked] = useState<{
        store: WorkflowStoreInstance | undefined;
        hostEngine: RuleEngine | undefined;
    }>(() => {
        const currentEngine = injectedStore?.getRuleEngine();
        return {
            store: injectedStore,
            hostEngine: currentEngine === ideOwnedEngine ? undefined : currentEngine,
        };
    });

    let hostEngine = tracked.hostEngine;
    if (tracked.store !== injectedStore) {
        const currentEngine = injectedStore?.getRuleEngine();
        hostEngine = currentEngine === ideOwnedEngine ? undefined : currentEngine;
        setTracked({ store: injectedStore, hostEngine });
    }

    const activeEngine = validationRules !== undefined ? ideOwnedEngine : (hostEngine ?? ideOwnedEngine);

    useEffect(() => {
        if (validationRules !== undefined) {
            ideOwnedEngine.setRules(validationRules);
        } else {
            ideOwnedEngine.setRules([]);
        }
        if (wfStore.getRuleEngine() !== activeEngine) {
            wfStore.setRuleEngine(activeEngine);
        }
        wfStore.getState().revalidateWorkflow();
    }, [wfStore, activeEngine, ideOwnedEngine, validationRules]);

    useEffect(() => {
        if (!injectedStore) return;
        return () => {
            injectedStore.setRuleEngine(hostEngine);
            injectedStore.getState().revalidateWorkflow();
        };
    }, [injectedStore, hostEngine]);

    return activeEngine;
}
