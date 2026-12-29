/**
 * AI Store — state management for AI workflow assistant
 *
 * Manages: conversation history, layered session memory (rolling summary + pinned facts),
 * multi-session metadata, proposed workflow (for review), AI configuration, and usage metrics.
 *
 * Exposed as both a factory (`createAiStore`, for per-`<AiWorkflowIDE>`-instance
 * isolation via IdeStoresContext — see store/ideStoresContext.tsx) and a default
 * singleton (for callers outside that context, e.g. WorkflowIDE's shared canvas).
 */

import { create, type StateCreator } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { AiConfig, Message } from '../services/ai/protocolAdapter';
import type { WorkflowDef } from '../types/conductor';
import type { DiffSummary } from '../services/ai/toolExecutor';
import type { SynthesisPhase, VerificationSummary } from '../services/ai/workflowSynthesizer';
import type { WorkflowLevel } from '../types/workflowLibrary';
import type { Intent } from '../services/ai/intentClassifier';
import {
    appendSessionNote,
    type AppendNoteOptions,
    type MessageDeliveryStatus,
    type RollingSummaryState,
    type SessionNote,
    type ToolCallTrace,
} from '../services/ai/conversationMemory';
import useWorkflowStore from './workflowStore';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AiChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** If this message triggered a proposal, link it here */
    proposalId?: string;
    /** A23：本轮的拦截与警告记录（如「已拒绝调用 …」），本轮结束后仍可查看 */
    notices?: string[];
    /** 发给模型的文本（与展示文本不同时才有值）：之后每轮的历史都用它，计划步骤、澄清原问题不会丢 */
    modelContent?: string;
    /** 只给模型看的补充：本轮展示给用户的卡片内容（澄清问题、计划、推荐、修复诊断） */
    memo?: string;
    /** 多步工具调用之间的中间过程分析（界面默认折叠展示，模型历史中精简携带） */
    stepNotes?: string[];
    /** 本轮调用的工具与简短结果摘要（供后续轮次知晓上一轮检索或校验了什么） */
    toolTrace?: ToolCallTrace[];
    /** 消息投递状态：失败或中止的消息不污染后续发给模型的对话历史 */
    status?: MessageDeliveryStatus;
    timestamp: number;
}

export interface QueuedUserInput {
    id: string;
    text: string;
    modelText?: string;
    createdAt: number;
}

export interface SessionHydratePayload {
    sessionId: string;
    title: string;
    revision?: number;
    messages: AiChatMessage[];
    pendingProposal: ProposedChange | null;
    durableCheckpoint?: DurableSessionCheckpoint | null;
    sessionNotes?: SessionNote[] | null;
    rollingSummary?: RollingSummaryState | null;
    undoStack?: WorkflowDef[];
    lastPromptTokens?: number;
}

export interface ProposedChange {
    id: string;
    proposedDef: WorkflowDef;
    diff: DiffSummary;
    /** Inferred workflow level based on sub-workflow references */
    inferredLevel?: WorkflowLevel;
    /** Holistic semantic & data-flow verification summary */
    verification?: VerificationSummary;
    /** Message that triggered this proposal */
    messageId: string;
    /**
     * JSON snapshot of the canvas workflowDef at the moment the proposal was created.
     * Used to detect stale proposals when the user has edited the canvas during review.
     */
    baselineHash: string;
}

/**
 * PI-style Durable Execution Checkpoint.
 * Captures the complete state of an in-flight or interrupted multi-phase agent session
 * so it can be resumed (`runner.resume()`) or committed (`runner.commitDraftNow()`)
 * without re-running completed phases.
 */
export interface DurableSessionCheckpoint {
    sessionId: string;
    userPrompt: string;
    assistantMsgId: string;
    phase: SynthesisPhase;
    workingDraft: WorkflowDef | null;
    agentHistory: Message[];
    stepIndex: number;
    selfHealCount: number;
    status: 'running' | 'paused' | 'failed' | 'completed';
    lastError?: string;
    updatedAt: number;
}

export interface RepairAction {
    id: string;
    label: string;
    type: 'rerun_from' | 'skip' | 'retry_workflow' | 'modify_def';
    taskRef?: string;
    risk?: 'low' | 'medium' | 'high';
    description?: string;
}

export interface RepairProposal {
    id: string;
    diagnosis: string;
    actions: RepairAction[];
    messageId: string;
}

export interface PlanStep {
    step: number;
    action: string;
    tool?: string;
}

export interface PendingPlan {
    id: string;
    title: string;
    steps: PlanStep[];
    summary?: string;
    messageId: string;
}

export interface AiMetrics {
    totalProposals: number;
    acceptedProposals: number;
    rejectedProposals: number;
    /** Cumulative token usage for this session (M4.4). Only incremented when the
     *  provider reports usage — best-effort, not every provider/proxy includes it. */
    totalPromptTokens: number;
    totalCompletionTokens: number;
}

export interface ClarificationOption {
    id: string;
    label: string;
    description: string;
    icon?: string;
}

export interface PendingClarification {
    id: string;
    question: string;
    context?: string;
    options: ClarificationOption[];
    messageId: string;
}

export interface WorkflowRecommendation {
    workflowName: string;
    matchReason: string;
    matchScore: 'exact' | 'partial' | 'similar';
}

export interface PendingRecommendation {
    id: string;
    userIntent: string;
    recommendations: WorkflowRecommendation[];
    messageId: string;
}

interface AiState {
    config: AiConfig;
    /** 当前会话标识与标题 */
    activeSessionId: string;
    activeSessionTitle: string;
    sessionRevision: number;
    /** 会话持久化写入失败时的错误说明（如容量超限或后端异常），不再静默吞掉 */
    sessionSaveError: string | null;
    /** 另一个浏览器标签页正在对同一会话生成回复时置为 true（防并发冲突覆盖） */
    remoteLockedByTab: boolean;
    messages: AiChatMessage[];
    isStreaming: boolean;
    streamingText: string;
    chatPanelOpen: boolean;
    /** The current pending proposal (only one at a time) */
    pendingProposal: ProposedChange | null;
    /** AI-generated multi-step plan awaiting user approval */
    pendingPlan: PendingPlan | null;
    /** AI-generated repair proposal for run-mode failures */
    pendingRepair: RepairProposal | null;
    metrics: AiMetrics;
    /** Context-aware chips shown after the user accepts a proposal */
    followUpChips: string[] | null;
    /** Undo stack: previous WorkflowDef snapshots (max 5, oldest first) */
    undoStack: WorkflowDef[];
    /** Pending clarification question awaiting user selection */
    pendingClarification: PendingClarification | null;
    /** Pending workflow recommendation awaiting user selection */
    pendingRecommendation: PendingRecommendation | null;
    /**
     * Message queued for the AI pipeline from outside AiCommandCenter
     * (e.g. proposal acceptance, canvas node click). AiCommandCenter
     * picks this up via useEffect and calls runner.send(), then clears it.
     */
    pendingAutoSend: string | null;
    /** 生成进行中用户继续输入并排队的后续消息队列，当前轮结束后自动依次发送 */
    queuedInputs: QueuedUserInput[];
    /** Current in-flight step label (e.g. "正在搜索工作流库…"), set by AgentRunner */
    toolStatus: string;
    /** Last message that failed to send, offered back via a retry button (the text the user saw) */
    retryInput: string | null;
    /**
     * A19：失败那条消息发给模型的文本（与展示文本不同时才有值，如「执行方案」附带的计划）。
     * 重试时与 retryInput 一起带上：聊天里显示 retryInput，模型收到这一段。
     */
    retryModelText: string | null;
    /**
     * Append-only log of completed steps for the current agent turn (M2.2 AgentTimeline).
     * Cleared at the start of each `send()`. Self-heal retries log their own entry so
     * the correction is visible rather than silent.
     */
    timelineEntries: TimelineEntry[];
    /** Current progressive workflow synthesis phase ('idle' | 'blueprint' | 'topology' | 'configure' | 'verify' | 'completed') */
    synthesisPhase: SynthesisPhase;
    /** In-progress workflow draft accumulated across progressive synthesis stages */
    workingDraft: WorkflowDef | null;
    /** PI-style durable session checkpoint for pause/resume/fault-recovery */
    durableCheckpoint: DurableSessionCheckpoint | null;
    /**
     * A18：有未完成的断点时用户又发了一条消息。先不发送，等用户选「继续上次」还是「放弃断点并发送」，
     * 避免可续跑的断点被静默丢弃。
     */
    pendingSend: { text: string; modelText?: string } | null;
    /** L3 会话记忆：已确定的事实与约定（remember 工具 / 应用拒绝方案 / 用户固定），历史压缩时不丢 */
    sessionNotes: SessionNote[];
    /** L2 后台 LLM 增量滚动摘要快照 */
    rollingSummary: RollingSummaryState | null;
    /** 后台是否正在整理/压缩早期对话 */
    isCompacting: boolean;
    /** 上一轮有效意图（用于追问继承上下文粒度） */
    lastIntent: Intent | undefined;
    /** 最近一轮发给模型的上下文 token 计数（provider 实测值或本地估算值） */
    lastPromptTokens: number;
    /** 基于 provider 返回的 promptTokens 动态校准的估算倍率 */
    tokenCalibrationRatio: number;
}

export interface TimelineEntry {
    id: string;
    label: string;
    icon: 'done' | 'warning';
}

interface AiActions {
    setConfig: (config: Partial<AiConfig>) => void;
    setActiveSessionMeta: (meta: { id?: string; title?: string; revision?: number }) => void;
    setSessionSaveError: (error: string | null) => void;
    setRemoteLockedByTab: (locked: boolean) => void;
    addMessage: (msg: Omit<AiChatMessage, 'id' | 'timestamp'>) => string;
    updateMessage: (id: string, content: string) => void;
    updateMessageStatus: (id: string, status: MessageDeliveryStatus) => void;
    /** A23：把本轮的警告记录追加到消息上（去重，断点续跑时累加） */
    appendMessageNotices: (id: string, notices: string[]) => void;
    /** 设置只给模型看的卡片摘要 */
    setMessageMemo: (id: string, memo: string) => void;
    /** 保存单轮多步工具调用之间的中间过程文字 */
    setMessageStepNotes: (id: string, stepNotes: string[]) => void;
    /** 保存单轮工具调用痕迹摘要 */
    setMessageToolTrace: (id: string, toolTrace: ToolCallTrace[]) => void;
    /** 从指定消息处截断（用于编辑某条消息后重发或重新生成助手回复），返回被截断的首条消息 */
    truncateMessagesFrom: (id: string) => AiChatMessage | null;
    /** 追加或按键更新一条会话记忆（去重，最多保留 MAX_SESSION_NOTES 条） */
    addSessionNote: (text: string, options?: AppendNoteOptions) => void;
    updateSessionNote: (id: string, text: string) => void;
    removeSessionNote: (id: string) => void;
    setRollingSummary: (summary: RollingSummaryState | null) => void;
    setIsCompacting: (isCompacting: boolean) => void;
    setLastIntent: (intent: Intent | undefined) => void;
    updateContextStats: (stats: { lastPromptTokens?: number; tokenCalibrationRatio?: number }) => void;
    enqueueInput: (text: string, modelText?: string) => string;
    shiftQueuedInput: () => QueuedUserInput | null;
    removeQueuedInput: (id: string) => void;
    clearQueuedInputs: () => void;
    setStreaming: (isStreaming: boolean) => void;
    setStreamingText: (text: string) => void;
    appendStreamingText: (delta: string) => void;
    clearMessages: () => void;
    setChatPanelOpen: (open: boolean) => void;
    toggleChatPanel: () => void;
    setProposal: (proposal: Omit<ProposedChange, 'id' | 'baselineHash'>) => string;
    clearProposal: () => void;
    recordAccept: () => void;
    recordReject: () => void;
    getMetrics: () => AiMetrics;
    /** Accumulates token usage reported by the provider for one model turn (M4.4) */
    recordUsage: (usage: { promptTokens?: number; completionTokens?: number }) => void;
    setFollowUpChips: (chips: string[]) => void;
    clearFollowUpChips: () => void;
    setPlan: (plan: Omit<PendingPlan, 'id'>) => string;
    clearPlan: () => void;
    setRepair: (repair: Omit<RepairProposal, 'id'>) => string;
    clearRepair: () => void;
    /** Push the given def onto the undo stack (called before applying a proposal) */
    pushUndo: (def: WorkflowDef) => void;
    /** Pop and return the most recent undo snapshot, or null if stack is empty */
    popUndo: () => WorkflowDef | null;
    clearUndo: () => void;
    canUndo: () => boolean;
    setClarification: (c: Omit<PendingClarification, 'id'>) => string;
    clearClarification: () => void;
    setRecommendation: (r: Omit<PendingRecommendation, 'id'>) => string;
    clearRecommendation: () => void;
    /** Queue a message to be sent through the AI pipeline by AiCommandCenter */
    setPendingAutoSend: (msg: string | null) => void;
    /** Restore conversation + pending proposal + optional durable checkpoint from a persisted draft (M1.4) */
    hydrateFromDraft: (
        messages: AiChatMessage[],
        pendingProposal: ProposedChange | null,
        durableCheckpoint?: DurableSessionCheckpoint | null,
        sessionNotes?: SessionNote[] | null,
        rollingSummary?: RollingSummaryState | null,
    ) => void;
    /** 完整切换到另一个会话快照 */
    hydrateSession: (payload: SessionHydratePayload) => void;
    setToolStatus: (status: string) => void;
    /** 设置重试内容；modelText 是发给模型的文本（与展示文本不同时传） */
    setRetryInput: (input: string | null, modelText?: string | null) => void;
    addTimelineEntry: (label: string, icon?: 'done' | 'warning') => void;
    clearTimeline: () => void;
    setSynthesisStage: (phase: SynthesisPhase, draft?: WorkflowDef | null) => void;
    saveCheckpoint: (checkpoint: DurableSessionCheckpoint | null) => void;
    clearCheckpoint: () => void;
    setPendingSend: (pending: { text: string; modelText?: string } | null) => void;
}

export type AiStore = AiState & AiActions;

// ─── Constants ───────────────────────────────────────────────────────────────

export const WELCOME_MESSAGE: AiChatMessage = {
    id: 'welcome',
    role: 'assistant',
    content: '你好！我是 AI 工作流助手。\n\n我可以帮你：\n- **从零创建**工作流（描述业务场景即可）\n- **添加 / 修改 / 删除**任务节点\n- **重构拓扑**（如串行改并行）\n- **诊断问题**和优化建议\n\n直接告诉我你想做什么吧！',
    timestamp: Date.now(),
};

function generateInitialSessionId(): string {
    return `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// ─── Store factory ────────────────────────────────────────────────────────────

export interface CreateAiStoreOptions {
    /** Reads the active canvas WorkflowDef for this IDE instance (falls back to default workflowStore singleton). */
    getBaselineDef?: () => WorkflowDef | null;
}

const createAiStoreCreator = (options?: CreateAiStoreOptions): StateCreator<AiStore> =>
        (set, get) => ({
            config: {
                provider: 'auto',
                apiKey: '',
                // baseUrl and model intentionally omitted — defaults to provider standards
                // openai:    https://api.openai.com/v1 / gpt-4o
                // anthropic: https://api.anthropic.com / claude-sonnet-4-6
            },
            activeSessionId: generateInitialSessionId(),
            activeSessionTitle: '新会话',
            sessionRevision: 0,
            sessionSaveError: null,
            remoteLockedByTab: false,
            messages: [WELCOME_MESSAGE],
            isStreaming: false,
            streamingText: '',
            chatPanelOpen: true,
            pendingProposal: null,
            pendingPlan: null,
            pendingRepair: null,
            followUpChips: null,
            undoStack: [],
            pendingClarification: null,
            pendingRecommendation: null,
            pendingAutoSend: null,
            queuedInputs: [],
            toolStatus: '',
            retryInput: null,
            retryModelText: null,
            timelineEntries: [],
            synthesisPhase: 'idle',
            workingDraft: null,
            durableCheckpoint: null,
            pendingSend: null,
            sessionNotes: [],
            rollingSummary: null,
            isCompacting: false,
            lastIntent: undefined,
            lastPromptTokens: 0,
            tokenCalibrationRatio: 1,
            metrics: {
                totalProposals: 0,
                acceptedProposals: 0,
                rejectedProposals: 0,
                totalPromptTokens: 0,
                totalCompletionTokens: 0,
            },

            setConfig: (partial) => set(s => ({
                config: { ...s.config, ...partial },
            })),

            setActiveSessionMeta: (meta) => set(s => ({
                activeSessionId: meta.id ?? s.activeSessionId,
                activeSessionTitle: meta.title ?? s.activeSessionTitle,
                sessionRevision: meta.revision ?? s.sessionRevision,
            })),

            setSessionSaveError: (error) => set({ sessionSaveError: error }),
            setRemoteLockedByTab: (locked) => set({ remoteLockedByTab: locked }),

            addMessage: (msg) => {
                const id = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const message: AiChatMessage = { status: 'ok', ...msg, id, timestamp: Date.now() };
                set(s => ({ messages: [...s.messages, message] }));
                return id;
            },

            updateMessage: (id, content) => set(s => ({
                messages: s.messages.map(m => m.id === id ? { ...m, content } : m),
            })),

            updateMessageStatus: (id, status) => set(s => ({
                messages: s.messages.map(m => m.id === id ? { ...m, status } : m),
            })),

            appendMessageNotices: (id, notices) => {
                if (notices.length === 0) return;
                set(s => ({
                    messages: s.messages.map(m => {
                        if (m.id !== id) return m;
                        const merged = [...(m.notices ?? [])];
                        for (const n of notices) if (!merged.includes(n)) merged.push(n);
                        return { ...m, notices: merged };
                    }),
                }));
            },

            setMessageMemo: (id, memo) => set(s => ({
                messages: s.messages.map(m => m.id === id ? { ...m, memo } : m),
            })),

            setMessageStepNotes: (id, stepNotes) => {
                if (stepNotes.length === 0) return;
                set(s => ({
                    messages: s.messages.map(m => m.id === id ? { ...m, stepNotes } : m),
                }));
            },

            setMessageToolTrace: (id, toolTrace) => {
                if (toolTrace.length === 0) return;
                set(s => ({
                    messages: s.messages.map(m => m.id === id ? { ...m, toolTrace } : m),
                }));
            },

            truncateMessagesFrom: (id) => {
                const cur = get().messages;
                const idx = cur.findIndex(m => m.id === id);
                if (idx < 0) return null;
                const target = cur[idx];
                const remaining = cur.slice(0, idx);
                const keptIds = new Set(remaining.map(m => m.id));
                const s = get();
                set({
                    messages: remaining.length > 0 ? remaining : [WELCOME_MESSAGE],
                    pendingProposal: s.pendingProposal && keptIds.has(s.pendingProposal.messageId) ? s.pendingProposal : null,
                    pendingPlan: s.pendingPlan && keptIds.has(s.pendingPlan.messageId) ? s.pendingPlan : null,
                    pendingRepair: s.pendingRepair && keptIds.has(s.pendingRepair.messageId) ? s.pendingRepair : null,
                    pendingClarification: s.pendingClarification && keptIds.has(s.pendingClarification.messageId) ? s.pendingClarification : null,
                    pendingRecommendation: s.pendingRecommendation && keptIds.has(s.pendingRecommendation.messageId) ? s.pendingRecommendation : null,
                    rollingSummary: s.rollingSummary && keptIds.has(s.rollingSummary.boundaryMessageId) ? s.rollingSummary : null,
                    durableCheckpoint: null,
                    pendingSend: null,
                    retryInput: null,
                    retryModelText: null,
                });
                return target;
            },

            addSessionNote: (text, options) => set(s => ({ sessionNotes: appendSessionNote(s.sessionNotes, text, options) })),

            updateSessionNote: (id, text) => {
                const trimmed = text.trim();
                if (!trimmed) return;
                set(s => ({
                    sessionNotes: s.sessionNotes.map(n => n.id === id ? { ...n, text: trimmed, at: Date.now() } : n),
                }));
            },

            removeSessionNote: (id) => set(s => ({
                sessionNotes: s.sessionNotes.filter(n => n.id !== id),
            })),

            setRollingSummary: (summary) => set({ rollingSummary: summary }),
            setIsCompacting: (isCompacting) => set({ isCompacting }),
            setLastIntent: (intent) => set({ lastIntent: intent }),
            updateContextStats: (stats) => set(s => ({
                lastPromptTokens: stats.lastPromptTokens ?? s.lastPromptTokens,
                tokenCalibrationRatio: stats.tokenCalibrationRatio ?? s.tokenCalibrationRatio,
            })),

            enqueueInput: (text, modelText) => {
                const id = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                set(s => ({
                    queuedInputs: [...s.queuedInputs, { id, text, ...(modelText ? { modelText } : {}), createdAt: Date.now() }],
                }));
                return id;
            },
            shiftQueuedInput: () => {
                const q = get().queuedInputs;
                if (q.length === 0) return null;
                const [first, ...rest] = q;
                set({ queuedInputs: rest });
                return first;
            },
            removeQueuedInput: (id) => set(s => ({
                queuedInputs: s.queuedInputs.filter(item => item.id !== id),
            })),
            clearQueuedInputs: () => set({ queuedInputs: [] }),

            setStreaming: (isStreaming) => set({ isStreaming }),
            setStreamingText: (text) => set({ streamingText: text }),
            appendStreamingText: (delta) => set(s => ({ streamingText: s.streamingText + delta })),

            clearMessages: () => set({
                messages: [WELCOME_MESSAGE],
                streamingText: '',
                isStreaming: false,
                pendingProposal: null,
                pendingPlan: null,
                pendingRepair: null,
                followUpChips: null,
                pendingClarification: null,
                pendingRecommendation: null,
                pendingAutoSend: null,
                queuedInputs: [],
                toolStatus: '',
                retryInput: null,
                retryModelText: null,
                timelineEntries: [],
                synthesisPhase: 'idle',
                workingDraft: null,
                durableCheckpoint: null,
                pendingSend: null,
                sessionNotes: [],
                rollingSummary: null,
                isCompacting: false,
                lastIntent: undefined,
                lastPromptTokens: 0,
            }),

            setChatPanelOpen: (open) => set({ chatPanelOpen: open }),
            toggleChatPanel: () => set(s => ({ chatPanelOpen: !s.chatPanelOpen })),

            setProposal: (proposal) => {
                const id = `prop_${Date.now()}`;
                // Snapshot the current canvas state so ReviewBar can detect stale proposals
                const currentDef = options?.getBaselineDef ? options.getBaselineDef() : useWorkflowStore.getState().workflowDef;
                const baselineHash = JSON.stringify(currentDef);
                set(s => ({
                    pendingProposal: { ...proposal, id, baselineHash },
                    metrics: { ...s.metrics, totalProposals: s.metrics.totalProposals + 1 },
                }));
                return id;
            },

            clearProposal: () => set({ pendingProposal: null }),

            recordAccept: () => set(s => ({
                metrics: { ...s.metrics, acceptedProposals: s.metrics.acceptedProposals + 1 },
                pendingProposal: null,
                synthesisPhase: 'idle',
                workingDraft: null,
                durableCheckpoint: null,
            })),

            recordReject: () => set(s => ({
                metrics: { ...s.metrics, rejectedProposals: s.metrics.rejectedProposals + 1 },
                pendingProposal: null,
                synthesisPhase: 'idle',
                workingDraft: null,
                durableCheckpoint: null,
            })),

            getMetrics: () => get().metrics,

            recordUsage: (usage) => set(s => ({
                metrics: {
                    ...s.metrics,
                    totalPromptTokens: s.metrics.totalPromptTokens + (usage.promptTokens ?? 0),
                    totalCompletionTokens: s.metrics.totalCompletionTokens + (usage.completionTokens ?? 0),
                },
                ...(usage.promptTokens && usage.promptTokens > 0 ? { lastPromptTokens: usage.promptTokens } : {}),
            })),

            setFollowUpChips: (chips) => set({ followUpChips: chips }),
            clearFollowUpChips: () => set({ followUpChips: null }),

            setPlan: (plan) => {
                const id = `plan_${Date.now()}`;
                set({ pendingPlan: { ...plan, id } });
                return id;
            },
            clearPlan: () => set({ pendingPlan: null }),

            setRepair: (repair) => {
                const id = `repair_${Date.now()}`;
                set({ pendingRepair: { ...repair, id } });
                return id;
            },
            clearRepair: () => set({ pendingRepair: null }),

            pushUndo: (def) => set(s => ({
                undoStack: [...s.undoStack.slice(-4), def], // keep max 5
            })),
            popUndo: () => {
                const stack = get().undoStack;
                if (stack.length === 0) return null;
                const prev = stack[stack.length - 1];
                set({ undoStack: stack.slice(0, -1) });
                return prev;
            },
            clearUndo: () => set({ undoStack: [] }),
            canUndo: () => get().undoStack.length > 0,

            setClarification: (c) => {
                const id = `clarif_${Date.now()}`;
                set({ pendingClarification: { ...c, id } });
                return id;
            },
            clearClarification: () => set({ pendingClarification: null }),

            setRecommendation: (r) => {
                const id = `rec_${Date.now()}`;
                set({ pendingRecommendation: { ...r, id } });
                return id;
            },
            clearRecommendation: () => set({ pendingRecommendation: null }),

            setPendingAutoSend: (msg) => set({ pendingAutoSend: msg }),
            setToolStatus: (status) => set({ toolStatus: status }),
            setRetryInput: (input, modelText = null) => set({ retryInput: input, retryModelText: input ? modelText : null }),

            addTimelineEntry: (label, icon = 'done') => set(s => ({
                timelineEntries: [...s.timelineEntries, { id: `tl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, label, icon }],
            })),
            clearTimeline: () => set({ timelineEntries: [] }),

            setSynthesisStage: (phase, draft) => set(s => ({
                synthesisPhase: phase,
                workingDraft: draft !== undefined ? draft : s.workingDraft,
            })),

            saveCheckpoint: (checkpoint) => set({ durableCheckpoint: checkpoint }),
            clearCheckpoint: () => set({ durableCheckpoint: null, synthesisPhase: 'idle', workingDraft: null, pendingSend: null }),
            setPendingSend: (pending) => set({ pendingSend: pending }),

            hydrateFromDraft: (messages, pendingProposal, durableCheckpoint, sessionNotes, rollingSummary) => set({
                sessionNotes: Array.isArray(sessionNotes) ? sessionNotes : [],
                rollingSummary: rollingSummary ?? null,
                messages: messages.length > 0 ? messages : [WELCOME_MESSAGE],
                pendingProposal,
                // A checkpoint saved mid-run ("running") was interrupted by the reload — nothing is
                // running any more, so restore it as paused and the recovery card offers to continue.
                durableCheckpoint: durableCheckpoint
                    ? (durableCheckpoint.status === 'running' ? { ...durableCheckpoint, status: 'paused' } : durableCheckpoint)
                    : null,
                synthesisPhase: durableCheckpoint?.phase ?? 'idle',
                workingDraft: durableCheckpoint?.workingDraft ?? null,
            }),

            hydrateSession: (payload) => set({
                activeSessionId: payload.sessionId,
                activeSessionTitle: payload.title || '新会话',
                sessionRevision: payload.revision ?? 0,
                messages: payload.messages && payload.messages.length > 0 ? payload.messages : [WELCOME_MESSAGE],
                pendingProposal: payload.pendingProposal ?? null,
                durableCheckpoint: payload.durableCheckpoint
                    ? (payload.durableCheckpoint.status === 'running' ? { ...payload.durableCheckpoint, status: 'paused' } : payload.durableCheckpoint)
                    : null,
                synthesisPhase: payload.durableCheckpoint?.phase ?? 'idle',
                workingDraft: payload.durableCheckpoint?.workingDraft ?? null,
                sessionNotes: Array.isArray(payload.sessionNotes) ? payload.sessionNotes : [],
                rollingSummary: payload.rollingSummary ?? null,
                undoStack: Array.isArray(payload.undoStack) ? payload.undoStack : [],
                lastPromptTokens: payload.lastPromptTokens ?? 0,
                isStreaming: false,
                streamingText: '',
                toolStatus: '',
                timelineEntries: [],
                pendingPlan: null,
                pendingRepair: null,
                pendingClarification: null,
                pendingRecommendation: null,
                followUpChips: null,
                pendingSend: null,
                queuedInputs: [],
                retryInput: null,
                retryModelText: null,
                isCompacting: false,
                lastIntent: undefined,
            }),
        });

/** 允许写入 localStorage 的配置字段：只有 provider / baseUrl / model（apiKey、transport、endpoint 请求头一律不落盘） */
export function pickPersistedAiConfig(config: Partial<AiConfig> | undefined | null): Partial<AiConfig> {
    const out: Partial<AiConfig> = {};
    if (!config || typeof config !== 'object') return out;
    if (config.provider === 'openai' || config.provider === 'anthropic' || config.provider === 'auto') out.provider = config.provider;
    if (typeof config.baseUrl === 'string' && config.baseUrl) out.baseUrl = config.baseUrl;
    if (typeof config.model === 'string' && config.model) out.model = config.model;
    return out;
}

/** 从 localStorage 恢复时只取安全字段（旧版本落盘的 transport / endpoint 请求头被丢弃） */
export function mergePersistedAiState<T extends { config: AiConfig; metrics: AiMetrics }>(persisted: unknown, current: T): T {
    const p = (persisted ?? {}) as { config?: Partial<AiConfig>; metrics?: Partial<AiMetrics> };
    return {
        ...current,
        config: { ...current.config, ...pickPersistedAiConfig(p.config) },
        metrics: p.metrics ? { ...current.metrics, ...p.metrics } : current.metrics,
    };
}

/**
 * Creates an independent AiStore instance.
 *
 * @param persistKey  localStorage key for provider/baseUrl/model + metrics (never
 *                    the apiKey, transport / endpoint headers, or the conversation itself).
 *                    Pass `false` to keep this instance fully in-memory — no localStorage
 *                    writes at all. Defaults to a stable shared key so existing single-instance
 *                    integrations keep their persisted config across reloads;
 *                    pass a unique key per instance when embedding multiple
 *                    `<AiWorkflowIDE>` on the same page to avoid them clobbering
 *                    each other's persisted config.
 */
export function createAiStore(
    persistKey: string | false = 'ai-workflow-config',
    options?: CreateAiStoreOptions,
) {
    const storeCreator = createAiStoreCreator(options);
    if (persistKey === false) {
        return create<AiStore>()(storeCreator);
    }
    return create<AiStore>()(
        persist(storeCreator, {
            name: persistKey,
            storage: createJSONStorage(() => localStorage),
            partialize: (state) => ({
                // Persist provider/baseUrl/model only — apiKey stays in memory, and transport
                // (endpoint URL + headers, custom stream) always comes from the host's props.
                config: pickPersistedAiConfig(state.config),
                metrics: state.metrics,
            }),
            // Older versions persisted the whole config (incl. transport and endpoint headers).
            // Only take the safe fields back, so a stale endpoint / header-less transport can't
            // override what the host passes in.
            merge: (persisted, current) => mergePersistedAiState(persisted, current),
        })
    );
}

const useAiStore = createAiStore();
export default useAiStore;
