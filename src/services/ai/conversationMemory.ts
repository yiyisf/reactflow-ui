/**
 * Conversation Memory — 分层记忆管理（L1 最近原文 + L2 滚动摘要 + L3 固定事实 + L4 原文检索）
 *
 * 界面上的消息列表始终完整（L4）；发给模型的历史在这里按模型窗口自适应预算组装：
 * - L1 最近对话原样保留（超长单条做中段省略，流程图代码块换成占位，附带每轮精简工具痕迹）；
 *   失败或中止的占位消息（status = 'error' | 'aborted'）跳过不污染后续历史；
 * - L2 滚动摘要：优先采用后台 LLM 增量压缩生成的结构化摘要（直到 boundaryMessageId）；
 *   boundary 之后但仍超出 L1 预算的消息，使用高信息密度的确定性事实提取（提取用户完整约束 + 助手结论/命名/参数决定），不丢关键事实；
 * - L3 固定事实（SessionFact / SessionNote）：通过 `remember` 工具、卡片决策或用户在界面中固定，不参与截断；
 * - L4 原文检索：`searchConversationTranscript` 支持按关键词从完整对话历史中取回精确原文片段；
 * - 单轮内多步工具调用时，较早步骤的长工具结果压缩成摘要，避免单轮内上下文膨胀。
 *
 * 全部为纯函数，不依赖 store，便于单测。
 */

import type { Message } from './protocolAdapter';

/** 会话记忆条目（兼容旧版 SessionNote，升级支持带 key 与分类的结构化事实） */
export interface SessionNote {
    id: string;
    text: string;
    at: number;
    /** 可选唯一键：同 key 新事实覆盖旧事实（例如 naming_prefix / timeout_rule） */
    key?: string;
    /** 事实分类 */
    category?: 'constraint' | 'preference' | 'decision' | 'fact';
    /** 来源：工具主动记录 / 卡片交互 / 用户手动固定或添加 */
    source?: 'tool' | 'card' | 'user';
    /** 关联的消息 ID（用户固定某条消息时记录） */
    pinnedMessageId?: string;
}

/** 单轮工具调用精简痕迹（跨轮保留，让下一轮知道上一轮查过什么、生成过什么） */
export interface ToolCallTrace {
    tool: string;
    summary: string;
}

/** 消息状态：失败或中止且无有效产出的消息不进入模型上下文 */
export type MessageDeliveryStatus = 'ok' | 'error' | 'aborted';

/** 历史消息的最小形态（与 AiChatMessage 兼容） */
export interface HistoryMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** 发给模型的文本（与展示文本不同时才有值，例如「执行方案」附带的计划步骤） */
    modelContent?: string;
    /** 只给模型看的补充说明（例如本轮展示给用户的卡片内容），追加在正文之后 */
    memo?: string;
    /** 单轮多步工具调用的中间推理说明（界面默认折叠，模型上下文中保留精简版） */
    stepNotes?: string[];
    /** 本轮调用的工具与简短结果摘要 */
    toolTrace?: ToolCallTrace[];
    /** 消息投递状态；缺省视为 'ok' */
    status?: MessageDeliveryStatus;
    /** 时间戳（可选，检索原文时展示） */
    timestamp?: number;
}

/** L2 后台 LLM 增量压缩快照 */
export interface RollingSummaryState {
    /** 结构化摘要正文 */
    summary: string;
    /** 已纳入该摘要的最后一条消息 ID（含该条及之前的消息都已被摘要覆盖） */
    boundaryMessageId: string;
    /** 更新时间戳 */
    updatedAt: number;
    /** 已压缩的消息条数 */
    coveredCount: number;
}

/** 模型窗口与记忆预算配置 */
export interface MemoryBudgetConfig {
    /** 模型总上下文窗口大小（token）。未指定时按模型名自动推断 */
    contextWindow?: number;
    /** 分配给 L1 最近对话原文的窗口比例（默认 0.25，最低不少于 DEFAULT_HISTORY_TOKEN_BUDGET） */
    historyRatio?: number;
    /** 显式覆盖 L1 历史预算（token）；设置后优先于 contextWindow * historyRatio */
    historyTokenBudget?: number;
    /** 触发后台 LLM 自动压缩的历史占比阈值（相对 historyBudget，默认 0.75） */
    compactThreshold?: number;
    /** 是否启用后台 LLM 自动压缩（默认 true） */
    autoCompact?: boolean;
    /** 单独指定用于后台压缩的模型名（可选，缺省复用主对话模型） */
    compactModel?: string;
    /** 根据 provider 返回的真实 promptTokens 校准的倍率（默认 1） */
    tokenCalibrationRatio?: number;
}

/** 会话记忆条数上限（超出时优先保留 user 固定条目，丢最早的自动条目） */
export const MAX_SESSION_NOTES = 50;
/** 发给模型的对话历史兜底预算（估算 token，不含系统提示词） */
export const DEFAULT_HISTORY_TOKEN_BUDGET = 24000;
/** 默认模型总上下文窗口（主流模型如 GPT-4o / Claude 3.5+ / DeepSeek V3 均为 128k~200k） */
export const DEFAULT_CONTEXT_WINDOW = 128000;
/** 默认分配给对话历史的比例 */
export const DEFAULT_HISTORY_RATIO = 0.25;
/** 默认触发后台压缩的阈值比例 */
export const DEFAULT_COMPACT_THRESHOLD = 0.75;
/** 非最近消息的单条上限 */
const OLDER_MESSAGE_TOKEN_CAP = 1600;
/** 最近四条消息的单条上限 */
const RECENT_MESSAGE_TOKEN_CAP = 5000;
/** 确定性兜底摘要的总预算上限（覆盖更多轮次且不截断关键约束） */
const DETERMINISTIC_DIGEST_TOKEN_BUDGET = 4500;
/** 单轮内较早步骤的工具结果超过此值时压缩 */
const TOOL_RESULT_TOKEN_CAP = 600;

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
const CJK_CHAR = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** 根据模型名推断上下文窗口大小（token） */
export function inferModelContextWindow(model?: string): number {
    const m = (model ?? '').toLowerCase().trim();
    if (!m) return DEFAULT_CONTEXT_WINDOW;
    if (m.includes('claude')) return 200000;
    if (m.includes('gemini')) return 200000;
    if (m.includes('gpt-4.1') || m.includes('gpt-5')) return 200000;
    if (m.includes('gpt-4o') || m.includes('o1') || m.includes('o3') || m.includes('o4')) return 128000;
    if (m.includes('deepseek')) return 128000;
    if (m.includes('qwen')) return 128000;
    if (m.includes('8k')) return 8192;
    if (m.includes('16k')) return 16384;
    if (m.includes('32k')) return 32768;
    return DEFAULT_CONTEXT_WINDOW;
}

/** 计算有效预算（总窗口、L1 历史预算、系统提示词上限、触发压缩阈值） */
export function resolveMemoryBudgets(config?: MemoryBudgetConfig, model?: string): {
    contextWindow: number;
    historyBudget: number;
    systemPromptBudget: number;
    compactTriggerTokens: number;
} {
    const contextWindow = config?.contextWindow && config.contextWindow > 4000
        ? config.contextWindow
        : inferModelContextWindow(model);
    const ratio = config?.historyRatio && config.historyRatio > 0 && config.historyRatio <= 0.7
        ? config.historyRatio
        : DEFAULT_HISTORY_RATIO;
    const historyBudget = config?.historyTokenBudget && config.historyTokenBudget > 0
        ? config.historyTokenBudget
        : Math.max(4000, Math.min(Math.floor(contextWindow * ratio), 64000));
    // 预留至少 16k 给输出与单轮多步工具结果
    const outputReserve = Math.min(16000, Math.floor(contextWindow * 0.2));
    const systemPromptBudget = Math.max(6000, contextWindow - historyBudget - outputReserve);
    const thresholdRatio = config?.compactThreshold && config.compactThreshold > 0.2 && config.compactThreshold <= 1
        ? config.compactThreshold
        : DEFAULT_COMPACT_THRESHOLD;
    return {
        contextWindow,
        historyBudget,
        systemPromptBudget,
        compactTriggerTokens: Math.floor(historyBudget * thresholdRatio),
    };
}

/** 粗略估算 token：中日韩字符按 1 个计，其余按 4 个字符 1 个计；支持按实测倍率校准 */
export function estimateTokens(text: string, calibrationRatio = 1): number {
    if (!text) return 0;
    const cjk = text.match(CJK)?.length ?? 0;
    const raw = cjk + Math.ceil((text.length - cjk) / 4);
    const scale = calibrationRatio > 0.5 && calibrationRatio < 2.5 ? calibrationRatio : 1;
    return Math.ceil(raw * scale);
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

/** 判断一条消息是否应进入发给模型的历史（过滤掉纯报错或刚开头即中止的空占位） */
export function isHistoryEligible(msg: HistoryMessage): boolean {
    if (msg.id === 'welcome') return false;
    if (msg.status === 'error') return false;
    if (msg.status === 'aborted') {
        const cleaned = msg.content.replace(/（已中止）\s*$/, '').trim();
        return cleaned.length > 0;
    }
    // 兼容未打 status 标记的历史消息：过滤纯错误提示或纯「（已中止）」占位
    const trimmed = (msg.modelContent ?? msg.content).trim();
    if (!trimmed) return false;
    if (msg.role === 'assistant') {
        if (trimmed === '（已中止）') return false;
        if (/^\*\*出错了\*\*：/.test(trimmed) || /^\u274c\s/u.test(trimmed)) return false;
    }
    return true;
}

/** 一条消息发给模型时的文本（含中间步骤精简说明、工具调用痕迹与界面卡片备注） */
export function modelTextOf(msg: HistoryMessage): string {
    let base = stripDiagrams(msg.modelContent ?? msg.content).trim();
    if (msg.status === 'aborted') {
        base = base.replace(/\n*（已中止）\s*$/, '').trim();
    }
    const extras: string[] = [];
    if (msg.stepNotes && msg.stepNotes.length > 0) {
        const notes = msg.stepNotes.map(n => oneLine(stripDiagrams(n), 240)).filter(Boolean);
        if (notes.length > 0) extras.push(`[过程分析] ${notes.join(' → ')}`);
    }
    if (msg.toolTrace && msg.toolTrace.length > 0) {
        const traces = msg.toolTrace.map(t => `${t.tool}: ${oneLine(t.summary, 180)}`).join('；');
        if (traces) extras.push(`[已调用工具] ${traces}`);
    }
    if (msg.memo) {
        extras.push(`[界面卡片] ${msg.memo}`);
    }
    return extras.length > 0 ? `${base}\n\n${extras.join('\n')}`.trim() : base;
}

// ─── 高信息密度确定性事实抽取（当 LLM 滚动摘要尚未覆盖或降级时，保留中段约束与助手结论） ─

const HIGH_SIGNAL_RULE_RE = /必须|禁止|不要|不能|统一|前缀|后缀|超时|小时|分钟|大于|小于|超过|低于|等于|规则|约定|规范|默认|固定|版本|接口|POST|GET|PUT|DELETE|\/api\/|_[a-z0-9]+|[a-z0-9]+_[a-z0-9]+|驳回|总监|海关|编码|权限/i;
const CONSTRAINT_KEYWORDS = /必须|禁止|不要|不能|统一|前缀|后缀|超时|小时|分钟|秒|大于|小于|超过|低于|等于|如果|当.{1,20}时|规则|约定|规范|默认|固定|版本|接口|POST|GET|PUT|DELETE|\/api\/|_[a-z0-9]+|[a-z0-9]+_[a-z0-9]+|审批|驳回|重试|并行|串行|分支|通知|权限|海关|编码/i;

/**
 * 从一条长文本中提取高价值句子（首句 + 尾句 + 所有含约束/标识符/规则关键词的句子），
 * 避免简单截断首尾或只留前 120 字导致中段关键业务规则丢失。
 */
export function extractSalientSentences(text: string, maxChars: number): string {
    const clean = stripDiagrams(text).replace(/\s+/g, ' ').trim();
    if (clean.length <= maxChars) return clean;

    const sentences = clean
        .split(/(?<=[。！？；.!?;])\s*/)
        .map(s => s.trim())
        .filter(Boolean);

    if (sentences.length <= 2) {
        return clipMiddle(clean, Math.ceil(maxChars / 2));
    }

    // 去重重复铺垫句，优先收集含约束/技术标识的句子
    const seen = new Set<string>();
    const picked: Array<{ idx: number; s: string }> = [];
    const add = (idx: number) => {
        const s = sentences[idx];
        if (!s || seen.has(s)) return;
        seen.add(s);
        picked.push({ idx, s });
    };

    add(0);
    for (let i = 1; i < sentences.length - 1; i++) {
        if (CONSTRAINT_KEYWORDS.test(sentences[i])) {
            add(i);
        }
    }
    add(sentences.length - 1);

    // 若仍有富余空间，按顺序补入其余不重复的句子
    let currentLen = picked.reduce((n, p) => n + p.s.length + 1, 0);
    for (let i = 1; i < sentences.length - 1 && currentLen < maxChars; i++) {
        const s = sentences[i];
        if (!seen.has(s) && currentLen + s.length <= maxChars) {
            add(i);
            currentLen += s.length + 1;
        }
    }

    picked.sort((a, b) => a.idx - b.idx);
    const out: string[] = [];
    let prevIdx = -1;
    let total = 0;
    for (const p of picked) {
        if (total + p.s.length > maxChars && out.length > 0) {
            out.push('…');
            break;
        }
        if (prevIdx >= 0 && p.idx > prevIdx + 1) {
            out.push('…');
        }
        out.push(p.s);
        total += p.s.length;
        prevIdx = p.idx;
    }
    return out.join('');
}

/** 从早期助手回复中提取已确定的事实（接口名、服务标识、卡片备忘、工具变更结论），过滤套话 */
function extractAssistantDecision(text: string): string | null {
    const lines = stripDiagrams(text)
        .split(/\n+/)
        .map(l => l.trim())
        .filter(Boolean);
    const hits: string[] = [];
    for (const line of lines) {
        if (line.startsWith('[界面卡片]') || line.startsWith('[已调用工具]')) {
            hits.push(oneLine(line, 200));
            continue;
        }
        const sentences = line.split(/(?<=[。！？；.!?;])\s*/);
        for (const s of sentences) {
            const t = s.trim();
            if (!t) continue;
            if (/已确定|采用|使用\s*[a-zA-Z0-9_/-]+|已生成变更方案|接口|HTTP\s+(?:POST|GET|PUT|DELETE)|\/api\/|[a-zA-Z]+_v\d+/i.test(t)) {
                if (!hits.includes(t)) hits.push(oneLine(t, 180));
            }
        }
    }
    if (hits.length === 0) return null;
    return hits.slice(0, 3).join('；');
}

export interface ModelHistory {
    /** 原样保留的最近对话（user / assistant 交替，首条为 user） */
    messages: Message[];
    /** 被折叠的早期对话摘要（包含 L2 LLM 滚动摘要 + 尚未压缩的溢出轮次确定性摘要）；没有折叠时为 null */
    earlierDigest: string | null;
    /** 当前符合条件的总历史 token 估算（用于判断是否需要触发后台压缩） */
    totalHistoryTokens: number;
    /** L1 保留的对话历史 token 估算 */
    keptHistoryTokens: number;
    /** 被折叠进摘要的早期消息列表（供后台 LLM 压缩器使用） */
    droppedMessages: HistoryMessage[];
}

export interface BuildModelHistoryOptions {
    /** L2 已有的后台 LLM 滚动摘要（如有） */
    rollingSummary?: RollingSummaryState | null;
    /** token 估算校准倍率 */
    calibrationRatio?: number;
}

/**
 * 把界面消息组装成发给模型的历史。
 * - 先过滤掉 welcome 与失败/空中止占位消息（GAP-6）；
 * - 若下一条消息角色与上一条相同（例如某轮出错被过滤后留下连续两条 user），自动合并或保持合规交替；
 * - 从最新一条往前装入 L1，装满 budget 为止；
 * - 装不下的早期消息：优先复用 rollingSummary（到 boundaryMessageId 为止），
 *   boundary 之后新增的溢出消息用高信息密度确定性提取衔接（保留完整约束、中段规则与助手确定的事实）。
 */
export function buildModelHistory(
    messages: HistoryMessage[],
    budget: number = DEFAULT_HISTORY_TOKEN_BUDGET,
    options?: BuildModelHistoryOptions,
): ModelHistory {
    const scale = options?.calibrationRatio ?? 1;
    const eligible = messages.filter(isHistoryEligible);
    const items = eligible
        .map(m => ({ msg: m, role: m.role, text: modelTextOf(m) }))
        .filter(m => m.text);

    const totalHistoryTokens = items.reduce((n, it) => n + estimateTokens(it.text, scale), 0);

    // 若已有 L2 滚动归档摘要，boundaryMessageId 及之前的消息已经压缩归档，不再重复放入 L1 原文窗口
    const rolling = options?.rollingSummary;
    const archivedBoundaryIdx = (rolling?.summary && rolling.boundaryMessageId)
        ? items.findIndex(it => it.msg.id === rolling.boundaryMessageId)
        : -1;
    const activeFloor = archivedBoundaryIdx >= 0 ? archivedBoundaryIdx + 1 : 0;

    const kept: Array<{ msg: HistoryMessage; role: 'user' | 'assistant'; text: string }> = [];
    let used = 0;
    let cut = items.length; // items[cut..] 放入 L1 原文保留
    for (let i = items.length - 1; i >= activeFloor; i--) {
        const isRecent = items.length - i <= 4;
        const baseCap = isRecent ? RECENT_MESSAGE_TOKEN_CAP : OLDER_MESSAGE_TOKEN_CAP;
        const cap = Math.min(baseCap, Math.max(80, budget));
        const text = clipMiddle(items[i].text, cap);
        const cost = estimateTokens(text, scale);
        // 至少保留最后一条未归档消息，避免预算极小时历史为空
        if (kept.length > 0 && used + cost > budget) break;
        kept.unshift({ msg: items[i].msg, role: items[i].role, text });
        used += cost;
        cut = i;
    }
    // 保留部分必须以用户消息开头（Anthropic 要求），开头的助手消息并入摘要
    while (kept.length > 1 && kept[0].role !== 'user') {
        const shifted = kept.shift()!;
        used -= estimateTokens(shifted.text, scale);
        cut++;
    }

    // 合并因过滤错误消息可能产生的连续同角色消息，确保严格 user / assistant 交替
    const normalizedMessages: Message[] = [];
    for (const k of kept) {
        const prev = normalizedMessages[normalizedMessages.length - 1];
        if (prev && prev.role === k.role) {
            prev.content = `${prev.content}\n\n${k.text}`;
        } else {
            normalizedMessages.push({ role: k.role, content: k.text });
        }
    }

    const dropped = items.slice(0, cut);
    if (dropped.length === 0 && archivedBoundaryIdx < 0) {
        return {
            messages: normalizedMessages,
            earlierDigest: null,
            totalHistoryTokens,
            keptHistoryTokens: Math.max(0, used),
            droppedMessages: [],
        };
    }

    const digestParts: string[] = [];
    let uncovered = dropped;
    if (archivedBoundaryIdx >= 0 && rolling?.summary) {
        digestParts.push(rolling.summary.trim());
        uncovered = items.slice(archivedBoundaryIdx + 1, cut);
    }

    if (uncovered.length > 0) {
        const includeOriginHeader = archivedBoundaryIdx < 0;
        const deltaDigest = digestEarlier(uncovered, includeOriginHeader);
        if (deltaDigest) {
            digestParts.push(archivedBoundaryIdx >= 0 ? `#### 近期新增早期对话\n${deltaDigest}` : deltaDigest);
        }
    }

    return {
        messages: normalizedMessages,
        earlierDigest: digestParts.join('\n\n') || null,
        totalHistoryTokens,
        keptHistoryTokens: Math.max(0, used),
        droppedMessages: dropped.map(d => d.msg),
    };
}

/**
 * 早期对话的高信息密度确定性摘要（不调模型、零延迟，作为实时兜底及增量衔接）：
 * 1. 最初需求保留全部关键业务约束句子（不再只截首尾 200 token，解决 GAP-1）；
 * 2. 每一条后续用户请求用显著句提取（保留末尾或中段的命名/阈值规则，解决 GAP-2），
 *    并在充裕摘要预算内全部列出，不再硬卡 15 条上限（解决 GAP-4）；
 * 3. 提取早期助手回复中已确定的接口名、命名、方案与卡片信息（解决 GAP-3）。
 */
function digestEarlier(
    dropped: Array<{ msg: HistoryMessage; role: 'user' | 'assistant'; text: string }>,
    includeOrigin = true,
): string {
    const lines: string[] = [];
    let firstUserHandled = !includeOrigin;
    const turnEntries: Array<{ line: string; highPriority: boolean }> = [];

    for (let i = 0; i < dropped.length; i++) {
        const item = dropped[i];
        if (item.role === 'user') {
            if (!firstUserHandled) {
                firstUserHandled = true;
                lines.push(`最初需求：${extractSalientSentences(item.text, 900)}`);
            } else {
                const extracted = extractSalientSentences(item.text, 280);
                turnEntries.push({
                    line: `- [用户] ${extracted}`,
                    highPriority: HIGH_SIGNAL_RULE_RE.test(item.text),
                });
            }
        } else {
            const fact = extractAssistantDecision(item.text);
            if (fact) {
                turnEntries.push({
                    line: `- [已确定] ${fact}`,
                    highPriority: true,
                });
            }
        }
    }

    if (turnEntries.length > 0) {
        const header = includeOrigin ? '后续对话要点（按时间顺序）：' : '';
        const baseTokens = estimateTokens(lines.join('\n'));
        const remainingBudget = Math.max(1200, DETERMINISTIC_DIGEST_TOKEN_BUDGET - baseTokens);

        const selected = new Array<boolean>(turnEntries.length).fill(false);
        let used = 0;
        // 第一遍：优先锁定所有高价值规则、命名约定、阈值约束与助手已确定的技术事实（即使在 100 轮早期也不被日常微调挤掉）
        for (let i = turnEntries.length - 1; i >= 0; i--) {
            if (!turnEntries[i].highPriority) continue;
            const cost = estimateTokens(turnEntries[i].line);
            if (used + cost <= remainingBudget) {
                selected[i] = true;
                used += cost;
            }
        }
        // 第二遍：将剩余摘要空间分配给较近的常规微调对话
        for (let i = turnEntries.length - 1; i >= 0; i--) {
            if (selected[i]) continue;
            const cost = estimateTokens(turnEntries[i].line);
            if (used + cost <= remainingBudget) {
                selected[i] = true;
                used += cost;
            }
        }
        const omittedCount = selected.filter(ok => !ok).length;
        if (header) lines.push(header);
        if (omittedCount > 0) {
            lines.push(`- （另有 ${omittedCount} 条一般性调整记录已折叠，可通过 search_conversation 工具检索原文）`);
        }
        for (let i = 0; i < turnEntries.length; i++) {
            if (selected[i]) lines.push(turnEntries[i].line);
        }
    }

    return lines.join('\n');
}

/** 系统提示词里的「会话记忆」段落；没有可注入内容时返回 null */
export function formatSessionMemory(notes: SessionNote[], earlierDigest: string | null): string | null {
    if (notes.length === 0 && !earlierDigest) return null;
    const parts = [
        '## 会话记忆\n以下是本次会话中已经确定的事实与早期对话摘要。新的回复与编排必须严格遵守这些约束与约定；用户明确改变主意时以最新消息为准。若需要核对早期对话的精确原文细节，可调用 `search_conversation` 工具检索。',
    ];
    if (notes.length > 0) {
        const formatted = notes.map(n => {
            const tag = n.key ? `[${n.key}] ` : '';
            return `- ${tag}${n.text}`;
        });
        parts.push(`### 已固定的事实与约定\n${formatted.join('\n')}`);
    }
    if (earlierDigest) {
        parts.push(`### 早期对话摘要\n${earlierDigest}`);
    }
    return parts.join('\n\n');
}

export interface AppendNoteOptions {
    key?: string;
    category?: SessionNote['category'];
    source?: SessionNote['source'];
    pinnedMessageId?: string;
    now?: number;
}

/**
 * 追加或更新会话记忆：
 * - 若提供 `key`，同 key 的旧条目会被覆盖并移到末尾（适合命名规范、超时阈值等可演进的约定）；
 * - 否则按相同 text 去重；
 * - 超出上限时优先保留用户手动固定（`source === 'user'`）的条目，淘汰最早的自动条目。
 */
export function appendSessionNote(
    notes: SessionNote[],
    text: string,
    nowOrOptions?: number | AppendNoteOptions,
): SessionNote[] {
    const t = text.trim();
    if (!t) return notes;
    const opts: AppendNoteOptions = typeof nowOrOptions === 'number'
        ? { now: nowOrOptions }
        : (nowOrOptions ?? {});
    const now = opts.now ?? Date.now();
    const normKey = opts.key?.trim() ? opts.key.trim() : undefined;

    const next = notes.filter(n => {
        if (normKey && n.key === normKey) return false;
        return n.text !== t;
    });
    next.push({
        id: `note_${now}_${Math.random().toString(36).slice(2, 6)}`,
        text: t,
        at: now,
        ...(normKey ? { key: normKey } : {}),
        ...(opts.category ? { category: opts.category } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.pinnedMessageId ? { pinnedMessageId: opts.pinnedMessageId } : {}),
    });

    if (next.length <= MAX_SESSION_NOTES) return next;
    // 超出上限时优先淘汰非用户固定的最旧条目
    while (next.length > MAX_SESSION_NOTES) {
        const idx = next.findIndex(n => n.source !== 'user');
        if (idx >= 0) next.splice(idx, 1);
        else next.shift();
    }
    return next;
}

// ─── L2 后台 LLM 结构化增量压缩提示词生成 ─────────────────────────────────────

export const COMPACTION_SYSTEM_PROMPT = `你是会话记忆压缩器。请把给定的工作流编排对话压缩为高密度、零废话的结构化中文摘要，供后续轮次的 AI 编排助手读取。
必须保留所有具体的业务规则、数值阈值（如超时时间、金额条件）、命名前缀/标识符、接口路径（URI / HTTP 方法）、已确认的技术选型、已应用或被用户拒绝的方案，以及尚未完成的待办事项。
严禁编造对话中未出现的信息；不要输出寒暄、解释或代码块围栏外的多余文字。

严格按以下 Markdown 小节输出（某小节无内容时写「无」）：
#### 业务目标与范围
#### 关键约束与命名约定
#### 已确定的技术细节与参数
#### 已应用的变更与被拒绝的方案
#### 待办与未决问题`;

/** 构建发送给后台压缩模型的增量摘要请求消息 */
export function buildCompactionPrompt(
    messagesToCompact: HistoryMessage[],
    previousSummary?: string | null,
): Message[] {
    const transcript = messagesToCompact
        .filter(isHistoryEligible)
        .map((m, idx) => {
            const roleLabel = m.role === 'user' ? '用户' : '助手';
            const content = clipMiddle(modelTextOf(m), 2500);
            return `[#${idx + 1} ${roleLabel}]\n${content}`;
        })
        .join('\n\n---\n\n');

    const userParts: string[] = [];
    if (previousSummary && previousSummary.trim()) {
        userParts.push(`### 此前已归档的早期摘要\n${previousSummary.trim()}`);
        userParts.push(`### 新增需要并入摘要的对话片段\n${transcript}`);
        userParts.push('请将「新增需要并入摘要的对话片段」合并进「此前已归档的早期摘要」，输出更新后的完整结构化摘要。若新片段推翻了旧决定，以新片段为准。');
    } else {
        userParts.push(`### 需要压缩的早期对话记录\n${transcript}`);
        userParts.push('请将以上对话压缩为结构化摘要。');
    }

    return [
        { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
        { role: 'user', content: userParts.join('\n\n') },
    ];
}

// ─── L4 完整对话原文检索（供 search_conversation 工具按需取回细节） ──────────

export interface TranscriptSearchHit {
    turnIndex: number;
    messageId: string;
    role: 'user' | 'assistant';
    snippet: string;
    score: number;
}

/**
 * 在完整会话消息（L4）中按关键词/短语检索原文片段。
 * 支持空格分隔的多关键词（大小写不敏感）以及中文连续词组回退匹配。
 */
export function searchConversationTranscript(
    messages: HistoryMessage[],
    query: string,
    limit = 5,
): TranscriptSearchHit[] {
    const q = query.trim().toLowerCase();
    const eligible = messages.filter(isHistoryEligible);
    if (!q) {
        // 空查询时返回最初 2 条与最近几条摘要概览
        return eligible.slice(0, Math.min(limit, eligible.length)).map((m, idx) => ({
            turnIndex: idx + 1,
            messageId: m.id,
            role: m.role,
            snippet: clipMiddle(stripDiagrams(m.modelContent ?? m.content).trim(), 300),
            score: 1,
        }));
    }

    const terms = q.split(/\s+/).filter(Boolean);
    // 对中文长查询补充 2-gram 切分，提升模糊召回率
    const cjkBigrams: string[] = [];
    for (const term of terms) {
        const cjkSeqs = term.match(/[\u3400-\u9fff]{2,}/g) ?? [];
        for (const seq of cjkSeqs) {
            for (let i = 0; i < seq.length - 1; i++) {
                cjkBigrams.push(seq.slice(i, i + 2));
            }
        }
    }

    const scored: TranscriptSearchHit[] = [];
    eligible.forEach((m, idx) => {
        const full = stripDiagrams(m.modelContent ?? m.content).trim();
        const hay = `${full}\n${m.memo ?? ''}`.toLowerCase();
        let score = 0;
        let firstPos = -1;

        for (const term of terms) {
            let pos = hay.indexOf(term);
            if (pos >= 0 && (firstPos < 0 || pos < firstPos)) firstPos = pos;
            while (pos >= 0) {
                score += 10;
                pos = hay.indexOf(term, pos + term.length);
            }
        }
        if (score === 0 && cjkBigrams.length > 0) {
            let bigramHits = 0;
            for (const bg of cjkBigrams) {
                const pos = hay.indexOf(bg);
                if (pos >= 0) {
                    bigramHits++;
                    if (firstPos < 0 || pos < firstPos) firstPos = pos;
                }
            }
            // 至少命中一半二元组才计入结果，避免噪声
            if (bigramHits >= Math.max(1, Math.ceil(cjkBigrams.length * 0.4))) {
                score = bigramHits * 2;
            }
        }

        if (score > 0) {
            let snippet: string;
            if (full.length <= 420) {
                snippet = full;
            } else {
                const center = Math.max(0, Math.min(firstPos >= 0 ? firstPos : 0, full.length - 1));
                const start = Math.max(0, center - 160);
                const end = Math.min(full.length, start + 420);
                snippet = `${start > 0 ? '…' : ''}${full.slice(start, end)}${end < full.length ? '…' : ''}`;
            }
            scored.push({
                turnIndex: idx + 1,
                messageId: m.id,
                role: m.role,
                snippet,
                score,
            });
        }
    });

    scored.sort((a, b) => (b.score - a.score) || (a.turnIndex - b.turnIndex));
    return scored.slice(0, Math.max(1, Math.min(limit, 10)));
}

/** 格式化原文检索结果为工具返回文本 */
export function formatTranscriptSearchResults(
    messages: HistoryMessage[],
    query: string,
    limit = 5,
): string {
    const hits = searchConversationTranscript(messages, query, limit);
    if (hits.length === 0) {
        return `未在本次会话的完整对话记录中找到与「${query}」匹配的原文片段。可尝试换用更短的关键词。`;
    }
    const lines = [`在完整对话记录（共 ${messages.filter(isHistoryEligible).length} 条消息）中找到 ${hits.length} 条匹配片段：`];
    for (const h of hits) {
        const who = h.role === 'user' ? '用户' : '助手';
        lines.push(`\n[#${h.turnIndex} ${who}] ${h.snippet}`);
    }
    return lines.join('\n');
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
