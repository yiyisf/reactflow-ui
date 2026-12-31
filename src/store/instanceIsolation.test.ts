import React from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, beforeEach } from 'vitest';
import { createAiStore } from './aiStore';
import { createLibraryStore } from './libraryStore';
import { createWorkflowStore } from './workflowStore';
import { subscribeStepAdded, subscribeSandboxRun } from './sandboxRunObserver';
import {
    createIdeEventBus,
    IdeStoresProvider,
    useActiveWorkflowStore,
    useActiveWorkflowStoreApi,
    useActiveRuleEngine,
    useActiveSchemaRegistry,
    useActiveIdeEventBus,
    registerIdeKeyboardScope,
    markIdeInstanceActive,
    isIdeKeyboardScopeActive,
    nextIdeInstanceId,
} from './ideStoresContext';
import { WorkflowIDE, type WorkflowIDERef } from '../WorkflowIDE';
import { ToolRegistry } from '../services/ai/toolRegistry';
import { RuleEngine, ruleEngine as globalRuleEngine } from '../services/ai/ruleEngine';
import { SchemaRegistry, schemaRegistry as globalSchemaRegistry } from '../services/ai/schemaRegistry';
import { getCompletionItems, inferTaskOutputSchema } from '../services/wlsp/workflowLsp';
import type { WorkflowDef } from '../types/conductor';

interface MinimalElement {
    nodeType: number;
    nodeName: string;
    tagName: string;
    namespaceURI: string;
    className?: string;
    style: Record<string, unknown>;
    dataset: Record<string, string>;
    children: MinimalElement[];
    childNodes: Array<MinimalElement | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown }>;
    parentNode: MinimalElement | null;
    ownerDocument: unknown;
    appendChild: <T extends MinimalElement | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown; parentNode?: unknown }>(child: T) => T;
    removeChild: <T extends MinimalElement | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown; parentNode?: unknown }>(child: T) => T;
    insertBefore: <T extends MinimalElement | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown; parentNode?: unknown }>(child: T, before: unknown) => T;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    addEventListener: () => void;
    removeEventListener: () => void;
    scrollIntoView: () => void;
    focus: () => void;
    contains: (node: unknown) => boolean;
}

function hasClassInSubtree(node: MinimalElement, cls: string): boolean {
    const classes = String(node.className ?? '').split(/\s+/);
    if (classes.includes(cls)) return true;
    return node.children.some((child) => hasClassInSubtree(child, cls));
}

/**
 * Minimal zero-dependency DOM shim allowing `react-dom/client` `createRoot` + `React.act`
 * to run real `useEffect` mount, prop-update, and unmount lifecycles inside Node Vitest.
 */
function withActDom(fn: (env: {
    createContainer: () => MinimalElement;
    dispatchWindowEvent: (type: string) => void;
}) => void): void {
    const g = globalThis as Record<string, unknown>;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;
    const prevDoc = g.document;
    const prevWin = g.window;

    const winListeners = new Map<string, Set<(evt: unknown) => void>>();
    const makeEl = (tag = 'div', ownerDoc: unknown = null): MinimalElement => {
        const el: MinimalElement = {
            nodeType: 1,
            nodeName: tag.toUpperCase(),
            tagName: tag.toUpperCase(),
            namespaceURI: 'http://www.w3.org/1999/xhtml',
            style: {},
            dataset: {},
            children: [],
            childNodes: [],
            parentNode: null,
            ownerDocument: ownerDoc,
            appendChild(child) {
                (child as { parentNode: unknown }).parentNode = el;
                el.childNodes.push(child as MinimalElement);
                if (child.nodeType === 1) el.children.push(child as MinimalElement);
                return child;
            },
            removeChild(child) {
                (child as { parentNode: unknown }).parentNode = null;
                el.childNodes = el.childNodes.filter((x) => x !== child);
                el.children = el.children.filter((x) => x !== child);
                return child;
            },
            insertBefore(child, before) {
                (child as { parentNode: unknown }).parentNode = el;
                const idx = el.childNodes.indexOf(before as MinimalElement);
                if (idx >= 0) el.childNodes.splice(idx, 0, child as MinimalElement);
                else el.childNodes.push(child as MinimalElement);
                if (child.nodeType === 1) {
                    const cIdx = el.children.indexOf(before as MinimalElement);
                    if (cIdx >= 0) el.children.splice(cIdx, 0, child as MinimalElement);
                    else el.children.push(child as MinimalElement);
                }
                return child;
            },
            setAttribute(k, v) {
                if (k === 'class') el.className = v;
                (el as unknown as Record<string, unknown>)[k] = v;
            },
            removeAttribute(k) {
                if (k === 'class') el.className = '';
                delete (el as unknown as Record<string, unknown>)[k];
            },
            addEventListener() {},
            removeEventListener() {},
            scrollIntoView() {},
            focus() {},
            contains(target) {
                if (target === el) return true;
                return el.children.some((c) => c.contains(target));
            },
        };
        return el;
    };

    const win: Record<string, unknown> = {
        HTMLIFrameElement: class {},
        HTMLElement: class {},
        addEventListener(type: string, cb: (evt: unknown) => void) {
            let set = winListeners.get(type);
            if (!set) {
                set = new Set();
                winListeners.set(type, set);
            }
            set.add(cb);
        },
        removeEventListener(type: string, cb: (evt: unknown) => void) {
            winListeners.get(type)?.delete(cb);
        },
        dispatchEvent(evt: { type: string }) {
            for (const cb of Array.from(winListeners.get(evt.type) ?? [])) {
                cb(evt);
            }
            return true;
        },
    };

    const doc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: win,
        documentElement: makeEl('html'),
        body: makeEl('body'),
        activeElement: null,
        createElement(tag: string) {
            return makeEl(tag, doc);
        },
        createElementNS(_ns: string, tag: string) {
            return makeEl(tag, doc);
        },
        createTextNode(text: string) {
            return { nodeType: 3, nodeValue: text, data: text, ownerDocument: doc };
        },
        createComment(text: string) {
            return { nodeType: 8, nodeValue: text, data: text, ownerDocument: doc };
        },
        addEventListener() {},
        removeEventListener() {},
    };
    (doc.documentElement as MinimalElement).ownerDocument = doc;
    (doc.body as MinimalElement).ownerDocument = doc;
    win.document = doc;

    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = win;

    try {
        fn({
            createContainer: () => {
                const c = makeEl('div', doc);
                (doc.body as MinimalElement).appendChild(c);
                return c;
            },
            dispatchWindowEvent: (type: string) => {
                (win.dispatchEvent as (e: { type: string }) => boolean)({ type });
            },
        });
    } finally {
        g.IS_REACT_ACT_ENVIRONMENT = prevAct;
        g.document = prevDoc;
        g.window = prevWin;
    }
}

const makeFlow = (name: string, taskRef: string): WorkflowDef => ({
    name,
    version: 1,
    schemaVersion: 2,
    tasks: [
        {
            name: taskRef,
            taskReferenceName: taskRef,
            type: 'SIMPLE',
            inputParameters: {},
        },
    ],
});

describe('createAiStore instance isolation', () => {
    it('two instances start with independent, non-shared message lists', () => {
        const a = createAiStore(false);
        const b = createAiStore(false);

        a.getState().addMessage({ role: 'user', content: 'only in A' });

        expect(a.getState().messages.some(m => m.content === 'only in A')).toBe(true);
        expect(b.getState().messages.some(m => m.content === 'only in A')).toBe(false);
    });

    it('a pending proposal in one instance is invisible to another and snapshots its own baselineHash', () => {
        const wfA = createWorkflowStore({ persistKey: false });
        const wfB = createWorkflowStore({ persistKey: false });
        wfA.getState().setWorkflow(makeFlow('flow_a', 'task_a'));
        wfB.getState().setWorkflow(makeFlow('flow_b', 'task_b'));

        const a = createAiStore(false, { getBaselineDef: () => wfA.getState().workflowDef });
        const b = createAiStore(false, { getBaselineDef: () => wfB.getState().workflowDef });

        a.getState().setProposal({
            proposedDef: makeFlow('flow_a_v2', 'task_a'),
            diff: { added: [], modified: [], removed: [], propsChanged: true },
            messageId: 'm1',
        });

        expect(a.getState().pendingProposal?.proposedDef.name).toBe('flow_a_v2');
        expect(a.getState().pendingProposal?.baselineHash).toBe(JSON.stringify(wfA.getState().workflowDef));
        expect(b.getState().pendingProposal).toBeNull();
    });

    it('config changes in one instance do not leak into another', () => {
        const a = createAiStore(false);
        const b = createAiStore(false);

        a.getState().setConfig({ apiKey: 'sk-instance-a' });

        expect(a.getState().config.apiKey).toBe('sk-instance-a');
        expect(b.getState().config.apiKey).toBe('');
    });
});

describe('createLibraryStore & ToolRegistry instance isolation', () => {
    it('two library stores hold independent library catalogs', () => {
        const a = createLibraryStore();
        const b = createLibraryStore();

        a.getState().setLibrary([{ workflowName: 'a_only', workflowLevel: 'L1', version: '1', description: '', tags: [] }]);

        expect(a.getState().items).toHaveLength(1);
        expect(b.getState().items).toHaveLength(0);
    });

    it('two tool registries hold independent custom tool sets', () => {
        const a = new ToolRegistry();
        const b = new ToolRegistry();

        a.setTools([{
            definition: { type: 'function', function: { name: 'only_in_a', description: '', parameters: {} } },
            execute: async () => 'ok',
        }]);

        expect(a.has('only_in_a')).toBe(true);
        expect(b.has('only_in_a')).toBe(false);
    });
});

describe('createWorkflowStore instance isolation', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('isolates workflowDef, nodes, selection, clipboard, and zundo temporal undo/redo stacks', () => {
        const storeA = createWorkflowStore({ persistKey: false });
        const storeB = createWorkflowStore({ persistKey: false });

        storeA.getState().setWorkflow(makeFlow('flow_a', 'step_a1'));
        storeB.getState().setWorkflow(makeFlow('flow_b', 'step_b1'));
        storeA.temporal.getState().clear();
        storeB.temporal.getState().clear();

        // Mutate storeA: select task, copy task, and update workflow description
        const taskA1 = storeA.getState().taskMap['step_a1'];
        storeA.getState().selectTaskAction(taskA1, true);
        storeA.getState().copyTask(taskA1);
        storeA.getState().updateWorkflowProperties({ description: 'edited in A' });

        expect(storeA.getState().workflowDef?.description).toBe('edited in A');
        expect(storeA.getState().selectedTask?.taskReferenceName).toBe('step_a1');
        expect(storeA.getState().copiedTask?.taskReferenceName).toBe('step_a1');

        // storeB must remain completely untouched
        expect(storeB.getState().workflowDef?.name).toBe('flow_b');
        expect(storeB.getState().workflowDef?.description).toBeUndefined();
        expect(storeB.getState().selectedTask).toBeNull();
        expect(storeB.getState().copiedTask).toBeNull();
        expect(storeB.temporal.getState().pastStates).toHaveLength(0);

        // Undo on storeA reverts storeA without touching storeB
        expect(storeA.temporal.getState().pastStates.length).toBeGreaterThan(0);
        storeA.temporal.getState().undo();
        expect(storeA.getState().workflowDef?.description).toBeUndefined();
        expect(storeB.getState().workflowDef?.name).toBe('flow_b');
    });

    it('persistKey: false writes zero keys to localStorage while default and custom persistKey behave as documented', () => {
        const ephemeral = createWorkflowStore({ persistKey: false });
        ephemeral.getState().setTheme('light');
        expect(localStorage.length).toBe(0);
        expect(localStorage.getItem('conductor-ui-prefs')).toBeNull();

        const defaultPersisted = createWorkflowStore();
        defaultPersisted.getState().setTheme('light');
        expect(localStorage.getItem('conductor-ui-prefs')).toContain('"theme":"light"');

        const persistedA = createWorkflowStore({ persistKey: 'prefs-ide-a' });
        const persistedB = createWorkflowStore({ persistKey: 'prefs-ide-b' });
        persistedA.getState().setTheme('light');
        persistedB.getState().setTheme('dark');

        expect(localStorage.getItem('prefs-ide-a')).toContain('"theme":"light"');
        expect(localStorage.getItem('prefs-ide-b')).toContain('"theme":"dark"');
    });

    it('scopes sandboxRunObserver telemetry events per workflowStore instance', async () => {
        const storeA = createWorkflowStore({ persistKey: false });
        const storeB = createWorkflowStore({ persistKey: false });
        storeA.getState().setWorkflow(makeFlow('flow_a', 'step_a1'));
        storeB.getState().setWorkflow(makeFlow('flow_b', 'step_b1'));

        const eventsA: string[] = [];
        const eventsB: string[] = [];
        const offAddA = subscribeStepAdded((src) => eventsA.push(`add:${src}`), storeA);
        const offRunA = subscribeSandboxRun((res) => eventsA.push(`run:${res}`), storeA);
        const offAddB = subscribeStepAdded((src) => eventsB.push(`add:${src}`), storeB);
        const offRunB = subscribeSandboxRun((res) => eventsB.push(`run:${res}`), storeB);

        try {
            storeA.getState().addNode(
                { data: { label: 'New', taskName: 'step_a2', taskReferenceName: 'step_a2', taskType: 'SIMPLE' } },
                'step_a1',
                '',
                'edge-a1-a2',
                {},
            );
            await storeA.getState().runLocalSandboxDryRun();

            expect(eventsA).toEqual(['add:builtin', 'run:COMPLETED']);
            expect(eventsB).toEqual([]);
        } finally {
            offAddA();
            offRunA();
            offAddB();
            offRunB();
        }
    });
});

describe('RuleEngine & SchemaRegistry per-instance isolation (E27)', () => {
    it('isolates custom validation rules between stores and keeps globalRuleEngine clean', () => {
        const engineA = new RuleEngine();
        const engineB = new RuleEngine();
        engineA.setRules([
            {
                id: 'forbid-simple-in-a',
                description: 'Instance A forbids SIMPLE tasks',
                level: 'error',
                validate: (def) =>
                    def.tasks
                        .filter((t) => t.type === 'SIMPLE')
                        .map((t) => ({ type: 'TASK', ref: t.taskReferenceName, message: 'A 禁止 SIMPLE 任务' })),
            },
        ]);

        const storeA = createWorkflowStore({ persistKey: false, ruleEngine: engineA });
        const storeB = createWorkflowStore({ persistKey: false, ruleEngine: engineB });

        storeA.getState().setWorkflow(makeFlow('flow_a', 'simple_1'));
        storeB.getState().setWorkflow(makeFlow('flow_b', 'simple_1'));

        expect(storeA.getState().validationResults.errors.some((e) => e.message === 'A 禁止 SIMPLE 任务')).toBe(true);
        expect(storeB.getState().validationResults.errors).toHaveLength(0);
        expect(globalRuleEngine.hasRules()).toBe(false);

        // Updating rules dynamically and calling revalidateWorkflow updates storeA immediately
        engineA.setRules([]);
        storeA.getState().revalidateWorkflow();
        expect(storeA.getState().validationResults.errors).toHaveLength(0);
    });

    it('binds validationRules onto a bare injected workflowStore and cleans up on unmount (with real useEffects)', () => {
        withActDom(({ createContainer }) => {
            const injectedStore = createWorkflowStore({ persistKey: false });
            const otherStore = createWorkflowStore({ persistKey: false });
            injectedStore.getState().setWorkflow(makeFlow('injected_flow', 'step_1'));
            otherStore.getState().setWorkflow(makeFlow('other_flow', 'step_1'));
            expect(injectedStore.getRuleEngine()).toBeUndefined();

            const root = createRoot(createContainer() as unknown as Element);
            React.act(() => {
                root.render(
                    React.createElement(WorkflowIDE, {
                        uiMode: 'business',
                        workflowStore: injectedStore,
                        validationRules: [
                            {
                                id: 'require-owner-email',
                                level: 'error',
                                description: '必须填写公司邮箱 ownerEmail',
                                validate: (def) =>
                                    def.ownerEmail?.endsWith('@company.com')
                                        ? []
                                        : [{ type: 'GLOBAL', ref: '', message: 'ownerEmail 必须为公司邮箱' }],
                            },
                        ],
                    }),
                );
            });

            expect(injectedStore.getRuleEngine()).toBeDefined();
            expect(
                injectedStore.getState().validationResults.errors.some((e) => e.message === 'ownerEmail 必须为公司邮箱'),
            ).toBe(true);
            expect(otherStore.getState().validationResults.errors).toHaveLength(0);
            expect(globalRuleEngine.hasRules()).toBe(false);

            // Unmounting restores injectedStore back to undefined ruleEngine and revalidates
            React.act(() => {
                root.unmount();
            });
            expect(injectedStore.getRuleEngine()).toBeUndefined();
            expect(injectedStore.getState().validationResults.errors).toHaveLength(0);
        });
    });

    it('preserves host-owned RuleEngine rules when validationRules is omitted, overrides non-destructively when passed, and restores on unmount', () => {
        withActDom(({ createContainer }) => {
            const hostEngine = new RuleEngine();
            hostEngine.setRules([
                {
                    id: 'host-rule',
                    level: 'error',
                    description: '宿主自有规则',
                    validate: () => [{ type: 'GLOBAL', ref: '', message: '命中宿主自有规则' }],
                },
            ]);
            const storeWithHostEngine = createWorkflowStore({ persistKey: false, ruleEngine: hostEngine });
            storeWithHostEngine.getState().setWorkflow(makeFlow('host_flow', 'step_1'));
            expect(storeWithHostEngine.getState().validationResults.errors.map((e) => e.message)).toContain('命中宿主自有规则');

            const root = createRoot(createContainer() as unknown as Element);

            // 1. Mount WITHOUT validationRules prop: mount effects MUST NOT wipe hostEngine's rules
            React.act(() => {
                root.render(
                    React.createElement(WorkflowIDE, {
                        uiMode: 'business',
                        workflowStore: storeWithHostEngine,
                    }),
                );
            });
            expect(hostEngine.getRules()).toHaveLength(1);
            expect(storeWithHostEngine.getRuleEngine()).toBe(hostEngine);
            expect(storeWithHostEngine.getState().validationResults.errors.map((e) => e.message)).toContain('命中宿主自有规则');

            // 2. Re-render WITH explicit validationRules prop: IDE prop takes precedence WITHOUT mutating hostEngine
            React.act(() => {
                root.render(
                    React.createElement(WorkflowIDE, {
                        uiMode: 'business',
                        workflowStore: storeWithHostEngine,
                        validationRules: [
                            {
                                id: 'ide-override-rule',
                                level: 'error',
                                description: '组件覆盖规则',
                                validate: () => [{ type: 'GLOBAL' as const, ref: '', message: '命中组件覆盖规则' }],
                            },
                        ],
                    }),
                );
            });
            expect(hostEngine.getRules().map((r) => r.id)).toEqual(['host-rule']);
            expect(storeWithHostEngine.getState().validationResults.errors.map((e) => e.message)).toEqual(['命中组件覆盖规则']);

            // 3. Unmount: store restores hostEngine with its original rules intact (no IDE rules leaked)
            React.act(() => {
                root.unmount();
            });
            expect(storeWithHostEngine.getRuleEngine()).toBe(hostEngine);
            expect(hostEngine.getRules().map((r) => r.id)).toEqual(['host-rule']);
            expect(storeWithHostEngine.getState().validationResults.errors.map((e) => e.message)).toEqual(['命中宿主自有规则']);
        });
    });

    it('supports both ref.openAiChat() per-instance and deprecated window open-ai-chat scoped to the active instance', () => {
        withActDom(({ createContainer, dispatchWindowEvent }) => {
            const boxA = createContainer();
            const boxB = createContainer();
            const refA = React.createRef<WorkflowIDERef>();
            const refB = React.createRef<WorkflowIDERef>();
            const rootA = createRoot(boxA as unknown as Element);
            const rootB = createRoot(boxB as unknown as Element);

            React.act(() => {
                rootA.render(React.createElement(WorkflowIDE, { ref: refA, uiMode: 'business', prefsStorageKey: false }));
                rootB.render(React.createElement(WorkflowIDE, { ref: refB, uiMode: 'business', prefsStorageKey: false }));
            });
            try {
                // Initially both AIChatPanels are collapsed (no .ai-messages rendered)
                expect(hasClassInSubtree(boxA, 'ai-messages')).toBe(false);
                expect(hasClassInSubtree(boxB, 'ai-messages')).toBe(false);

                // Legacy window CustomEvent('open-ai-chat') opens ONLY the active instance (initially A, mounted first)
                React.act(() => {
                    dispatchWindowEvent('open-ai-chat');
                });
                expect(hasClassInSubtree(boxA, 'ai-messages')).toBe(true);
                expect(hasClassInSubtree(boxB, 'ai-messages')).toBe(false);

                // Imperative refB.current.openAiChat() directly opens B regardless of focus
                React.act(() => {
                    refB.current?.openAiChat();
                });
                expect(hasClassInSubtree(boxB, 'ai-messages')).toBe(true);
            } finally {
                React.act(() => {
                    rootA.unmount();
                    rootB.unmount();
                });
            }
        });
    });

    it('isolates custom TaskSchemas in W-LSP schema inference and completions', () => {
        const regA = new SchemaRegistry();
        const regB = new SchemaRegistry();
        regA.setSchemas([
            {
                taskName: 'fetch_order',
                taskType: 'SIMPLE',
                outputSchema: {
                    orderId: 'string',
                    amountCents: 'number',
                },
            },
        ]);

        const flow: WorkflowDef = {
            name: 'order_flow',
            version: 1,
            schemaVersion: 2,
            tasks: [
                { name: 'fetch_order', taskReferenceName: 'fetch_order_ref', type: 'SIMPLE', inputParameters: {} },
                { name: 'notify', taskReferenceName: 'notify_ref', type: 'SIMPLE', inputParameters: {} },
            ],
        };

        const fieldsA = inferTaskOutputSchema(flow.tasks[0], null, { schemaRegistry: regA });
        const fieldsB = inferTaskOutputSchema(flow.tasks[0], null, { schemaRegistry: regB });
        expect(fieldsA.some((f) => f.path === 'orderId')).toBe(true);
        expect(fieldsB.some((f) => f.path === 'orderId')).toBe(false);

        const completionsA = getCompletionItems(flow, 'notify_ref', null, null, { schemaRegistry: regA });
        const completionsB = getCompletionItems(flow, 'notify_ref', null, null, { schemaRegistry: regB });
        expect(completionsA.some((c) => c.value.includes('orderId'))).toBe(true);
        expect(completionsB.some((c) => c.value.includes('orderId'))).toBe(false);
        expect(globalSchemaRegistry.hasSchemas()).toBe(false);
    });
});

describe('Multi-instance keyboard scope, IdeEventBus & IdeStoresProvider context isolation', () => {
    it('isolates canvas and chat events (edgeAddNode, miniTaskClick, loopAddNodeRequested, open-ai-chat) per IdeEventBus', () => {
        const busA = createIdeEventBus();
        const busB = createIdeEventBus();
        const receivedA: string[] = [];
        const receivedB: string[] = [];

        busA.on('edgeAddNode', (d) => receivedA.push(`edge:${d.source}->${d.target}`));
        busA.on('loopAddNodeRequested', (d) => receivedA.push(`loop:${d.loopId}`));
        busA.on('miniTaskClick', (d) => receivedA.push(`mini:${d.task.taskReferenceName}`));
        busA.on('open-ai-chat', () => receivedA.push('chat'));

        busB.on('edgeAddNode', (d) => receivedB.push(`edge:${d.source}->${d.target}`));
        busB.on('loopAddNodeRequested', (d) => receivedB.push(`loop:${d.loopId}`));
        busB.on('miniTaskClick', (d) => receivedB.push(`mini:${d.task.taskReferenceName}`));
        busB.on('open-ai-chat', () => receivedB.push('chat'));

        // Verify sibling <IdeStoresProvider> subtrees resolve their own isolated eventBus
        function BusProbe({ tag, expected }: { tag: 'A' | 'B'; expected: ReturnType<typeof useActiveIdeEventBus> }) {
            const bus = useActiveIdeEventBus();
            return React.createElement('span', null, `${tag}:${String(bus === expected)}`);
        }
        const busMarkup = renderToStaticMarkup(
            React.createElement(
                'div',
                null,
                React.createElement(IdeStoresProvider, {
                    stores: {
                        aiStore: createAiStore(false),
                        libraryStore: createLibraryStore(),
                        toolRegistry: new ToolRegistry(),
                        eventBus: busA,
                    },
                    children: React.createElement(BusProbe, { tag: 'A', expected: busA }),
                }),
                React.createElement(IdeStoresProvider, {
                    stores: {
                        aiStore: createAiStore(false),
                        libraryStore: createLibraryStore(),
                        toolRegistry: new ToolRegistry(),
                        eventBus: busB,
                    },
                    children: React.createElement(BusProbe, { tag: 'B', expected: busB }),
                }),
            ),
        );
        expect(busMarkup).toContain('A:true');
        expect(busMarkup).toContain('B:true');

        // Emitting on instance A's bus never leaks to instance B
        busA.emit('edgeAddNode', { id: 'e1', source: 'step_a1', target: 'end', edgeData: { isWorkflowStart: true } });
        busA.emit('loopAddNodeRequested', { loopId: 'loop_a' });
        busA.emit('miniTaskClick', { task: { name: 't', taskReferenceName: 'mini_a', type: 'SIMPLE' } });
        busA.emit('open-ai-chat');

        expect(receivedA).toEqual(['edge:step_a1->end', 'loop:loop_a', 'mini:mini_a', 'chat']);
        expect(receivedB).toEqual([]);
    });

    it('routes global keyboard shortcut scope strictly to the focused or last-interacted IDE instance', () => {
        const idA = nextIdeInstanceId('test_ide');
        const idB = nextIdeInstanceId('test_ide');

        // Fake minimal container refs supporting .contains()
        const buttonInA = {} as HTMLElement;
        const containerA = { current: { contains: (el: Node | null) => el === (buttonInA as unknown as Node) } as unknown as HTMLElement };
        const containerB = { current: { contains: () => false } as unknown as HTMLElement };

        const unregA = registerIdeKeyboardScope(idA, containerA);
        // Single mounted instance -> always active
        expect(isIdeKeyboardScopeActive(idA, containerA)).toBe(true);

        const unregB = registerIdeKeyboardScope(idB, containerB);
        try {
            // Initially idA was mounted first, so idA owns global shortcuts
            expect(isIdeKeyboardScopeActive(idA, containerA)).toBe(true);
            expect(isIdeKeyboardScopeActive(idB, containerB)).toBe(false);

            // User clicks inside IDE B -> idB becomes active, idA becomes inactive
            markIdeInstanceActive(idB);
            expect(isIdeKeyboardScopeActive(idA, containerA)).toBe(false);
            expect(isIdeKeyboardScopeActive(idB, containerB)).toBe(true);

            // If DOM focus is explicitly inside container A, container A wins over lastActiveInstanceId
            const prevDoc = (globalThis as Record<string, unknown>).document;
            (globalThis as Record<string, unknown>).document = {
                activeElement: buttonInA,
                body: {},
                documentElement: {},
            };
            try {
                expect(isIdeKeyboardScopeActive(idA, containerA)).toBe(true);
                expect(isIdeKeyboardScopeActive(idB, containerB)).toBe(false);
            } finally {
                (globalThis as Record<string, unknown>).document = prevDoc;
            }
        } finally {
            unregB();
        }

        // After unmounting active B, remaining mounted A automatically becomes active again
        expect(isIdeKeyboardScopeActive(idA, containerA)).toBe(true);
        unregA();
    });

    it('renders two sibling <IdeStoresProvider> trees with completely isolated stores and registries', () => {
        const wfA = createWorkflowStore({ persistKey: false });
        const wfB = createWorkflowStore({ persistKey: false });
        wfA.getState().setWorkflow(makeFlow('tree_flow_a', 'node_a'));
        wfB.getState().setWorkflow(makeFlow('tree_flow_b', 'node_b'));
        // React's renderToStaticMarkup uses useSyncExternalStore's server snapshot (getInitialState in Zustand v5)
        wfA.getInitialState = wfA.getState;
        wfB.getInitialState = wfB.getState;

        const ruleA = new RuleEngine();
        const ruleB = new RuleEngine();
        ruleA.setRules([{ id: 'r_a', description: 'rule A', level: 'warning', validate: () => [] }]);

        const schemaA = new SchemaRegistry();
        const schemaB = new SchemaRegistry();
        schemaB.setSchemas([{ taskName: 'only_b', taskType: 'SIMPLE', outputSchema: { ok: 'boolean' } }]);

        function Probe({ tag }: { tag: string }) {
            const wfName = useActiveWorkflowStore((s) => s.workflowDef?.name ?? 'none');
            const apiSame = useActiveWorkflowStoreApi() === (tag === 'A' ? wfA : wfB);
            const rulesCount = useActiveRuleEngine().getRules().length;
            const schemaCount = useActiveSchemaRegistry().getAll().length;
            return React.createElement('span', { 'data-tag': tag }, `${tag}:${wfName}:api=${apiSame}:r${rulesCount}:s${schemaCount}`);
        }

        const html = renderToStaticMarkup(
            React.createElement(
                'div',
                null,
                React.createElement(IdeStoresProvider, {
                    stores: {
                        workflowStore: wfA,
                        aiStore: createAiStore(false),
                        libraryStore: createLibraryStore(),
                        toolRegistry: new ToolRegistry(),
                        ruleEngine: ruleA,
                        schemaRegistry: schemaA,
                    },
                    children: React.createElement(Probe, { tag: 'A' }),
                }),
                React.createElement(IdeStoresProvider, {
                    stores: {
                        workflowStore: wfB,
                        aiStore: createAiStore(false),
                        libraryStore: createLibraryStore(),
                        toolRegistry: new ToolRegistry(),
                        ruleEngine: ruleB,
                        schemaRegistry: schemaB,
                    },
                    children: React.createElement(Probe, { tag: 'B' }),
                }),
            ),
        );

        expect(html).toContain('A:tree_flow_a:api=true:r1:s0');
        expect(html).toContain('B:tree_flow_b:api=true:r0:s1');
    });
});
