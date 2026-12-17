/**
 * 长会话记忆端到端评估与验证（40 轮 & 100 轮高压预算测试）：
 * 验证升级后的分层记忆架构（L1 自适应最近原文 + L2 LLM 增量滚动摘要/高信息密度提取 +
 * L3 固定事实 remember_session_fact + L4 原文检索 search_conversation + 错误/中止隔离 + 中间推理与工具痕迹保留）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { AgentRunner } from './agentRunner';
import type { AgentRunnerStores } from './agentRunner';
import useAiStore from '../../store/aiStore';
import useWorkflowStore from '../../store/workflowStore';
import useLibraryStore from '../../store/libraryStore';
import { toolRegistry } from './toolRegistry';
import type { StreamEvent, Message } from './protocolAdapter';
import type { AgentRequest } from './transport';
import { estimateTokens } from './conversationMemory';
import { SYSTEM_CACHE_BOUNDARY, buildSystemPrompt } from './systemPrompt';
import { classifyIntent } from './intentClassifier';

const stores: AgentRunnerStores = { aiStore: useAiStore, libraryStore: useLibraryStore, toolRegistry };

function scripted(replyFor: (turn: number, req: AgentRequest) => StreamEvent[] | string) {
    const seen: AgentRequest[] = [];
    let turn = 0;
    const stream = async function* (req: AgentRequest): AsyncGenerator<StreamEvent> {
        seen.push(req);
        const out = replyFor(turn++, req);
        if (typeof out === 'string') {
            yield { type: 'text', content: out };
            yield { type: 'done' };
        } else {
            for (const ev of out) yield ev;
        }
    };
    return { transport: { type: 'custom' as const, stream }, seen };
}

const payloadText = (req: AgentRequest) => req.messages.map((m: Message) => m.content).join('\n');

// 关键业务事实（Needles）
const NEEDLE_MID_OF_FIRST = '超过48小时未审批自动驳回';          // 第 1 轮长需求的中段
const NEEDLE_FREE_TEXT_PREF = '任务引用名统一加 ord_ 前缀';       // 第 3 轮自由文本偏好，排在 120 字之后
const NEEDLE_ASSISTANT_FACT = 'notify_v2';                       // 第 5 轮助手确定的事实
const NEEDLE_LATE_REQUEST = '金额大于一万时走总监审批';           // 第 8 轮用户请求
const NEEDLE_DEEP_TURN_45 = '跨境订单必须补充海关申报编码';       // 第 46 轮用户新增约束（100 轮测试）

function userTurn(i: number): string {
    const filler = '这里是对业务背景的补充说明，包括上下游系统、数据口径和异常处理要求。'.repeat(6);
    if (i === 0) return `帮我设计一个订单审批流程。${filler}${NEEDLE_MID_OF_FIRST}。${filler}最后需要通知下单人。`;
    if (i === 2) return `${'先说明一下我们团队的命名与编码约定，后续所有修改都要遵守，'.repeat(5)}${NEEDLE_FREE_TEXT_PREF}。`;
    if (i === 7) return `再加一条规则：${NEEDLE_LATE_REQUEST}。`;
    if (i === 45) return `补充国际业务要求：${NEEDLE_DEEP_TURN_45}。`;
    return `第${i}轮：请微调步骤说明，${filler.slice(0, 60)}`;
}

function assistantTurn(i: number): string {
    const body = '我理解你的需求，下面是调整说明与理由，包括每个步骤的输入输出和异常分支的处理方式。'.repeat(18);
    if (i === 4) return `已确定通知服务使用 ${NEEDLE_ASSISTANT_FACT}（HTTP POST /api/notify）。${body}`;
    return `第${i}轮回复：${body}`;
}

async function runLongSession(turns: number, historyTokenBudget = 4000) {
    // 故意传入较紧的 historyTokenBudget=4000，强制绝大多数早期轮次被挤出 L1 原文窗口，严格检验压缩与记忆保留质量
    const { transport, seen } = scripted(t => assistantTurn(t));
    useAiStore.getState().setConfig({ apiKey: '', transport });
    const runner = new AgentRunner(() => ({ historyTokenBudget }), stores);
    for (let i = 0; i < turns; i++) await runner.send(userTurn(i));
    await runner.send('现在把整个流程从头到尾复述一遍，确认所有约定都还在。');
    return seen[seen.length - 1];
}

describe('长会话记忆修复验证（40 轮高压压缩 & 100 轮超长对话）', () => {
    beforeEach(() => {
        useAiStore.getState().clearMessages();
        useWorkflowStore.getState().createBlankWorkflow('eval_wf');
        useLibraryStore.getState().clearLibrary();
        toolRegistry.setTools([]);
    });

    it('自适应窗口预算：128k 模型默认保留充足最近原文，紧预算下平滑折叠早期对话', async () => {
        const last = await runLongSession(40, 4000);
        const nonSystem = last.messages.filter(m => m.role !== 'system');
        const verbatimUserTurns = nonSystem.filter(m => m.role === 'user').length - 1;
        const historyTokens = nonSystem.reduce((n, m) => n + estimateTokens(m.content), 0);
        expect(verbatimUserTurns).toBeLessThan(10);
        expect(historyTokens).toBeLessThanOrEqual(4500);
    });

    it('[FIXED GAP-1] 最初需求中段的硬性约束在 40 轮压缩后完整保留', async () => {
        const last = await runLongSession(40, 4000);
        expect(payloadText(last)).toContain('帮我设计一个订单审批流程');
        expect(payloadText(last)).toContain(NEEDLE_MID_OF_FIRST);
    });

    it('[FIXED GAP-2] 排在 120 字之后的自由文本命名约定在压缩后完整保留', async () => {
        const last = await runLongSession(40, 4000);
        expect(payloadText(last)).toContain(NEEDLE_FREE_TEXT_PREF);
    });

    it('[FIXED GAP-3] 早期助手确定的服务标识与接口事实在压缩后完整保留', async () => {
        const last = await runLongSession(40, 4000);
        expect(payloadText(last)).toContain(NEEDLE_ASSISTANT_FACT);
    });

    it('[FIXED GAP-4] 中期第 8 轮新增规则不被吞掉，100 轮内全部关键约束均召回', async () => {
        const last100 = await runLongSession(100, 4000);
        const text = payloadText(last100);
        expect(text).toContain(NEEDLE_MID_OF_FIRST);
        expect(text).toContain(NEEDLE_FREE_TEXT_PREF);
        expect(text).toContain(NEEDLE_ASSISTANT_FACT);
        expect(text).toContain(NEEDLE_LATE_REQUEST);
        expect(text).toContain(NEEDLE_DEEP_TURN_45);
    });

    it('[FIXED GAP-5 & L4] remember_session_fact 主动记录自由文本约定（支持同 key 更新），search_conversation 按需取回早期精确原文', async () => {
        let step = 0;
        const { transport, seen } = scripted((_t, req) => {
            step++;
            if (step === 1) {
                return [
                    {
                        type: 'tool_call',
                        id: 'tc_rem_1',
                        name: 'remember_session_fact',
                        args: { fact: '所有任务引用名加 ord_ 前缀', key: 'naming_prefix', category: 'preference' },
                    },
                ];
            }
            if (step === 2) return '已记住 ord_ 命名规范。';
            if (step === 3) {
                return [
                    {
                        type: 'tool_call',
                        id: 'tc_rem_2',
                        name: 'remember_session_fact',
                        args: { fact: '所有任务引用名改为 pay_ 前缀', key: 'naming_prefix', category: 'preference' },
                    },
                ];
            }
            if (step === 4) return '已更新为 pay_ 前缀。';
            if (step === 5) {
                return [
                    {
                        type: 'tool_call',
                        id: 'tc_search_1',
                        name: 'search_conversation',
                        args: { query: '神秘暗号7788' },
                    },
                ];
            }
            // step === 6: 验证工具返回了第 1 轮里的精确原文
            const toolMsg = req.messages.find(m => m.role === 'tool' && m.tool_call_id === 'tc_search_1');
            expect(toolMsg?.content).toContain('神秘暗号7788');
            return '已查到早先的暗号原文。';
        });

        useAiStore.getState().setConfig({ apiKey: '', transport });
        const runner = new AgentRunner(() => ({ historyTokenBudget: 400 }), stores);

        await runner.send('记住团队规范：引用名用 ord_ 前缀，顺便记一下神秘暗号7788');
        expect(useAiStore.getState().sessionNotes).toHaveLength(1);
        expect(useAiStore.getState().sessionNotes[0].text).toContain('ord_');

        await runner.send('改一下主意，引用名前缀换成 pay_');
        // 同 key 覆盖而非重复堆积
        expect(useAiStore.getState().sessionNotes).toHaveLength(1);
        expect(useAiStore.getState().sessionNotes[0].text).toContain('pay_');

        await runner.send('帮我查一下最早提过的暗号是什么');
        // 系统提示词始终携带更新后的 L3 事实
        expect(seen[seen.length - 1].messages[0].content).toContain('[naming_prefix] 所有任务引用名改为 pay_ 前缀');
    });

    it('[FIXED GAP-6] 出错与中止的占位文字不进入后续模型历史，且不丢失失败那轮的用户原始输入', async () => {
        const failing = async function* (): AsyncGenerator<StreamEvent> {
            yield { type: 'error', message: 'HTTP 529 overloaded' };
        };
        useAiStore.getState().setConfig({ apiKey: '', transport: { type: 'custom', stream: failing } });
        const runner = new AgentRunner(() => ({}), stores);
        await runner.send('第一条需求：必须校验库存');

        const { transport, seen } = scripted(() => 'ok');
        useAiStore.getState().setConfig({ apiKey: '', transport });
        await runner.send('第二条：再加短信通知');

        const sent = payloadText(seen[0]);
        expect(sent).not.toContain('出错了');
        expect(sent).toContain('第一条需求：必须校验库存');
        expect(sent).toContain('第二条：再加短信通知');
    });

    it('[L2 LLM 增量压缩] compactHistory 生成结构化滚动摘要并在后续轮次按增量边界合并', async () => {
        const { transport, seen } = scripted((_t, req) => {
            const sys = req.messages[0]?.content ?? '';
            if (sys.includes('会话记忆压缩器')) {
                return [
                    '#### 业务目标与范围\n构建跨境订单履约与风控审批流',
                    '#### 关键约束与命名约定\n- 超时 48 小时自动驳回\n- 引用名统一使用 ord_ 前缀',
                    '#### 已确定的技术细节与参数\n- 通知服务采用 notify_v2 (POST /api/notify)',
                    '#### 已应用的变更与被拒绝的方案\n无',
                    '#### 待办与未决问题\n待补充海关申报步骤',
                ].join('\n');
            }
            return '正常回复：已完成调整。';
        });

        useAiStore.getState().setConfig({ apiKey: '', transport });
        const runner = new AgentRunner(() => ({ historyTokenBudget: 1200 }), stores);

        for (let i = 0; i < 6; i++) {
            await runner.send(userTurn(i));
        }

        const compacted = await runner.compactHistory({ force: true });
        expect(compacted).toBe(true);
        const summaryState = useAiStore.getState().rollingSummary;
        expect(summaryState).not.toBeNull();
        expect(summaryState?.summary).toContain('跨境订单履约与风控审批流');
        expect(summaryState?.coveredCount).toBeGreaterThan(4);

        await runner.send('在这个基础上增加海关申报步骤');
        const lastPrompt = payloadText(seen[seen.length - 1]);
        expect(lastPrompt).toContain('跨境订单履约与风控审批流');
        expect(lastPrompt).toContain('notify_v2');
    });

    it('[Review #8] 强制压缩（force=true）自动跳过 error / 空中止消息，确保 boundaryMessageId 始终命中有效历史', async () => {
        const { transport, seen } = scripted((_t, req) => {
            const sys = req.messages[0]?.content ?? '';
            if (sys.includes('会话记忆压缩器')) {
                return [
                    '#### 业务目标与范围\n含错误插曲的订单流归档',
                    '#### 关键约束与命名约定\n- 失败重试上限 3 次',
                    '#### 已确定的技术细节与参数\n无',
                    '#### 已应用的变更与被拒绝的方案\n无',
                    '#### 待办与未决问题\n无',
                ].join('\n');
            }
            return '正常回复';
        });

        useAiStore.getState().setConfig({ apiKey: '', transport });
        const runner = new AgentRunner(() => ({ historyTokenBudget: 4000 }), stores);

        // 先构造 3 轮有效对话（6 条有效消息），紧接着插入一条失败占位消息，再补 2 轮有效对话（共 10 条有效消息）
        // 若按未过滤列表切片，第 (total - 4 - 1) 个位置恰好落在 status='error' 消息上！
        for (let i = 0; i < 3; i++) await runner.send(`早期需求 ${i}`);
        const errId = useAiStore.getState().addMessage({
            role: 'assistant',
            content: '**出错了**：网关超时',
            status: 'error',
        });
        for (let i = 3; i < 5; i++) await runner.send(`近期需求 ${i}`);

        const compacted = await runner.compactHistory({ force: true });
        expect(compacted).toBe(true);
        const rolling = useAiStore.getState().rollingSummary;
        expect(rolling?.boundaryMessageId).not.toBe(errId);

        await runner.send('验证归档摘要是否正常注入');
        const lastPrompt = payloadText(seen[seen.length - 1]);
        expect(lastPrompt).toContain('含错误插曲的订单流归档');
        expect(lastPrompt).toContain('失败重试上限 3 次');
    });

    it('[FIXED R4/R5/R6/R7/R8] 保留多步中间分析与工具痕迹、总预算防溢出、追问继承意图、静态前缀缓存分界', async () => {
        let call = 0;
        const { transport, seen } = scripted(() => {
            call++;
            if (call === 1) {
                return [
                    { type: 'text', content: '第一步分析：先校验当前画布状态以确认空节点问题。' },
                    { type: 'tool_call', id: 'c1', name: 'validate_workflow', args: {} },
                ];
            }
            if (call === 2) {
                return [{ type: 'text', content: '最终结论：当前画布尚无任务节点。' }, { type: 'done' }];
            }
            return '后续轮次回复';
        });

        useAiStore.getState().setConfig({ apiKey: '', transport });
        const runner = new AgentRunner(() => ({}), stores);
        await runner.send('帮我排查一下当前工作流');

        const msgs = useAiStore.getState().messages;
        const assistantMsg = msgs[msgs.length - 1];
        expect(assistantMsg.content).toBe('最终结论：当前画布尚无任务节点。');
        expect(assistantMsg.stepNotes).toEqual(['第一步分析：先校验当前画布状态以确认空节点问题。']);
        expect(assistantMsg.toolTrace?.[0].tool).toBe('validate_workflow');

        // 下一轮发送时，模型能看到上一轮的 [过程分析] 与 [已调用工具]
        await runner.send('继续按刚才说的处理');
        const nextReqText = payloadText(seen[seen.length - 1]);
        expect(nextReqText).toContain('[过程分析] 第一步分析');
        expect(nextReqText).toContain('[已调用工具] validate_workflow');
        // R8：系统提示词带静态/动态缓存分界标记
        expect(seen[seen.length - 1].messages[0].content).toContain(SYSTEM_CACHE_BOUNDARY);

        // R6：多轮追问「继续」继承上一轮意图而非判为 VAGUE
        expect(classifyIntent('继续', 'VISUALIZE')).toBe('VISUALIZE');
        expect(classifyIntent('按刚才说的画出来', 'VISUALIZE')).toBe('VISUALIZE');

        // R5：系统提示词超预算保护
        const hugeLibrary = Array.from({ length: 80 }, (_, idx) => ({
            workflowName: `std_flow_${idx}`,
            workflowLevel: 'L2' as const,
            version: '1',
            description: '用于预算收缩测试的标准子工作流条目描述文字'.repeat(3),
            tags: ['测试', '预算'],
        }));
        const shrunkPrompt = buildSystemPrompt(
            '画出完整业务流程图',
            {
                workflowDef: {
                    name: 'big_wf',
                    version: 1,
                    tasks: Array.from({ length: 30 }, (_, k) => ({
                        name: `task_${k}`,
                        taskReferenceName: `task_ref_${k}`,
                        type: 'SIMPLE' as const,
                        inputParameters: { payload: 'x'.repeat(200) },
                    })),
                },
                edges: [],
                selectedTask: null,
                executionData: null,
                mode: 'edit',
                workflowInstance: null,
                taskMap: {},
                validationResults: { errors: [], warnings: [], isValid: true },
            },
            hugeLibrary,
            { maxPromptTokens: 6500 },
        );
        expect(estimateTokens(shrunkPrompt)).toBeLessThan(7000);
    });
});
