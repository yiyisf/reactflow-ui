/**
 * Conversation Memory — 会话轮次增多后的压缩与记忆保留
 *
 * 界面上的消息列表始终完整；发给模型的历史在这里按 token 预算重新组装：
 * - 最近的对话原样保留（超长单条做中段省略，流程图代码块换成占位）；
 * - 超出预算的早期对话折叠成一段确定性摘要（最初需求 + 早期请求列表），不再整段丢弃；
 * - 会话中的关键决策（应用 / 拒绝方案、澄清答复、计划确认等）记为会话记忆，
 *   不参与截断，每轮都注入系统提示词；
 * - 单轮内多步工具调用时，较早步骤的长工具结果压缩成摘要，避免一轮内上下文膨胀。
 *
 * 全部为纯函数，不依赖 store，便于单测。
 */

import type { Message } from './protocolAdapter';

/** 会话记忆条目：压缩时必须保留的事实 */
export interface SessionNote {
    id: string;
    text: string;
    at: number;
}

/** 历史消息的最小形态（与 AiChatMessage 兼容） */
export interface HistoryMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** 发给模型的文本（与展示文本不同时才有值，例如「执行方案」附带的计划步骤） */
    modelContent?: string;
    /** 只给模型看的补充说明（例如本轮展示给用户的卡片内容），追加在正文之后 */
    memo?: string;
}

/** 会话记忆条数上限（超出时丢最早的） */
export const MAX_SESSION_NOTES = 30;
/** 发给模型的对话历史默认预算（估算 token，不含系统提示词） */
export const DEFAULT_HISTORY_TOKEN_BUDGET = 12000;
/** 非最近消息的单条上限 */
const OLDER_MESSAGE_TOKEN_CAP = 1200;
/** 最近两条消息的单条上限 */
const RECENT_MESSAGE_TOKEN_CAP = 4000;
/** 早期请求列表最多列出的条数 */
const MAX_EARLIER_REQUESTS = 15;
/** 单轮内较早步骤的工具结果超过此值时压缩 */
const TOOL_RESULT_TOKEN_CAP = 600;

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
const CJK_CHAR = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** 粗略估算 token：中日韩字符按 1 个计，其余按 4 个字符 1 个计 */
export function estimateTokens(text: string): number {
    if (!text) return 0;
    const cjk = text.match(CJK)?.length ?? 0;
    return cjk + Math.ceil((text.length - cjk) / 4);
}

/** 按 token 上限截取开头（估算值，偏保守） */
function takeHead(text: string, maxTokens: number): string {
    let used = 0;
    let i = 0;
    for (; i < text.length; i++) {
        used += CJK_CHAR.test(text[i]) ? 1 : 0.25;
        if (used > maxTokens) break;
    }
    return text.slice(0, i);
}

/** 超长文本保留首尾、省略中段 */
export function clipMiddle(text: string, maxTokens: number): string {
    if (estimateTokens(text) <= maxTokens) return text;
    const half = Math.max(1, Math.floor(maxTokens / 2));
    const head = takeHead(text, half);
    const tail = [...takeHead([...text].reverse().join(''), half)].reverse().join('');
    return `${head}\n…（中间内容已省略）…\n${tail}`;
}

/** 单行摘要：压成一行并截断 */
function oneLine(text: string, maxChars: number): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/** 历史里的流程图代码块换成占位：流程图可随时从画布重新生成，没必要每轮都发 */
export function stripDiagrams(content: string): string {
    return content.replace(/```mermaid[\s\S]*?```/g, '[流程图已省略]');
}

/** 一条消息发给模型时的文本 */
export function modelTextOf(msg: HistoryMessage): string {
    const base = stripDiagrams(msg.modelContent ?? msg.content).trim();
    return msg.memo ? `${base}\n\n[界面卡片] ${msg.memo}`.trim() : base;
}

export interface ModelHistory {
    /** 原样保留的最近对话（user / assistant 交替，首条为 user） */
    messages: Message[];
    /** 被折叠的早期对话摘要；没有折叠时为 null */
    earlierDigest: string | null;
}

/**
 * 把界面消息组装成发给模型的历史。
 * 从最新一条往前装，装满预算为止；装不下的部分折叠成摘要。
 */
export function buildModelHistory(
    messages: HistoryMessage[],
    budget: number = DEFAULT_HISTORY_TOKEN_BUDGET,
): ModelHistory {
    const items = messages
        .filter(m => m.id !== 'welcome')
        .map(m => ({ role: m.role, text: modelTextOf(m) }))
        .filter(m => m.text);

    const kept: Array<{ role: 'user' | 'assistant'; text: string }> = [];
    let used = 0;
    let cut = items.length; // items[cut..] 被保留
    for (let i = items.length - 1; i >= 0; i--) {
        const isRecent = items.length - i <= 2;
        const text = clipMiddle(items[i].text, isRecent ? RECENT_MESSAGE_TOKEN_CAP : OLDER_MESSAGE_TOKEN_CAP);
        const cost = estimateTokens(text);
        // 至少保留最后一条，避免预算设得过小时历史为空
        if (kept.length > 0 && used + cost > budget) break;
        kept.unshift({ role: items[i].role, text });
        used += cost;
        cut = i;
    }
    // 保留部分必须以用户消息开头（Anthropic 要求），开头的助手消息并入摘要
    while (kept.length > 1 && kept[0].role !== 'user') {
        kept.shift();
        cut++;
    }

    const dropped = items.slice(0, cut);
    return {
        messages: kept.map(k => ({ role: k.role, content: k.text })),
        earlierDigest: dropped.length > 0 ? digestEarlier(dropped) : null,
    };
}

/** 早期对话的确定性摘要：最初需求原文 + 之后的用户请求列表（不调用模型，结果稳定） */
function digestEarlier(dropped: Array<{ role: 'user' | 'assistant'; text: string }>): string {
    const users = dropped.filter(m => m.role === 'user');
    const lines: string[] = [];
    if (users.length > 0) {
        lines.push(`最初需求：${clipMiddle(users[0].text, 400)}`);
    }
    const rest = users.slice(1);
    if (rest.length > 0) {
        const shown = rest.slice(-MAX_EARLIER_REQUESTS);
        const omitted = rest.length - shown.length;
        lines.push('之后的请求（按时间顺序）：');
        if (omitted > 0) lines.push(`- 另有 ${omitted} 条更早的请求未列出`);
        for (const m of shown) lines.push(`- ${oneLine(m.text, 120)}`);
    }
    const assistantCount = dropped.length - users.length;
    if (assistantCount > 0) {
        lines.push(`（${assistantCount} 条早期助手回复已省略；工作流的实际状态以上方「当前工作流状态」为准）`);
    }
    return lines.join('\n');
}

/** 系统提示词里的「会话记忆」段落；没有可注入内容时返回 null */
export function formatSessionMemory(notes: SessionNote[], earlierDigest: string | null): string | null {
    if (notes.length === 0 && !earlierDigest) return null;
    const parts = ['## 会话记忆\n以下是本次会话中已经确定的信息，早期对话已压缩，但这些内容仍然有效。新的回复不要与之矛盾；用户明确改变主意时以最新消息为准。'];
    if (notes.length > 0) {
        parts.push(`### 已确定的决策\n${notes.map(n => `- ${n.text}`).join('\n')}`);
    }
    if (earlierDigest) {
        parts.push(`### 早期对话摘要\n${earlierDigest}`);
    }
    return parts.join('\n\n');
}

/** 追加会话记忆：去重（同文本只保留最新一次），超出上限丢最早的 */
export function appendSessionNote(notes: SessionNote[], text: string, now: number = Date.now()): SessionNote[] {
    const t = text.trim();
    if (!t) return notes;
    const next = notes.filter(n => n.text !== t);
    next.push({ id: `note_${now}_${Math.random().toString(36).slice(2, 6)}`, text: t, at: now });
    return next.slice(-MAX_SESSION_NOTES);
}

/**
 * 单轮内压缩：最近一步之前的长工具结果改成摘要（原地修改）。
 * 只改 tool 消息的内容，tool_call 与结果的配对保持不变。
 */
export function compactToolResults(history: Message[]): void {
    let lastCallIdx = -1;
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].role === 'assistant' && history[i].tool_calls?.length) { lastCallIdx = i; break; }
    }
    if (lastCallIdx <= 0) return;

    const toolNames = new Map<string, string>();
    for (const m of history) {
        for (const tc of m.tool_calls ?? []) toolNames.set(tc.id, tc.name);
    }
    for (let i = 0; i < lastCallIdx; i++) {
        const m = history[i];
        if (m.role !== 'tool' || estimateTokens(m.content) <= TOOL_RESULT_TOKEN_CAP) continue;
        if (m.content.startsWith('[已压缩]')) continue;
        const name = (m.tool_call_id && toolNames.get(m.tool_call_id)) || '该工具';
        history[i] = {
            ...m,
            content: `[已压缩] ${oneLine(takeHead(m.content, 150), 300)}\n（较早步骤的长结果已压缩；需要完整内容时重新调用 ${name}）`,
        };
    }
}
