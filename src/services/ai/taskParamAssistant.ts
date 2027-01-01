/**
 * Structured Task Parameter Assistant — 节点级「AI 填充」与参数智能提示
 *
 * 替代已退役的 `aiService.ts` / `promptTemplates.ts` 纯文本补全路径：
 * 1. 基于 `protocolAdapter.streamChat` 双协议（OpenAI / Anthropic）与传输层反转（endpoint / custom）发送结构化 ToolDef；
 * 2. 结合 W-LSP `getUpstreamAncestorsWithMeta` 与 `inferTaskOutputSchema` 注入精确上游输出字段路径、类型及 SchemaRegistry 输入契约；
 * 3. 发往模型前统一经 `redactForModel` 打码敏感凭据（A24）；
 * 4. 优先消费结构化 `tool_call` 事件，同时向后兼容解析纯文本 JSON 回复（兼容不支持 tool_choice 的自定义网关与测试传输桩）。
 */

import {
    AI_NOT_CONFIGURED_MESSAGE,
    isAiConfigured,
    streamChat,
    type AiConfig,
    type Message,
    type ToolDef,
} from './protocolAdapter';
import { humanizeAiError } from './errorMessages';
import { REDACTED, redactForModel } from './redact';
import type { SchemaRegistry } from './schemaRegistry';
import { getUpstreamAncestorsWithMeta, inferTaskOutputSchema } from '../wlsp/workflowLsp';
import { parseWorkflowInputParams, type TaskDef, type WorkflowDef } from '../../types/conductor';
import type { TaskExecutionData } from '../../types/workflow';

export interface ParameterHintSuggestion {
    label: string;
    value: string;
    description: string;
}

export interface UpstreamOutputFieldHint {
    path: string;
    expression: string;
    valueType: string;
    description?: string;
    sampleValue?: string;
}

export interface UpstreamTaskSchemaContext {
    ref: string;
    type: string;
    name: string;
    isConditional?: boolean;
    outputFields: UpstreamOutputFieldHint[];
}

export interface SynthesizeTaskParamsInput {
    taskType: string;
    taskName?: string;
    taskRef: string;
    taskDescription?: string;
    workflowInputParams: Array<{ name: string; type?: string; description?: string }>;
    upstreamTasks: UpstreamTaskSchemaContext[];
    currentParams: Record<string, unknown>;
    registeredInputSchema?: Record<string, string>;
}

export interface TaskParamContextOptions {
    executionData?: Record<string, TaskExecutionData> | null;
    schemaRegistry?: SchemaRegistry;
}

export const FILL_TASK_PARAMETERS_TOOL: ToolDef = {
    type: 'function',
    function: {
        name: 'fill_task_parameters',
        description: '生成当前 Conductor 任务的完整 inputParameters 参数对象。',
        parameters: {
            type: 'object',
            properties: {
                inputParameters: {
                    type: 'object',
                    description: '完整的任务 inputParameters 键值对象；动态输入请使用 ${workflow.input.xxx} 或 ${upstreamRef.output.xxx} 表达式。',
                    additionalProperties: true,
                },
            },
            required: ['inputParameters'],
        },
    },
};

export const SUGGEST_PARAMETER_HINTS_TOOL: ToolDef = {
    type: 'function',
    function: {
        name: 'suggest_parameter_hints',
        description: '基于当前工作流与上游输出结构，推荐 3 条可直接填入当前任务字段的参数或 Conductor ${...} 引用表达式。',
        parameters: {
            type: 'object',
            properties: {
                suggestions: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            label: { type: 'string', description: '简短中文标题' },
                            value: { type: 'string', description: '参数值或 ${...} 引用表达式' },
                            description: { type: 'string', description: '数据来源与用途说明' },
                        },
                        required: ['label', 'value', 'description'],
                    },
                },
            },
            required: ['suggestions'],
        },
    },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripMarkdownFences(raw: string): string {
    return raw
        .replace(/^[\s\S]*?```(?:json)?\s*\n?/i, (prefix, _offset, whole) =>
            whole.includes('```') ? '' : prefix,
        )
        .replace(/\n?```[\s\S]*$/i, '')
        .trim();
}

function parseJsonObjectFallback(rawText: string, currentParams: Record<string, unknown>): Record<string, unknown> | null {
    const trimmed = rawText.trim();
    if (!trimmed) return null;

    const candidates = [trimmed];
    if (trimmed.includes('```')) {
        candidates.unshift(stripMarkdownFences(trimmed));
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }

    for (const candidate of candidates) {
        try {
            const parsed: unknown = JSON.parse(candidate);
            if (!isPlainObject(parsed)) continue;
            if (
                Object.keys(parsed).length === 1 &&
                isPlainObject(parsed.inputParameters) &&
                !('inputParameters' in currentParams)
            ) {
                return parsed.inputParameters;
            }
            return parsed;
        } catch {
            // Try next candidate
        }
    }
    return null;
}

function parseSuggestionsFallback(rawText: string): ParameterHintSuggestion[] | null {
    const trimmed = rawText.trim();
    if (!trimmed) return null;

    const candidates: string[] = [trimmed];
    if (trimmed.includes('```')) {
        candidates.unshift(stripMarkdownFences(trimmed));
    }
    const arrStart = trimmed.indexOf('[');
    const arrEnd = trimmed.lastIndexOf(']');
    if (arrStart >= 0 && arrEnd > arrStart) {
        candidates.push(trimmed.slice(arrStart, arrEnd + 1));
    }

    for (const candidate of candidates) {
        try {
            const parsed: unknown = JSON.parse(candidate);
            const list = Array.isArray(parsed)
                ? parsed
                : isPlainObject(parsed) && Array.isArray(parsed.suggestions)
                    ? parsed.suggestions
                    : null;
            if (!list) continue;
            const normalized = normalizeSuggestionList(list);
            if (normalized.length > 0) return normalized;
        } catch {
            // Try next candidate
        }
    }
    return null;
}

function normalizeSuggestionList(items: unknown[]): ParameterHintSuggestion[] {
    const out: ParameterHintSuggestion[] = [];
    for (const item of items) {
        if (!isPlainObject(item)) continue;
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        const value = typeof item.value === 'string' ? item.value.trim() : '';
        const description = typeof item.description === 'string' ? item.description.trim() : '';
        if (label && value) {
            out.push({ label, value, description: description || label });
        }
    }
    return out;
}

/**
 * 利用 W-LSP 拓扑祖先推导与 SchemaRegistry 收集目标任务的精确上下游参数契约。
 */
export function buildTaskParamContext(
    workflowDef: WorkflowDef | null | undefined,
    task: TaskDef,
    options?: TaskParamContextOptions,
): SynthesizeTaskParamsInput {
    const workflowInputParams = parseWorkflowInputParams(workflowDef?.inputParameters, workflowDef).map((p) => ({
        name: p.name,
        ...(p.type ? { type: p.type } : {}),
        ...(p.description ? { description: p.description } : {}),
    }));

    const ancestors = getUpstreamAncestorsWithMeta(workflowDef, task.taskReferenceName).slice(0, 10);
    const safeExecutionData = options?.executionData ? redactForModel(options.executionData) : options?.executionData;
    const upstreamTasks: UpstreamTaskSchemaContext[] = ancestors.map(({ task: upTask, isConditional }) => {
        const inferred = inferTaskOutputSchema(upTask, safeExecutionData, {
            schemaRegistry: options?.schemaRegistry,
        }).slice(0, 12);
        return {
            ref: upTask.taskReferenceName,
            type: upTask.type,
            name: upTask.name,
            ...(isConditional ? { isConditional: true } : {}),
            outputFields: inferred.map((f) => ({
                path: f.path,
                expression: f.expression,
                valueType: f.valueType,
                ...(f.description ? { description: f.description } : {}),
                ...(f.sampleValue ? { sampleValue: String(redactForModel(f.sampleValue)) } : {}),
            })),
        };
    });

    const registeredInputSchema = options?.schemaRegistry?.get(task.name)?.inputSchema;

    return {
        taskType: task.type,
        taskName: task.name,
        taskRef: task.taskReferenceName,
        taskDescription: task.description,
        workflowInputParams,
        upstreamTasks,
        currentParams: (task.inputParameters as Record<string, unknown> | undefined) ?? {},
        ...(registeredInputSchema ? { registeredInputSchema } : {}),
    };
}

function formatUpstreamSchemaBlock(upstreamTasks: UpstreamTaskSchemaContext[]): string {
    if (upstreamTasks.length === 0) return '  (无上游任务)';
    return upstreamTasks
        .map((t) => {
            const condTag = t.isConditional ? ' [条件分支，可能未执行]' : '';
            const fields = t.outputFields.length > 0
                ? '\n' + t.outputFields
                    .map((f) => {
                        const meta = [f.valueType, f.description].filter(Boolean).join(' · ');
                        const sample = f.sampleValue ? ` (示例: ${f.sampleValue})` : '';
                        return `      * ${f.expression}${meta ? ` — ${meta}` : ''}${sample}`;
                    })
                    .join('\n')
                : '';
            return `  - ${t.ref} (name: ${t.name || t.ref}, type: ${t.type})${condTag}${fields}`;
        })
        .join('\n');
}

/**
 * 构建发给模型的「AI 填充」消息列表（已对当前参数与样本值执行 `redactForModel` 打码）。
 */
export function buildSynthesizeTaskParamsMessages(input: SynthesizeTaskParamsInput): Message[] {
    const safeCurrent = redactForModel(input.currentParams);
    const safeSchema = input.registeredInputSchema ? redactForModel(input.registeredInputSchema) : undefined;
    const safeDesc = input.taskDescription ? String(redactForModel(input.taskDescription)) : '';

    const wfInputsBlock = input.workflowInputParams.length > 0
        ? input.workflowInputParams
            .map((p) => {
                const detail = [p.type, p.description ? String(redactForModel(p.description)) : ''].filter(Boolean).join(' — ');
                return `  - \${workflow.input.${p.name}}${detail ? ` (${detail})` : ''}`;
            })
            .join('\n')
        : '  (未声明工作流输入参数)';

    const schemaBlock = safeSchema && Object.keys(safeSchema).length > 0
        ? `\n已注册任务输入契约 (SchemaRegistry inputSchema):\n${JSON.stringify(safeSchema, null, 2)}\n`
        : '';

    const userPrompt = [
        '请为以下 Netflix Conductor 任务生成完整的 `inputParameters` 参数对象，并调用 `fill_task_parameters` 工具返回结果。',
        '',
        `任务类型 (type): ${input.taskType}`,
        `任务名称 (name): ${input.taskName || input.taskRef}`,
        `任务引用名 (taskReferenceName): ${input.taskRef}`,
        ...(safeDesc ? [`任务说明: ${safeDesc}`] : []),
        schemaBlock,
        `当前 inputParameters（可能不完整；显示为 "${REDACTED}" 的值是已隐藏的敏感凭据，未修改该字段时请原样保留 "${REDACTED}"）：`,
        JSON.stringify(safeCurrent, null, 2),
        '',
        '可引用的工作流启动参数：',
        wfInputsBlock,
        '',
        '可引用的上游任务及 W-LSP 推导输出字段（严禁引用未列出的下游或兄弟分支节点）：',
        formatUpstreamSchemaBlock(input.upstreamTasks),
        '',
        '生成规范：',
        '1. 动态数据优先使用上方列出的 `${workflow.input.xxx}` 或 `${taskRef.output.xxx}` 精确路径。',
        '2. HTTP 任务将请求参数置于 `http_request`（含 `uri`、`method`、`headers`、`body` 等）。',
        '3. INLINE 任务提供合法的 `evaluatorType`（如 `javascript` 或 `value-param`）与 `expression`。',
        '4. JSON_JQ_TRANSFORM 任务提供 `queryExpression` 及所需输入键值。',
        '5. 仅包含对该任务类型有意义的参数，必须调用 `fill_task_parameters` 工具提交。',
    ].filter((line) => line !== '').join('\n');

    return [
        {
            role: 'system',
            content: '你是 Netflix Conductor 工作流参数建模专家。请调用 `fill_task_parameters` 工具输出结构化 `inputParameters` 对象；若当前环境不支持工具调用，则只输出纯 JSON 对象，不要包含 Markdown 代码块或额外解释。',
        },
        {
            role: 'user',
            content: userPrompt,
        },
    ];
}

/**
 * 构建发给模型的「AI 参数智能提示」消息列表（已对任务与工作流上下文执行 `redactForModel` 打码）。
 */
export function buildParameterHintMessages(
    task: TaskDef,
    workflowDef: WorkflowDef | null | undefined,
    options?: TaskParamContextOptions,
): Message[] {
    const ctx = buildTaskParamContext(workflowDef, task, options);
    const safeTask = redactForModel({
        name: task.name,
        taskReferenceName: task.taskReferenceName,
        type: task.type,
        description: task.description,
        inputParameters: task.inputParameters,
    });
    const wfInputsBlock = ctx.workflowInputParams.length > 0
        ? ctx.workflowInputParams.map((p) => `  - \${workflow.input.${p.name}}${p.type ? ` (${p.type})` : ''}`).join('\n')
        : '  (未声明工作流输入参数)';

    const userPrompt = [
        '我正在配置一个 Netflix Conductor 任务字段，请结合当前工作流上下文推荐 3 条最实用的参数值或 `${...}` 引用表达式，并调用 `suggest_parameter_hints` 工具返回。',
        '',
        `当前任务（"${REDACTED}" 表示已隐藏的敏感值）：`,
        JSON.stringify(safeTask, null, 2),
        '',
        '可用的工作流输入参数：',
        wfInputsBlock,
        '',
        '可用的上游任务及推导输出字段：',
        formatUpstreamSchemaBlock(ctx.upstreamTasks),
    ].join('\n');

    return [
        {
            role: 'system',
            content: '你是 Netflix Conductor 工作流专家。请调用 `suggest_parameter_hints` 工具返回 3 条建议（每条包含中文 `label`、可直接填入的 `value`、简明中文 `description`）；若不支持工具调用，则仅输出对应的 JSON 数组。',
        },
        {
            role: 'user',
            content: userPrompt,
        },
    ];
}

/**
 * 调用模型生成目标任务的 `inputParameters`（优先原生 tool-call，兼容纯文本 JSON 回退）。
 */
export async function synthesizeTaskParameters(
    input: SynthesizeTaskParamsInput,
    config: Partial<AiConfig> = {},
    signal?: AbortSignal,
): Promise<Record<string, unknown>> {
    if (!isAiConfigured(config)) {
        throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }
    const fullConfig: AiConfig = { provider: 'auto', ...config, apiKey: config.apiKey ?? '' };
    const mode = fullConfig.transport?.type ?? 'direct';
    const messages = buildSynthesizeTaskParamsMessages(input);

    let toolResult: Record<string, unknown> | null = null;
    let rawText = '';

    try {
        for await (const event of streamChat(messages, [FILL_TASK_PARAMETERS_TOOL], fullConfig, signal)) {
            if (event.type === 'tool_call') {
                if (event.args?.__truncated__) {
                    const err = new Error('AI 返回的参数结构被截断。请重试，或在 AI 设置中换用输出上限更高的模型。');
                    (err as Error & { humanized?: boolean }).humanized = true;
                    throw err;
                }
                if (isPlainObject(event.args?.inputParameters)) {
                    toolResult = event.args.inputParameters;
                } else if (isPlainObject(event.args) && !('inputParameters' in event.args)) {
                    toolResult = event.args;
                }
            } else if (event.type === 'text') {
                rawText += event.content;
            } else if (event.type === 'error') {
                const err = new Error(humanizeAiError(event.message, { mode }).display);
                (err as Error & { humanized?: boolean }).humanized = true;
                throw err;
            }
        }
    } catch (e: unknown) {
        if (e instanceof Error && (e.name === 'AbortError' || e.message === AI_NOT_CONFIGURED_MESSAGE || (e as Error & { humanized?: boolean }).humanized)) {
            throw e;
        }
        const rawMsg = e instanceof Error ? e.message : String(e);
        throw new Error(humanizeAiError(rawMsg, { mode }).display);
    }

    if (toolResult) {
        return toolResult;
    }

    const parsedFallback = parseJsonObjectFallback(rawText, input.currentParams);
    if (parsedFallback) {
        return parsedFallback;
    }

    throw new Error('AI 返回的内容不是有效的 JSON 参数。请重试，或在 AI 设置中换用更强的模型。');
}

/**
 * 调用模型获取字段级智能参数建议（优先原生 tool-call，兼容纯文本 JSON 数组回退）。
 */
export async function suggestTaskParameterHints(
    task: TaskDef,
    workflowDef: WorkflowDef | null | undefined,
    config: Partial<AiConfig> = {},
    options?: TaskParamContextOptions & { signal?: AbortSignal },
): Promise<ParameterHintSuggestion[]> {
    if (!isAiConfigured(config)) {
        throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }
    const fullConfig: AiConfig = { provider: 'auto', ...config, apiKey: config.apiKey ?? '' };
    const mode = fullConfig.transport?.type ?? 'direct';
    const messages = buildParameterHintMessages(task, workflowDef, options);

    let toolSuggestions: ParameterHintSuggestion[] | null = null;
    let rawText = '';

    try {
        for await (const event of streamChat(messages, [SUGGEST_PARAMETER_HINTS_TOOL], fullConfig, options?.signal)) {
            if (event.type === 'tool_call') {
                if (Array.isArray(event.args?.suggestions)) {
                    const normalized = normalizeSuggestionList(event.args.suggestions);
                    if (normalized.length > 0) toolSuggestions = normalized;
                }
            } else if (event.type === 'text') {
                rawText += event.content;
            } else if (event.type === 'error') {
                const err = new Error(humanizeAiError(event.message, { mode }).display);
                (err as Error & { humanized?: boolean }).humanized = true;
                throw err;
            }
        }
    } catch (e: unknown) {
        if (e instanceof Error && (e.name === 'AbortError' || e.message === AI_NOT_CONFIGURED_MESSAGE || (e as Error & { humanized?: boolean }).humanized)) {
            throw e;
        }
        const rawMsg = e instanceof Error ? e.message : String(e);
        throw new Error(humanizeAiError(rawMsg, { mode }).display);
    }

    if (toolSuggestions && toolSuggestions.length > 0) {
        return toolSuggestions;
    }

    return parseSuggestionsFallback(rawText) ?? [];
}
