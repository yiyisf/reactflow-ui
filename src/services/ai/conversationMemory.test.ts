import { describe, it, expect } from 'vitest';
import {
    appendSessionNote,
    buildCompactionPrompt,
    buildModelHistory,
    clipMiddle,
    compactToolResults,
    estimateTokens,
    extractSalientSentences,
    formatSessionMemory,
    formatTranscriptSearchResults,
    inferModelContextWindow,
    isHistoryEligible,
    MAX_SESSION_NOTES,
    modelTextOf,
    resolveMemoryBudgets,
    searchConversationTranscript,
    type HistoryMessage,
} from './conversationMemory';
import type { Message } from './protocolAdapter';

const msg = (id: string, role: 'user' | 'assistant', content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
    ({ id, role, content, ...extra });

/** n 轮对话，每条约 tokensEach 个估算 token */
function conversation(turns: number, tokensEach = 100): HistoryMessage[] {
    const out: HistoryMessage[] = [msg('welcome', 'assistant', '你好')];
    for (let i = 0; i < turns; i++) {
        out.push(msg(`u${i}`, 'user', `需求${i}：${'甲'.repeat(tokensEach)}`));
        out.push(msg(`a${i}`, 'assistant', `回复${i}：${'乙'.repeat(tokensEach)}`));
    }
    return out;
}

describe('estimateTokens & resolveMemoryBudgets', () => {
    it('counts CJK characters one each, Latin text four characters each, and respects calibrationRatio', () => {
        expect(estimateTokens('')).toBe(0);
        expect(estimateTokens('工作流')).toBe(3);
        expect(estimateTokens('abcdefgh')).toBe(2);
        expect(estimateTokens('工作流', 1.5)).toBe(5);
    });

    it('infers model context windows and scales historyBudget proportionally', () => {
        expect(inferModelContextWindow('claude-sonnet-4-6')).toBe(200000);
        expect(inferModelContextWindow('gpt-4o')).toBe(128000);
        const budgets = resolveMemoryBudgets({ historyRatio: 0.25 }, 'claude-sonnet-4-6');
        expect(budgets.historyBudget).toBe(50000);
        expect(budgets.systemPromptBudget).toBeGreaterThan(100000);
    });
});

describe('clipMiddle & extractSalientSentences', () => {
    it('keeps short text unchanged and clips the middle of long text', () => {
        expect(clipMiddle('短文本', 100)).toBe('短文本');
        const long = `开头${'中'.repeat(1000)}结尾`;
        const clipped = clipMiddle(long, 100);
        expect(clipped.startsWith('开头')).toBe(true);
        expect(clipped.endsWith('结尾')).toBe(true);
        expect(clipped).toContain('中间内容已省略');
        expect(estimateTokens(clipped)).toBeLessThan(150);
    });

    it('extracts middle constraint sentences instead of dropping them', () => {
        const filler = '这是一段常规背景铺垫文字。'.repeat(15);
        const text = `请设计审批流。${filler}超过48小时未审批必须自动驳回。${filler}最后发送站内通知。`;
        const extracted = extractSalientSentences(text, 160);
        expect(extracted).toContain('超过48小时未审批必须自动驳回');
    });
});

describe('modelTextOf & isHistoryEligible', () => {
    it('prefers modelContent, appends stepNotes / toolTrace / memo, and strips mermaid diagrams', () => {
        expect(modelTextOf(msg('1', 'user', '两级', { modelContent: '关于「审批几级」，我选两级' }))).toBe('关于「审批几级」，我选两级');
        const rich = modelTextOf(msg('2', 'assistant', '请选择', {
            stepNotes: ['先检查入参契约'],
            toolTrace: [{ tool: 'validate_workflow', summary: '0 个错误' }],
            memo: '向用户提问「审批几级」',
        }));
        expect(rich).toContain('[过程分析] 先检查入参契约');
        expect(rich).toContain('[已调用工具] validate_workflow: 0 个错误');
        expect(rich).toContain('[界面卡片] 向用户提问「审批几级」');

        const withDiagram = modelTextOf(msg('3', 'assistant', '已应用。\n\n```mermaid\nflowchart TD\nA-->B\n```'));
        expect(withDiagram).toContain('[流程图已省略]');
        expect(withDiagram).not.toContain('flowchart');
    });

    it('filters out error and empty aborted placeholder messages', () => {
        expect(isHistoryEligible(msg('welcome', 'assistant', '欢迎'))).toBe(false);
        expect(isHistoryEligible(msg('e1', 'assistant', '**出错了**：服务繁忙', { status: 'error' }))).toBe(false);
        expect(isHistoryEligible(msg('a1', 'assistant', '（已中止）', { status: 'aborted' }))).toBe(false);
        expect(isHistoryEligible(msg('a2', 'assistant', '已完成第一部分说明\n\n（已中止）', { status: 'aborted' }))).toBe(true);
    });
});

describe('buildModelHistory', () => {
    it('keeps a short conversation verbatim without a digest', () => {
        const h = buildModelHistory(conversation(3));
        expect(h.earlierDigest).toBeNull();
        expect(h.messages).toHaveLength(6);
        expect(h.messages[0]).toMatchObject({ role: 'user' });
        expect(h.messages[0].content).toContain('需求0');
    });

    it('folds turns beyond the budget into a salient digest that retains original request and assistant decisions', () => {
        const turns = conversation(40);
        turns[4] = msg('a1', 'assistant', '已确定通知接口采用 notify_v2（HTTP POST /api/notify）。');
        const h = buildModelHistory(turns, 2000);
        expect(h.earlierDigest).not.toBeNull();
        expect(h.earlierDigest).toContain('最初需求：需求0');
        expect(h.earlierDigest).toContain('notify_v2');
        expect(h.messages[0].role).toBe('user');
        expect(h.messages[h.messages.length - 1].content).toContain('回复39');
        const keptTokens = h.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
        expect(keptTokens).toBeLessThanOrEqual(2000);
    });

    it('folds ultra-long 120-turn conversations within digest budget and points to search_conversation', () => {
        const h = buildModelHistory(conversation(120, 120), 500);
        expect(h.earlierDigest).toContain('search_conversation');
    });

    it('splices L2 rollingSummary up to boundaryMessageId and appends only uncovered delta', () => {
        const turns = conversation(10, 80);
        const h = buildModelHistory(turns, 500, {
            rollingSummary: {
                summary: '#### 业务目标与范围\n归档摘要：早期确定了订单超时48h驳回',
                boundaryMessageId: 'a5',
                updatedAt: 1,
                coveredCount: 12,
            },
        });
        expect(h.earlierDigest).toContain('归档摘要：早期确定了订单超时48h驳回');
        expect(h.earlierDigest).not.toContain('需求2：');
        expect(h.earlierDigest).toContain('需求6：');
    });

    it('always keeps the last message even if it alone exceeds the budget', () => {
        const h = buildModelHistory([msg('u', 'user', '丙'.repeat(5000))], 100);
        expect(h.messages).toHaveLength(1);
        expect(h.messages[0].content).toContain('中间内容已省略');
    });
});

describe('session notes & L4 transcript search', () => {
    it('dedupes by text, overwrites by key, and protects user-pinned notes on overflow', () => {
        let notes = appendSessionNote([], '前缀 ord_', { key: 'prefix', source: 'tool', now: 1 });
        notes = appendSessionNote(notes, '用户固定规则', { source: 'user', now: 2 });
        notes = appendSessionNote(notes, '前缀 pay_', { key: 'prefix', source: 'tool', now: 3 });
        expect(notes.map(n => n.text)).toEqual(['用户固定规则', '前缀 pay_']);

        for (let i = 0; i < MAX_SESSION_NOTES + 5; i++) {
            notes = appendSessionNote(notes, `auto_${i}`, { source: 'tool', now: 10 + i });
        }
        expect(notes).toHaveLength(MAX_SESSION_NOTES);
        expect(notes.some(n => n.text === '用户固定规则')).toBe(true);
    });

    it('formats notes with keys and digest into a prompt section', () => {
        expect(formatSessionMemory([], null)).toBeNull();
        const text = formatSessionMemory(
            [{ id: '1', key: 'naming', text: '引用名统一加 ord_ 前缀', at: 1 }],
            '最初需求：建审批流',
        );
        expect(text).toContain('## 会话记忆');
        expect(text).toContain('- [naming] 引用名统一加 ord_ 前缀');
        expect(text).toContain('最初需求：建审批流');
    });

    it('searches full L4 transcript by keywords and CJK bigrams', () => {
        const history: HistoryMessage[] = [
            msg('u1', 'user', '第一轮：订单金额大于一万时走财务总监审批'),
            msg('a1', 'assistant', '好的，已配置 notify_v2 回调服务地址 /api/v2/callback'),
            msg('e1', 'assistant', '**出错了**：HTTP 500', { status: 'error' }),
        ];
        const hits = searchConversationTranscript(history, 'notify_v2 /api/v2');
        expect(hits).toHaveLength(1);
        expect(hits[0].snippet).toContain('/api/v2/callback');

        const cjkHits = searchConversationTranscript(history, '财务总监');
        expect(cjkHits[0].snippet).toContain('金额大于一万');

        const formatted = formatTranscriptSearchResults(history, '不存在的词xyz');
        expect(formatted).toContain('未在本次会话');
    });

    it('builds incremental compaction prompts', () => {
        const prompt = buildCompactionPrompt([msg('u1', 'user', '建审批流')], '#### 业务目标与范围\n旧摘要');
        expect(prompt[0].role).toBe('system');
        expect(prompt[1].content).toContain('此前已归档的早期摘要');
        expect(prompt[1].content).toContain('建审批流');
    });
});

describe('compactToolResults', () => {
    it('compacts long tool results from earlier steps only, keeping call / result pairing', () => {
        const big = `工作流完整定义：${'{"a":1}'.repeat(2000)}`;
        const history: Message[] = [
            { role: 'system', content: 's' },
            { role: 'user', content: 'u' },
            { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'get_workflow_state', args: {} }] },
            { role: 'tool', content: big, tool_call_id: 't1' },
            { role: 'assistant', content: '', tool_calls: [{ id: 't2', name: 'validate_workflow', args: {} }] },
            { role: 'tool', content: big, tool_call_id: 't2' },
        ];
        compactToolResults(history);
        expect(history[3].content.startsWith('[已压缩]')).toBe(true);
        expect(history[3].content).toContain('get_workflow_state');
        expect(history[3].tool_call_id).toBe('t1');
        expect(history[5].content).toBe(big);
        const once = history[3].content;
        compactToolResults(history);
        expect(history[3].content).toBe(once);
    });
});
