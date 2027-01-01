import React from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    AI_NOT_CONFIGURED_MESSAGE,
    isAiConfigured,
    type StreamEvent,
} from './protocolAdapter';
import {
    buildTaskParamContext,
    buildSynthesizeTaskParamsMessages,
    FILL_TASK_PARAMETERS_TOOL,
    SUGGEST_PARAMETER_HINTS_TOOL,
    suggestTaskParameterHints,
    synthesizeTaskParameters,
} from './taskParamAssistant';
import { SchemaRegistry } from './schemaRegistry';
import { RuleEngine } from './ruleEngine';
import { ToolRegistry } from './toolRegistry';
import { createAiStore } from '../../store/aiStore';
import { createLibraryStore } from '../../store/libraryStore';
import { createWorkflowStore } from '../../store/workflowStore';
import { createIdeEventBus, IdeStoresProvider } from '../../store/ideStoresContext';
import AIChatPanel from '../../components/AICopilot/AIChatPanel';
import type { WorkflowDef } from '../../types/conductor';

function sse(lines: string[]): Response {
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const encoder = new TextEncoder();
            for (const line of lines) controller.enqueue(encoder.encode(line));
            controller.close();
        },
    });
    return new Response(stream, { status: 200 });
}

interface MinimalDomNode {
    nodeType: number;
    nodeName: string;
    tagName: string;
    namespaceURI: string;
    className?: string;
    title?: string;
    style: Record<string, unknown>;
    dataset: Record<string, string>;
    children: MinimalDomNode[];
    childNodes: Array<MinimalDomNode | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown }>;
    parentNode: MinimalDomNode | null;
    ownerDocument: unknown;
    appendChild: <T extends MinimalDomNode | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown }>(child: T) => T;
    removeChild: <T extends MinimalDomNode | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown }>(child: T) => T;
    insertBefore: <T extends MinimalDomNode | { nodeType: number; nodeValue: string; data: string; ownerDocument: unknown }>(child: T, before: unknown) => T;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    addEventListener: () => void;
    removeEventListener: () => void;
    scrollIntoView: () => void;
    focus: () => void;
    contains: (target: unknown) => boolean;
}

function getTextContent(node: MinimalDomNode | { nodeType: number; data?: string }): string {
    if (node.nodeType === 3) return (node as { data?: string }).data ?? '';
    if (node.nodeType !== 1) return '';
    return (node as MinimalDomNode).childNodes.map((c) => getTextContent(c)).join('');
}

function findElements(root: MinimalDomNode, predicate: (el: MinimalDomNode) => boolean): MinimalDomNode[] {
    const out: MinimalDomNode[] = [];
    const walk = (el: MinimalDomNode) => {
        if (predicate(el)) out.push(el);
        for (const child of el.children) walk(child);
    };
    walk(root);
    return out;
}

function getReactProps(el: MinimalDomNode): Record<string, unknown> {
    const record = el as unknown as Record<string, unknown>;
    const key = Object.keys(record).find((k) => k.startsWith('__reactProps$'));
    return (key ? record[key] : {}) as Record<string, unknown>;
}

async function withAsyncActDom(fn: (env: { createContainer: () => MinimalDomNode }) => Promise<void>): Promise<void> {
    const g = globalThis as Record<string, unknown>;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;
    const prevDoc = g.document;
    const prevWin = g.window;

    const makeEl = (tag = 'div', ownerDoc: unknown = null): MinimalDomNode => {
        const el: MinimalDomNode = {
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
                el.childNodes.push(child as MinimalDomNode);
                if (child.nodeType === 1) el.children.push(child as MinimalDomNode);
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
                const idx = el.childNodes.indexOf(before as MinimalDomNode);
                if (idx >= 0) el.childNodes.splice(idx, 0, child as MinimalDomNode);
                else el.childNodes.push(child as MinimalDomNode);
                if (child.nodeType === 1) {
                    const cIdx = el.children.indexOf(before as MinimalDomNode);
                    if (cIdx >= 0) el.children.splice(cIdx, 0, child as MinimalDomNode);
                    else el.children.push(child as MinimalDomNode);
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
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; },
    };

    const doc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: win,
        documentElement: makeEl('html'),
        body: makeEl('body'),
        activeElement: null,
        createElement: (tag: string) => makeEl(tag, doc),
        createElementNS: (_ns: string, tag: string) => makeEl(tag, doc),
        createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text, data: text, ownerDocument: doc }),
        createComment: (text: string) => ({ nodeType: 8, nodeValue: text, data: text, ownerDocument: doc }),
        addEventListener() {},
        removeEventListener() {},
    };
    (doc.documentElement as MinimalDomNode).ownerDocument = doc;
    (doc.body as MinimalDomNode).ownerDocument = doc;
    win.document = doc;

    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = win;

    try {
        await fn({
            createContainer: () => {
                const c = makeEl('div', doc);
                (doc.body as MinimalDomNode).appendChild(c);
                return c;
            },
        });
    } finally {
        g.IS_REACT_ACT_ENVIRONMENT = prevAct;
        g.document = prevDoc;
        g.window = prevWin;
    }
}

describe('taskParamAssistant — structured tool-call & protocolAdapter routing', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const sampleInput = {
        taskType: 'HTTP',
        taskName: 'notify_order',
        taskRef: 'notify_order',
        workflowInputParams: [{ name: 'orderId', type: 'string' }],
        upstreamTasks: [],
        currentParams: {},
    };

    it('sends Anthropic configs to Anthropic Messages API with fill_task_parameters tool_use', async () => {
        fetchMock.mockImplementation(async () => sse([
            `data: ${JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'fill_task_parameters' } })}\n`,
            `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: JSON.stringify({ inputParameters: { http_request: { uri: 'https://api.internal/orders/${workflow.input.orderId}', method: 'POST' } } }) } })}\n`,
            `data: ${JSON.stringify({ type: 'content_block_stop' })}\n`,
        ]));

        const generated = await synthesizeTaskParameters(sampleInput, {
            provider: 'anthropic',
            apiKey: 'sk-ant-test',
        });

        expect(String(fetchMock.mock.calls[0][0])).toContain('api.anthropic.com/messages');
        const reqBody = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string) as { tools: Array<{ name: string }> };
        expect(reqBody.tools[0].name).toBe(FILL_TASK_PARAMETERS_TOOL.function.name);
        expect(generated).toEqual({
            http_request: {
                uri: 'https://api.internal/orders/${workflow.input.orderId}',
                method: 'POST',
            },
        });
    });

    it('supports custom/endpoint transports without apiKey and falls back cleanly when transport yields raw JSON text (E28 compatibility)', async () => {
        const stream = async function* (): AsyncGenerator<StreamEvent> {
            yield { type: 'text', content: JSON.stringify({ generated_for: 'task_a' }) };
            yield { type: 'done' };
        };

        const generated = await synthesizeTaskParameters(sampleInput, {
            apiKey: '',
            transport: { type: 'custom', stream },
        });

        expect(generated).toEqual({ generated_for: 'task_a' });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects truncated tool_call payloads instead of returning sentinel objects', async () => {
        const stream = async function* (): AsyncGenerator<StreamEvent> {
            yield { type: 'tool_call', id: 'tc_trunc', name: 'fill_task_parameters', args: { __truncated__: true } };
            yield { type: 'done' };
        };

        await expect(
            synthesizeTaskParameters(sampleInput, { apiKey: '', transport: { type: 'custom', stream } }),
        ).rejects.toThrow(/截断/);
    });

    it('throws humanized Chinese guidance (not raw provider text) on HTTP 401 errors', async () => {
        fetchMock.mockImplementation(async () => new Response(
            JSON.stringify({ error: { message: 'invalid x-api-key' } }),
            { status: 401 },
        ));

        let message = '';
        try {
            await synthesizeTaskParameters(sampleInput, { provider: 'anthropic', apiKey: 'bad-key' });
        } catch (e: unknown) {
            message = e instanceof Error ? e.message : String(e);
        }
        expect(message).toContain('API Key');
        expect(message).not.toContain('invalid x-api-key');
    });

    it('throws AI_NOT_CONFIGURED_MESSAGE when neither apiKey nor transport is configured', async () => {
        expect(isAiConfigured({ apiKey: '' })).toBe(false);
        expect(isAiConfigured({ apiKey: '   ' })).toBe(false);
        expect(isAiConfigured({ apiKey: '', transport: { type: 'endpoint', url: '/api/ai' } })).toBe(true);

        await expect(synthesizeTaskParameters(sampleInput, {})).rejects.toThrow(AI_NOT_CONFIGURED_MESSAGE);
    });

    it('enriches prompt context with W-LSP upstream output schemas & SchemaRegistry while excluding downstream tasks', () => {
        const registry = new SchemaRegistry();
        registry.setSchemas([
            {
                taskName: 'fetch_customer',
                outputSchema: {
                    customerId: 'string — 客户唯一编号',
                    vipLevel: 'number — 会员等级',
                },
            },
            {
                taskName: 'charge_payment',
                inputSchema: {
                    customerId: 'string (必填)',
                    amountCents: 'number (必填)',
                },
            },
        ]);

        const wfDef: WorkflowDef = {
            name: 'order_checkout',
            version: 1,
            schemaVersion: 2,
            inputParameters: ['orderId'],
            tasks: [
                { name: 'fetch_customer', taskReferenceName: 'fetch_customer_ref', type: 'SIMPLE', inputParameters: {} },
                { name: 'charge_payment', taskReferenceName: 'charge_ref', type: 'SIMPLE', inputParameters: {} },
                { name: 'send_receipt_downstream', taskReferenceName: 'downstream_ref', type: 'HTTP', inputParameters: {} },
            ],
        };

        const ctx = buildTaskParamContext(wfDef, wfDef.tasks[1], { schemaRegistry: registry });
        expect(ctx.upstreamTasks.map((t) => t.ref)).toEqual(['fetch_customer_ref']);
        expect(ctx.registeredInputSchema).toEqual({
            customerId: 'string (必填)',
            amountCents: 'number (必填)',
        });

        const promptText = JSON.stringify(buildSynthesizeTaskParamsMessages(ctx));
        expect(promptText).toContain('${fetch_customer_ref.output.customerId}');
        expect(promptText).toContain('${fetch_customer_ref.output.vipLevel}');
        expect(promptText).toContain('${workflow.input.orderId}');
        expect(promptText).not.toContain('downstream_ref');
    });

    it('suggestTaskParameterHints supports both suggest_parameter_hints tool_call and JSON array text fallback', async () => {
        const task = { name: 'step_b', taskReferenceName: 'step_b', type: 'SIMPLE' as const, inputParameters: {} };
        const wfDef: WorkflowDef = {
            name: 'wf_hints',
            version: 1,
            schemaVersion: 2,
            tasks: [
                { name: 'step_a', taskReferenceName: 'step_a', type: 'HUMAN', inputParameters: {} },
                task,
            ],
        };

        let capturedTools: string[] = [];
        const toolStream = async function* (req: { tools: Array<{ function: { name: string } }> }): AsyncGenerator<StreamEvent> {
            capturedTools = req.tools.map((t) => t.function.name);
            yield {
                type: 'tool_call',
                id: 'tc_hint_1',
                name: 'suggest_parameter_hints',
                args: {
                    suggestions: [
                        { label: '审批结果', value: '${step_a.output.approved}', description: '引用上游人工审批布尔结果' },
                    ],
                },
            };
            yield { type: 'done' };
        };

        const viaTool = await suggestTaskParameterHints(task, wfDef, {
            apiKey: '',
            transport: { type: 'custom', stream: toolStream },
        });
        expect(capturedTools).toEqual([SUGGEST_PARAMETER_HINTS_TOOL.function.name]);
        expect(viaTool).toEqual([
            { label: '审批结果', value: '${step_a.output.approved}', description: '引用上游人工审批布尔结果' },
        ]);

        const textFallbackStream = async function* (): AsyncGenerator<StreamEvent> {
            yield {
                type: 'text',
                content: '```json\n[{"label":"审批备注","value":"${step_a.output.comment}","description":"上游备注"}]\n```',
            };
            yield { type: 'done' };
        };
        const viaFallback = await suggestTaskParameterHints(task, wfDef, {
            apiKey: '',
            transport: { type: 'custom', stream: textFallbackStream },
        });
        expect(viaFallback).toEqual([
            { label: '审批备注', value: '${step_a.output.comment}', description: '上游备注' },
        ]);
    });
});

describe('AIChatPanel — lazy AgentRunner structured proposal apply & undo', () => {
    it('generates structured tool-call proposal onto an empty canvas, applies it, clears pendingProposal, and undoes cleanly', async () => {
        await withAsyncActDom(async ({ createContainer }) => {
            const wfStore = createWorkflowStore({ persistKey: false });
            wfStore.getState().setMode('edit');
            const aiStore = createAiStore(false, { getBaselineDef: () => wfStore.getState().workflowDef });
            const libraryStore = createLibraryStore();
            const toolRegistry = new ToolRegistry();
            const ruleEngine = new RuleEngine();
            const schemaRegistry = new SchemaRegistry();
            const eventBus = createIdeEventBus();
            const containerRef = { current: null };

            const stream = async function* (): AsyncGenerator<StreamEvent> {
                yield {
                    type: 'tool_call',
                    id: 'call_replace_1',
                    name: 'replace_workflow',
                    args: {
                        workflow: {
                            name: 'ai_generated_order_flow',
                            version: 1,
                            schemaVersion: 2,
                            tasks: [
                                { name: 'validate_order', taskReferenceName: 'validate_order', type: 'SIMPLE', inputParameters: {} },
                                { name: 'fulfill_order', taskReferenceName: 'fulfill_order', type: 'SIMPLE', inputParameters: {} },
                            ],
                        },
                    },
                };
                yield { type: 'text', content: '已为您生成两步订单处理工作流。' };
                yield { type: 'done' };
            };

            const container = createContainer();
            const root = createRoot(container as unknown as Element);

            await React.act(async () => {
                root.render(
                    React.createElement(IdeStoresProvider, {
                        stores: {
                            workflowStore: wfStore,
                            aiStore,
                            libraryStore,
                            toolRegistry,
                            ruleEngine,
                            schemaRegistry,
                            eventBus,
                            instanceId: 'test_ide_b2',
                            containerRef,
                            hasCommandCenter: false,
                        },
                        children: React.createElement(AIChatPanel, {
                            aiConfig: { apiKey: '', transport: { type: 'custom', stream } },
                        }),
                    }),
                );
            });

            // Open AIChatPanel via per-instance IdeEventBus (same path as ref.openAiChat())
            await React.act(async () => {
                eventBus.emit('open-ai-chat');
            });

            const textareas = findElements(container, (el) => el.tagName === 'TEXTAREA');
            expect(textareas).toHaveLength(1);

            await React.act(async () => {
                const onChange = getReactProps(textareas[0]).onChange as (e: { target: { value: string } }) => void;
                onChange({ target: { value: '创建一个两步订单处理流程' } });
            });

            const sendButtons = findElements(container, (el) => el.tagName === 'BUTTON' && el.title === '发送');
            expect(sendButtons).toHaveLength(1);

            await React.act(async () => {
                const onClick = getReactProps(sendButtons[0]).onClick as () => void;
                onClick();
            });

            // Wait for dynamic import('../../services/ai/agentRunner') + tool execution turn to settle
            for (let i = 0; i < 10 && (!aiStore.getState().pendingProposal || aiStore.getState().isStreaming); i++) {
                await React.act(async () => {
                    await new Promise((r) => setTimeout(r, 20));
                });
            }

            // Proposal is published on activeAiStore (powering canvas Shadow Graph) AND rendered as DiffCard
            expect(aiStore.getState().pendingProposal?.proposedDef.name).toBe('ai_generated_order_flow');
            expect(wfStore.getState().workflowDef).toBeNull();

            const applyButtons = findElements(
                container,
                (el) => el.tagName === 'BUTTON' && getTextContent(el).includes('应用更改'),
            );
            expect(applyButtons).toHaveLength(1);

            // Click "应用更改" in AIChatPanel DiffCard
            await React.act(async () => {
                const onClick = getReactProps(applyButtons[0]).onClick as () => void;
                onClick();
            });

            expect(wfStore.getState().workflowDef?.name).toBe('ai_generated_order_flow');
            expect(wfStore.getState().workflowDef?.tasks.map((t) => t.taskReferenceName)).toEqual([
                'validate_order',
                'fulfill_order',
            ]);
            // Applying in AIChatPanel also clears pendingProposal so canvas Shadow Graph banner closes
            expect(aiStore.getState().pendingProposal).toBeNull();
            expect(aiStore.getState().metrics.acceptedProposals).toBe(1);

            // Click "撤销" in AIChatPanel DiffCard -> restores original empty canvas
            const undoButtons = findElements(
                container,
                (el) => el.tagName === 'BUTTON' && getTextContent(el).includes('撤销'),
            );
            expect(undoButtons).toHaveLength(1);

            await React.act(async () => {
                const onClick = getReactProps(undoButtons[0]).onClick as () => void;
                onClick();
            });

            expect(wfStore.getState().workflowDef).toBeNull();

            await React.act(async () => {
                root.unmount();
            });
        });
    });
});
