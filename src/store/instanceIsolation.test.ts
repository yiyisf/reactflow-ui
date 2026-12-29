import React from 'react';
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
import { WorkflowIDE } from '../WorkflowIDE';
import { ToolRegistry } from '../services/ai/toolRegistry';
import { RuleEngine, ruleEngine as globalRuleEngine } from '../services/ai/ruleEngine';
import { SchemaRegistry, schemaRegistry as globalSchemaRegistry } from '../services/ai/schemaRegistry';
import { getCompletionItems, inferTaskOutputSchema } from '../services/wlsp/workflowLsp';
import type { WorkflowDef } from '../types/conductor';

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

    it('binds validationRules onto an injected workflowStore created without ruleEngine', () => {
        const injectedStore = createWorkflowStore({ persistKey: false });
        const otherStore = createWorkflowStore({ persistKey: false });
        expect(injectedStore.getRuleEngine()).toBeUndefined();

        renderToStaticMarkup(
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

        expect(injectedStore.getRuleEngine()).toBeDefined();
        injectedStore.getState().setWorkflow(makeFlow('injected_flow', 'step_1'));
        otherStore.getState().setWorkflow(makeFlow('other_flow', 'step_1'));

        expect(
            injectedStore.getState().validationResults.errors.some((e) => e.message === 'ownerEmail 必须为公司邮箱'),
        ).toBe(true);
        expect(otherStore.getState().validationResults.errors).toHaveLength(0);
        expect(globalRuleEngine.hasRules()).toBe(false);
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
        let resolvedBusA: ReturnType<typeof useActiveIdeEventBus> | null = null;
        let resolvedBusB: ReturnType<typeof useActiveIdeEventBus> | null = null;
        function BusProbe({ which }: { which: 'A' | 'B' }) {
            const bus = useActiveIdeEventBus();
            if (which === 'A') resolvedBusA = bus;
            else resolvedBusB = bus;
            return null;
        }
        renderToStaticMarkup(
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
                    children: React.createElement(BusProbe, { which: 'A' }),
                }),
                React.createElement(IdeStoresProvider, {
                    stores: {
                        aiStore: createAiStore(false),
                        libraryStore: createLibraryStore(),
                        toolRegistry: new ToolRegistry(),
                        eventBus: busB,
                    },
                    children: React.createElement(BusProbe, { which: 'B' }),
                }),
            ),
        );
        expect(resolvedBusA).toBe(busA);
        expect(resolvedBusB).toBe(busB);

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
