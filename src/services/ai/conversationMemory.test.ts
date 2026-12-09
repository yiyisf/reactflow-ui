import { describe, it, expect } from 'vitest';
import {
    appendSessionNote,
    buildModelHistory,
    clipMiddle,
    compactToolResults,
    estimateTokens,
    formatSessionMemory,
    MAX_SESSION_NOTES,
    modelTextOf,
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

describe('estimateTokens', () => {
    it('counts CJK characters one each and Latin text four characters each', () => {
        expect(estimateTokens('')).toBe(0);
        expect(estimateTokens('工作流')).toBe(3);
        expect(estimateTokens('abcdefgh')).toBe(2);
    });
});

describe('clipMiddle', () => {
    it('keeps short text unchanged and clips the middle of long text', () => {
        expect(clipMiddle('短文本', 100)).toBe('短文本');
        const long = `开头${'中'.repeat(1000)}结尾`;
        const clipped = clipMiddle(long, 100);
        expect(clipped.startsWith('开头')).toBe(true);
        expect(clipped.endsWith('结尾')).toBe(true);
        expect(clipped).toContain('中间内容已省略');
        expect(estimateTokens(clipped)).toBeLessThan(150);
    });
});

describe('modelTextOf', () => {
    it('prefers modelContent, appends the card memo and strips mermaid diagrams', () => {
        expect(modelTextOf(msg('1', 'user', '两级', { modelContent: '关于「审批几级」，我选两级' }))).toBe('关于「审批几级」，我选两级');
        expect(modelTextOf(msg('2', 'assistant', '请选择', { memo: '向用户提问「审批几级」' }))).toContain('[界面卡片] 向用户提问「审批几级」');
        const withDiagram = modelTextOf(msg('3', 'assistant', '已应用。\n\n```mermaid\nflowchart TD\nA-->B\n```'));
        expect(withDiagram).toContain('[流程图已省略]');
        expect(withDiagram).not.toContain('flowchart');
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

    it('folds turns beyond the budget into a digest that keeps the original request', () => {
        const h = buildModelHistory(conversation(40), 2000);
        expect(h.earlierDigest).not.toBeNull();
        expect(h.earlierDigest).toContain('最初需求：需求0');
        // 最近的对话原样保留，且以用户消息开头
        expect(h.messages[0].role).toBe('user');
        expect(h.messages[h.messages.length - 1].content).toContain('回复39');
        const keptTokens = h.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
        expect(keptTokens).toBeLessThanOrEqual(2000);
        // 每条早期请求都出现在摘要里（不超过列出上限时）或被计数
        expect(h.earlierDigest).toMatch(/需求\d+/);
    });

    it('lists at most 15 earlier requests and counts the rest', () => {
        const h = buildModelHistory(conversation(60), 500);
        expect(h.earlierDigest).toMatch(/另有 \d+ 条更早的请求未列出/);
    });

    it('always keeps the last message even if it alone exceeds the budget', () => {
        const h = buildModelHistory([msg('u', 'user', '丙'.repeat(5000))], 100);
        expect(h.messages).toHaveLength(1);
        expect(h.messages[0].content).toContain('中间内容已省略');
    });
});

describe('session notes', () => {
    it('dedupes by text, moves the repeat to the end and caps the list', () => {
        let notes = appendSessionNote([], 'A', 1);
        notes = appendSessionNote(notes, 'B', 2);
        notes = appendSessionNote(notes, 'A', 3);
        expect(notes.map(n => n.text)).toEqual(['B', 'A']);
        for (let i = 0; i < MAX_SESSION_NOTES + 5; i++) notes = appendSessionNote(notes, `n${i}`, i);
        expect(notes).toHaveLength(MAX_SESSION_NOTES);
        expect(appendSessionNote(notes, '   ')).toBe(notes);
    });

    it('formats notes and digest into a prompt section, or null when empty', () => {
        expect(formatSessionMemory([], null)).toBeNull();
        const text = formatSessionMemory([{ id: '1', text: '用户拒绝了变更方案', at: 1 }], '最初需求：建审批流');
        expect(text).toContain('## 会话记忆');
        expect(text).toContain('- 用户拒绝了变更方案');
        expect(text).toContain('最初需求：建审批流');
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
        // 再压一次不变
        const once = history[3].content;
        compactToolResults(history);
        expect(history[3].content).toBe(once);
    });
});
