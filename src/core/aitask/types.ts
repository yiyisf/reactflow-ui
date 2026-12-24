/**
 * AI 任务：在 Conductor 流程里做一次「有约定的判断」。
 *
 * 它是一个纯函数式的步骤，不是 agent：没有工具、不会自己循环，数据由上游普通步骤准备好再传进来。
 * 对下游只承诺一件事：`output.decision` 一定是 auto / review / fallback 之一，`auto` 时 `output.result` 一定符合声明。
 */

/** 输出字段的完整写法；日常用简写字符串，见 fields.ts */
export interface FieldSpec {
    type: 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'string[]';
    values?: string[];
    optional?: boolean;
    maxLength?: number;
    description?: string;
}

export interface AiTaskBudget {
    /** 模型调用次数上限（含纠错重问），1 到 5 */
    maxCalls: number;
    /** 发给模型的输入总字符数上限，超出的部分截掉中段 */
    maxInputChars: number;
    maxOutputTokens: number;
    timeoutMs: number;
}

/** 可复用的 AI 任务卡：把一类判断写成声明，按 `id@version` 引用 */
export interface AiTaskCard {
    id: string;
    version: number;
    title: string;
    /** 要模型完成什么，一两句话 */
    goal: string;
    /** 判断要点，逐条写 */
    rules?: string[];
    /** 输入说明；必填项缺失时任务直接失败并指出字段名。`_` 开头的不发给模型，只供条件引用 */
    input: Record<string, { description: string; optional?: boolean }>;
    output: Record<string, string | FieldSpec>;
    /** 结果必须满足的条件（见 conditions.ts）；不满足会让模型重答 */
    must?: string[];
    /** 命中任意一条就转人工 */
    reviewWhen?: string[];
    /** true：结论必须引用输入原文，引用对不上就转人工 */
    cite?: boolean;
    budget?: Partial<AiTaskBudget>;
}

/** Conductor 任务的 inputParameters。引用卡片，或直接写 goal + output，二选一 */
export interface AiTaskRequest {
    card?: string;
    goal?: string;
    rules?: string[];
    input: Record<string, unknown>;
    output?: Record<string, string | FieldSpec>;
    must?: string[];
    reviewWhen?: string[];
    cite?: boolean;
    budget?: Partial<AiTaskBudget>;
    /** 模型不可用或始终答不对时使用的保底结果，必须符合输出声明 */
    fallback?: Record<string, unknown> | null;
}

export type AiDecision = 'auto' | 'review' | 'fallback';

export interface Citation {
    source: string;
    quote: string;
}

export interface AiTaskOutput {
    /** auto：可直接往下走；review：请人确认；fallback：用了保底结果 */
    decision: AiDecision;
    /** review 且模型没有给出合格答案时为 null */
    result: Record<string, unknown> | null;
    /** 为什么不是 auto，给人看的中文 */
    reasons: string[];
    /** 已核对过、确实出现在输入里的原文 */
    citations: Citation[];
    trace: {
        card: string | null;
        model: string | null;
        calls: number;
        inputTokens: number;
        outputTokens: number;
        durationMs: number;
        truncatedInputs: string[];
    };
}

export interface ModelRequest {
    system: string;
    user: string;
    schema: Record<string, unknown>;
    maxOutputTokens: number;
    signal: AbortSignal;
}
export interface ModelReply {
    text: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
}
export type ModelPort = (req: ModelRequest) => Promise<ModelReply>;

/** 声明写错了：重试没有意义，需要改流程定义 */
export class AiTaskConfigError extends Error {
    override name = 'AiTaskConfigError';
}
/** 模型服务调用失败；retryable 表示稍后重试可能成功 */
export class ModelCallError extends Error {
    override name = 'ModelCallError';
    readonly retryable: boolean;
    constructor(message: string, retryable: boolean) {
        super(message);
        this.retryable = retryable;
    }
}
