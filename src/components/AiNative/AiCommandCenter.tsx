/**
 * AiCommandCenter — AI chat panel (left side of AiWorkflowIDE)
 *
 * Tabs: 对话 | 工作流库
 * Features:
 * - Multi-session management & multi-tab coordination (SessionHistoryPopover)
 * - Layered conversation memory inspector & manual compaction (SessionMemoryPanel)
 * - Smart scroll-lock with floating "回到底部" pill (R10)
 * - Continue typing & queuing while AI is streaming
 * - @ context mentions (canvas tasks & workflow library items) + slash commands (/new, /compact, /memory, /clear)
 * - Message actions: pin to memory, edit & resend, regenerate, collapsible intermediate reasoning
 * - Long-session message windowing (>120 messages)
 */

import {
    ArrowDown,
    AtSign,
    Bookmark,
    Check,
    Clock,
    FolderOpen,
    ListPlus,
    Lock,
    Pencil,
    Plus,
    RotateCcw,
    Sparkles,
    TriangleAlert,
    X,
} from 'lucide-react';
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { useIdeStores, useActiveWorkflowStore, useActiveWorkflowStoreApi } from '../../store/ideStoresContext';
import { AgentRunner, formatPlanForModel, formatClarificationAnswer } from '../../services/ai/agentRunner';
import type { AgentRunnerOptions } from '../../services/ai/agentRunner';
import { resolveMemoryBudgets, type MemoryBudgetConfig } from '../../services/ai/conversationMemory';
import type { WorkflowInstance } from '../../types/conductor';
import type { AiChatMessage, ClarificationOption, RepairAction } from '../../store/aiStore';
import { isRepairActionExecutable, type RepairCapabilities } from './repairActions';
import PlanCard from './PlanCard';
import RepairCard from './RepairCard';
import ClarificationCard from './ClarificationCard';
import RecommendationCard from './RecommendationCard';
import MermaidBlock from './MermaidBlock';
import ProposalPreviewCard from './ProposalPreviewCard';
import AgentTimeline from './AgentTimeline';
import TurnNotices from './TurnNotices';
import FailureSummaryCard from './FailureSummaryCard';
import WorkflowRunCard from './WorkflowRunCard';
import { SessionHistoryPopover } from './SessionHistoryPopover';
import { SessionMemoryPanel } from './SessionMemoryPanel';
import type { ExecutionActions } from '../../types/workflow';
import type { AiEvent } from '../../types/aiEvents';
import LibraryPanel from './LibraryPanel';
import { useLibraryCatalogSnapshot } from '../../library/useLibraryCatalog';
import { CmIcon } from '../icons/CmIcon';

interface AiCommandCenterProps {
    systemPrompt?: string;
    systemPromptExtra?: string;
    /** 流程库目录注入提示词的条数上限（缺省 50） */
    promptCatalogLimit?: number;
    /** 任务 Schema 注入提示词的条数上限（缺省不限制） */
    promptSchemaLimit?: number;
    /** 分层记忆与上下文压缩配置 */
    memory?: MemoryBudgetConfig;
    showConfigButton?: boolean;
    onShowConfig: () => void;
    executionActions?: ExecutionActions;
    onAiEvent?: (event: AiEvent) => void;
    aiPermissions?: {
        canEdit?: boolean;
        canRepair?: boolean;
        restrictionMessage?: string;
    };
    /** Whether the canvas drawer is currently open */
    canvasOpen?: boolean;
    onOpenCanvas?: () => void;
    onCloseCanvas?: () => void;
    /** Trigger execution of the current workflow. Signature matches WorkflowIDE's onTriggerExecution. */
    onTriggerExecution?: (workflowName: string, version: number, input: Record<string, any>) => Promise<{ workflowId: string }>;
    /** Poll execution status by workflowId. Signature matches WorkflowIDE's onPollExecution. */
    onPollExecution?: (workflowId: string) => Promise<WorkflowInstance | null>;
    /** Accept the pending proposal (full accept) */
    onAccept?: () => void;
    /** Reject the pending proposal */
    onReject?: () => void;
    /** 向宿主暴露当前 runner 的重置回调（切换会话时由 SessionManager 调用） */
    onRegisterRunnerReset?: (resetFn: () => void) => void;
}

interface ContextAttachment {
    kind: 'task' | 'library';
    id: string;
    label: string;
    detail: string;
}

interface SlashCommandItem {
    cmd: string;
    label: string;
    desc: string;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
    { cmd: '/new', label: '新建独立会话', desc: '保存当前对话并开启全新会话' },
    { cmd: '/compact', label: '整理早期对话', desc: '将早期轮次压缩为结构化摘要，释放上下文' },
    { cmd: '/memory', label: '查看会话记忆', desc: '查看、添加或编辑长期约定与固定事实' },
    { cmd: '/clear', label: '清空当前对话', desc: '重置当前会话的消息与草稿状态' },
];

const INITIAL_VISIBLE_MESSAGES = 120;

// ─── Markdown renderer ────────────────────────────────────────────────────────

const renderMarkdown = (content: string): React.ReactNode => {
    const parts = content.split(/(```[\s\S]*?```)/);
    return parts.map((part, i) => {
        if (part.startsWith('```') && part.endsWith('```')) {
            const inner = part.slice(3, -3);
            const nlIdx = inner.indexOf('\n');
            const lang = nlIdx >= 0 ? inner.slice(0, nlIdx).trim().toLowerCase() : '';
            const code = nlIdx >= 0 ? inner.slice(nlIdx + 1) : inner;
            if (lang === 'mermaid') {
                return <MermaidBlock key={i} code={code} />;
            }
            return <pre key={i} style={{ margin: '8px 0', padding: '8px', background: 'var(--bg-primary)', borderRadius: 6, fontSize: 12, overflow: 'auto', border: '1px solid var(--border-primary)' }}><code>{code}</code></pre>;
        }
        const tokens: React.ReactNode[] = [];
        const re = /(\*\*[^*]+\*\*|`[^`]+`|\n)/g;
        let last = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(part)) !== null) {
            if (match.index > last) tokens.push(part.slice(last, match.index));
            const m = match[0];
            if (m.startsWith('**')) tokens.push(<strong key={`${i}-${match.index}`}>{m.slice(2, -2)}</strong>);
            else if (m.startsWith('`')) tokens.push(<code key={`${i}-${match.index}`} style={{ background: 'var(--bg-tertiary)', padding: '1px 4px', borderRadius: 3, fontSize: '0.9em' }}>{m.slice(1, -1)}</code>);
            else tokens.push(<br key={`${i}-${match.index}`} />);
            last = match.index + m.length;
        }
        if (last < part.length) tokens.push(part.slice(last));
        return <span key={i}>{tokens}</span>;
    });
};

// ─── Template gallery ─────────────────────────────────────────────────────────

interface WorkflowTemplate {
    icon: string;
    name: string;
    desc: string;
    prompt: string;
}

const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
    { icon: 'package', name: '订单处理', desc: '下单→支付→发货', prompt: '创建一个电商订单处理流程：下单确认、支付验证、库存扣减、发货通知' },
    { icon: 'user', name: '员工审批', desc: '申请→审批→执行', prompt: '创建一个员工申请审批流程：提交申请、直属领导审批、HR审批、结果通知' },
    { icon: 'rocket', name: 'CI/CD', desc: '构建→测试→发布', prompt: '创建一个CI/CD部署流水线：代码检出、构建镜像、单元测试、推送镜像、部署发布' },
    { icon: 'mail', name: '消息通知', desc: '触发→处理→发送', prompt: '创建一个消息通知工作流：接收事件、处理数据、并行发送邮件和短信通知' },
    { icon: 'refresh', name: '数据同步', desc: '读取→转换→写入', prompt: '创建一个数据同步流程：从数据库读取数据、JQ转换格式、写入目标系统、发送完成通知' },
    { icon: 'search', name: 'AI 内容审核', desc: '提交→AI审→人工', prompt: '创建一个AI辅助内容审核流程：提交内容、AI初审打分、条件分支（分数低则人工复核）、发布或拒绝' },
];

// ─── Welcome chips logic ──────────────────────────────────────────────────────

const FALLBACK_EMPTY_CHIPS = [
    '从零创建一个用户注册通知流程',
    '设计一个 CI/CD 部署流水线',
    '创建一个带人工审批的申请流程',
    '帮我设计一个数据处理管道',
];

function buildWelcomeChips(
    hasWorkflow: boolean,
    libraryItems: { workflowLevel: string; description: string }[],
): string[] {
    if (!hasWorkflow) {
        const l2 = libraryItems.filter(i => i.workflowLevel === 'L2').slice(0, 2);
        if (l2.length > 0) {
            return [
                `帮我创建一个使用「${l2[0].description}」的工作流`,
                ...(l2[1] ? [`组合「${l2[1].description}」和审批步骤成一个完整流程`] : []),
                '从零创建一个用户注册通知流程',
                '设计一个 CI/CD 部署流水线',
            ].slice(0, 4);
        }
        if (libraryItems.length > 0) return FALLBACK_EMPTY_CHIPS;
        return [];
    }
    return [
        '解读一下当前工作流的业务逻辑',
        '检查并修复当前工作流的问题',
        '为当前流程添加失败重试机制',
        '把当前流程改成并行执行',
    ];
}

// ─── Runtime status helpers ───────────────────────────────────────────────────

type RuntimeStatus = 'failed' | 'running' | 'completed' | 'none';

function getRuntimeStatus(
    mode: string,
    instanceStatus?: string,
    executionData?: Record<string, any> | null,
): RuntimeStatus {
    if (mode !== 'run') return 'none';
    if (!instanceStatus && !executionData) return 'none';
    const s = instanceStatus?.toUpperCase();
    if (s === 'FAILED' || s === 'FAILED_WITH_TERMINAL_ERROR' || s === 'TIMED_OUT' || s === 'TERMINATED') return 'failed';
    if (s === 'COMPLETED' || s === 'COMPLETED_WITH_ERRORS') return 'completed';
    if (executionData) {
        const statuses = Object.values(executionData).map((d: any) => d.status);
        if (statuses.some(s => s === 'FAILED' || s === 'FAILED_WITH_TERMINAL_ERROR')) return 'failed';
        if (statuses.some(s => s === 'IN_PROGRESS' || s === 'SCHEDULED')) return 'running';
    }
    return 'running';
}

function getFirstFailedTask(
    executionData?: Record<string, any> | null,
): { ref: string; reason?: string } | null {
    if (!executionData) return null;
    for (const ref of Object.keys(executionData)) {
        const data = executionData[ref];
        if (data.status === 'FAILED' || data.status === 'FAILED_WITH_TERMINAL_ERROR' || data.status === 'TIMED_OUT') {
            return { ref, reason: data.reasonForIncompletion };
        }
    }
    return null;
}

function buildRuntimeChips(
    status: RuntimeStatus,
    workflowName: string,
    executionData?: Record<string, any> | null,
): string[] {
    if (status === 'none') return [];
    const firstFailedRef = executionData
        ? Object.keys(executionData).find(r => {
            const s = executionData[r].status;
            return s === 'FAILED' || s === 'FAILED_WITH_TERMINAL_ERROR' || s === 'TIMED_OUT';
        })
        : undefined;
    if (status === 'failed') {
        return [
            firstFailedRef ? `分析「${firstFailedRef}」的失败原因` : `分析「${workflowName}」的失败原因`,
            '为所有失败的任务生成修复方案',
            '总结本次执行的完整过程',
        ];
    }
    if (status === 'completed') {
        return [
            `生成「${workflowName}」本次执行的摘要报告`,
            '对比工作流设计与实际执行路径',
            '有哪些任务耗时较长，如何优化？',
        ];
    }
    return [
        `解释「${workflowName}」当前的执行进度`,
        '当前执行路径与预期是否一致？',
    ];
}

// ─── Node context chips ───────────────────────────────────────────────────────

function buildNodeChips(
    taskRef: string,
    taskType: string,
    executionStatus?: string,
): string[] {
    const isFailed = executionStatus === 'FAILED' || executionStatus === 'FAILED_WITH_TERMINAL_ERROR' || executionStatus === 'TIMED_OUT';
    if (isFailed) {
        return [
            `分析「${taskRef}」失败的根本原因`,
            `查看「${taskRef}」的输入和输出数据`,
            `为「${taskRef}」的失败生成修复建议`,
        ];
    }
    const base = [
        `解释「${taskRef}」节点的作用`,
        `为「${taskRef}」添加失败重试机制`,
    ];
    if (taskType === 'HTTP') return [...base, `修改「${taskRef}」的请求参数和输出映射`];
    if (taskType === 'HUMAN') return [...base, `调整「${taskRef}」的审批超时和通知方式`];
    if (taskType === 'SUB_WORKFLOW') return [...base, `说明「${taskRef}」子工作流的输入输出`];
    if (taskType === 'SWITCH' || taskType === 'DECISION') return [...base, `为「${taskRef}」增加一个分支条件`];
    if (taskType === 'FORK_JOIN' || taskType === 'FORK_JOIN_DYNAMIC') return [...base, `在「${taskRef}」的并行分支中添加新任务`];
    return [...base, `在「${taskRef}」之后插入一个新任务`];
}

function buildTextWithAttachments(text: string, attachments: ContextAttachment[]): { display: string; modelText?: string } {
    if (attachments.length === 0) return { display: text };
    const tags = attachments.map(a => `@${a.label}`).join(' ');
    const display = `${tags} ${text}`.trim();
    const details = attachments
        .map(a => `[引用${a.kind === 'task' ? '画布节点' : '流程库能力'} ${a.label}]\n${a.detail}`)
        .join('\n\n');
    return {
        display,
        modelText: `${text}\n\n---\n附加上下文引用：\n${details}`,
    };
}

// ─── Component ────────────────────────────────────────────────────────────────

const AiCommandCenter: React.FC<AiCommandCenterProps> = ({
    systemPrompt,
    systemPromptExtra,
    promptCatalogLimit,
    promptSchemaLimit,
    memory,
    showConfigButton = true,
    onShowConfig,
    executionActions,
    onAiEvent,
    aiPermissions,
    canvasOpen,
    onOpenCanvas,
    onCloseCanvas,
    onTriggerExecution,
    onPollExecution,
    onAccept,
    onReject,
    onRegisterRunnerReset,
}) => {
    const { workflowStore, aiStore, libraryStore, toolRegistry, ruleEngine, schemaRegistry, libraryCatalog, sessionManager } = useIdeStores();
    const wfStoreApi = useActiveWorkflowStoreApi();
    useLibraryCatalogSnapshot(libraryCatalog);
    const {
        activeSessionId,
        activeSessionTitle,
        sessionSaveError,
        setSessionSaveError,
        remoteLockedByTab,
        messages,
        isStreaming,
        streamingText,
        config,
        pendingProposal,
        pendingPlan,
        pendingRepair,
        followUpChips,
        undoStack,
        pendingClarification,
        pendingRecommendation,
        pendingAutoSend,
        queuedInputs,
        enqueueInput,
        shiftQueuedInput,
        removeQueuedInput,
        toolStatus,
        timelineEntries,
        synthesisPhase,
        workingDraft,
        durableCheckpoint,
        pendingSend,
        setPendingSend,
        retryInput,
        retryModelText,
        setRetryInput,
        sessionNotes,
        rollingSummary,
        isCompacting,
        lastPromptTokens,
        addSessionNote,
        updateSessionNote,
        removeSessionNote,
        truncateMessagesFrom,
        clearMessages,
        clearPlan,
        clearRepair,
        popUndo,
        clearClarification,
        clearRecommendation,
        clearCheckpoint,
        setPendingAutoSend,
    } = aiStore();

    const workflowDef = useActiveWorkflowStore(s => s.workflowDef);
    const selectedTask = useActiveWorkflowStore(s => s.selectedTask);
    const isSandboxInstance = useActiveWorkflowStore(s => s.workflowInstance?.isSandbox === true);
    const selectTaskAction = useActiveWorkflowStore(s => s.selectTaskAction);
    const mode = useActiveWorkflowStore(s => s.mode);
    const workflowInstance = useActiveWorkflowStore(s => s.workflowInstance);
    const executionData = useActiveWorkflowStore(s => s.executionData);
    const validationResults = useActiveWorkflowStore(s => s.validationResults);
    const taskMap = useActiveWorkflowStore(s => s.taskMap);
    const libraryItems = libraryStore(s => s.items);

    const [inputValue, setInputValue] = useState('');
    const [activeTab, setActiveTab] = useState<'chat' | 'library'>('chat');
    const [showRunCard, setShowRunCard] = useState(false);
    const [dismissedFailureFor, setDismissedFailureFor] = useState<string | null>(null);
    const [openDrawer, setOpenDrawer] = useState<'none' | 'sessions' | 'memory'>('none');
    const [attachments, setAttachments] = useState<ContextAttachment[]>([]);
    const [showMentionMenu, setShowMentionMenu] = useState(false);
    const [mentionFilter, setMentionFilter] = useState('');
    const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
    const [editingMsgText, setEditingMsgText] = useState('');
    const [pinnedToastMsgId, setPinnedToastMsgId] = useState<string | null>(null);
    const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_MESSAGES);
    const [isNearBottom, setIsNearBottom] = useState(true);

    const messagesContainerRef = useRef<HTMLDivElement>(null);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const stickToBottomRef = useRef(true);

    const optionsRef = useRef<AgentRunnerOptions>({
        systemPrompt,
        systemPromptExtra,
        aiPermissions,
        onAiEvent,
        promptCatalogLimit,
        promptSchemaLimit,
        memory,
    });
    optionsRef.current = {
        systemPrompt,
        systemPromptExtra,
        aiPermissions,
        onAiEvent,
        promptCatalogLimit,
        promptSchemaLimit,
        memory,
    };
    const [runner] = useState(() => new AgentRunner(
        () => optionsRef.current,
        {
            aiStore,
            libraryStore,
            toolRegistry,
            workflowStore: workflowStore ?? wfStoreApi,
            ruleEngine,
            schemaRegistry,
            libraryCatalog,
            acquireTurnLock: sessionManager ? () => sessionManager.acquireTurnLock() : undefined,
        },
    ));

    useEffect(() => {
        onRegisterRunnerReset?.(() => runner.reset());
    }, [onRegisterRunnerReset, runner]);

    // R10：智能滚动跟随——只有用户原本处于底部附近时才自动滚到底部，翻看早期消息时绝不强拽回底部
    const handleMessagesScroll = useCallback(() => {
        const el = messagesContainerRef.current;
        if (!el) return;
        const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        const near = distanceToBottom <= 72;
        stickToBottomRef.current = near;
        setIsNearBottom(near);
    }, []);

    const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
        stickToBottomRef.current = true;
        setIsNearBottom(true);
        messagesEndRef.current?.scrollIntoView({ behavior });
    }, []);

    useEffect(() => {
        if (stickToBottomRef.current) {
            messagesEndRef.current?.scrollIntoView({ behavior: isStreaming ? 'auto' : 'smooth' });
        }
    }, [messages, streamingText, isStreaming]);

    useEffect(() => {
        // 切换会话时重置可见消息窗口与底部跟随
        setVisibleLimit(INITIAL_VISIBLE_MESSAGES);
        stickToBottomRef.current = true;
        setIsNearBottom(true);
    }, [activeSessionId]);

    useEffect(() => {
        return () => { runner.abort(); };
    }, [runner]);

    // Consume pendingAutoSend
    useEffect(() => {
        if (!pendingAutoSend || isStreaming || remoteLockedByTab) return;
        setPendingAutoSend(null);
        scrollToBottom('smooth');
        void runner.send(pendingAutoSend);
    }, [pendingAutoSend, isStreaming, remoteLockedByTab, runner, setPendingAutoSend, scrollToBottom]);

    // 生成中排队消息自动接续发送：上一轮流式完成且未停在异常断点时，自动发送队列首条
    useEffect(() => {
        if (isStreaming || remoteLockedByTab || queuedInputs.length === 0) return;
        if (durableCheckpoint && durableCheckpoint.status !== 'completed') return;
        const next = shiftQueuedInput();
        if (!next) return;
        scrollToBottom('smooth');
        void runner.send(next.text, next.modelText ? { modelText: next.modelText } : {});
    }, [isStreaming, remoteLockedByTab, queuedInputs.length, durableCheckpoint, shiftQueuedInput, runner, scrollToBottom]);

    const autoResize = () => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = Math.min(el.scrollHeight, 120) + 'px';
    };

    const executeSlashCommand = useCallback((cmd: string): boolean => {
        const norm = cmd.trim().toLowerCase();
        if (norm === '/new') {
            if (sessionManager) {
                void sessionManager.createNewSession();
                onAiEvent?.({ type: 'session:created', timestamp: Date.now() });
            } else {
                runner.reset();
                clearMessages();
            }
            return true;
        }
        if (norm === '/compact') {
            setOpenDrawer('memory');
            void runner.compactHistory({ force: true });
            return true;
        }
        if (norm === '/memory') {
            setOpenDrawer(prev => prev === 'memory' ? 'none' : 'memory');
            return true;
        }
        if (norm === '/clear') {
            runner.reset();
            clearMessages();
            return true;
        }
        return false;
    }, [sessionManager, runner, clearMessages, onAiEvent]);

    const handleSend = useCallback(() => {
        const raw = inputValue.trim();
        if (!raw) return;

        if (raw.startsWith('/') && attachments.length === 0 && executeSlashCommand(raw)) {
            setInputValue('');
            setShowMentionMenu(false);
            if (textareaRef.current) textareaRef.current.style.height = 'auto';
            return;
        }

        // 另一标签页正在此会话生成时拒绝发送，保留输入框中已编辑的内容不丢失
        if (remoteLockedByTab) return;

        const payload = buildTextWithAttachments(raw, attachments);
        setInputValue('');
        setAttachments([]);
        setShowMentionMenu(false);
        if (textareaRef.current) textareaRef.current.style.height = 'auto';

        // 本标签正在生成进行中时，消息进入排队队列，完成后自动发送
        if (isStreaming) {
            enqueueInput(payload.display, payload.modelText);
            return;
        }

        scrollToBottom('smooth');
        void runner.send(payload.display, payload.modelText ? { modelText: payload.modelText } : {});
    }, [inputValue, attachments, executeSlashCommand, isStreaming, remoteLockedByTab, enqueueInput, scrollToBottom, runner]);

    const handleChipClick = useCallback((chip: string) => {
        if (remoteLockedByTab) return;
        if (isStreaming) {
            enqueueInput(chip);
            return;
        }
        scrollToBottom('smooth');
        void runner.send(chip);
    }, [runner, isStreaming, remoteLockedByTab, enqueueInput, scrollToBottom]);

    const handleStop = () => { runner.abort(); };

    const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        const val = e.target.value;
        setInputValue(val);
        // 检测末尾 @ 触发节点/能力引用菜单
        const atMatch = /(?:^|\s)@([a-zA-Z0-9_\u4e00-\u9fa5-]*)$/.exec(val);
        if (atMatch) {
            setMentionFilter(atMatch[1].toLowerCase());
            setShowMentionMenu(true);
        } else {
            setShowMentionMenu(false);
        }
    };

    const mentionCandidates = useMemo<ContextAttachment[]>(() => {
        const out: ContextAttachment[] = [];
        for (const ref of Object.keys(taskMap)) {
            const t = taskMap[ref];
            out.push({
                kind: 'task',
                id: `task:${ref}`,
                label: ref,
                detail: JSON.stringify({ name: t.name, taskReferenceName: t.taskReferenceName, type: t.type, inputParameters: t.inputParameters }),
            });
        }
        for (const item of libraryItems.slice(0, 30)) {
            out.push({
                kind: 'library',
                id: `lib:${item.workflowName}`,
                label: item.workflowName,
                detail: `${item.workflowName} (${item.workflowLevel}, v${item.version}): ${item.description}`,
            });
        }
        if (!mentionFilter) return out.slice(0, 8);
        return out
            .filter(c => c.label.toLowerCase().includes(mentionFilter) || c.detail.toLowerCase().includes(mentionFilter))
            .slice(0, 8);
    }, [taskMap, libraryItems, mentionFilter]);

    const handlePickMention = (item: ContextAttachment) => {
        setAttachments(prev => prev.some(a => a.id === item.id) ? prev : [...prev, item]);
        // 移除输入框末尾的 @xxx 触发词
        setInputValue(prev => prev.replace(/(?:^|\s)@[a-zA-Z0-9_\u4e00-\u9fa5-]*$/, ' ').trimStart());
        setShowMentionMenu(false);
        textareaRef.current?.focus();
    };

    const matchingSlashCommands = useMemo(() => {
        const trimmed = inputValue.trim().toLowerCase();
        if (!trimmed.startsWith('/') || trimmed.includes(' ')) return [];
        return SLASH_COMMANDS.filter(item => item.cmd.startsWith(trimmed));
    }, [inputValue]);

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
            setShowMentionMenu(false);
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSend();
        }
    };

    // 消息级操作：固定到会话记忆、编辑后从该处重发、重新生成最后一轮回复
    const handlePinMessage = useCallback((msg: AiChatMessage) => {
        const snippet = msg.content
            .replace(/```[\s\S]*?```/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 220);
        if (!snippet) return;
        addSessionNote(snippet, { source: 'user', pinnedMessageId: msg.id });
        onAiEvent?.({ type: 'memory:fact_saved', timestamp: Date.now() });
        setPinnedToastMsgId(msg.id);
        setTimeout(() => {
            setPinnedToastMsgId(cur => cur === msg.id ? null : cur);
        }, 1800);
    }, [addSessionNote, onAiEvent]);

    const handleStartEditMessage = useCallback((msg: AiChatMessage) => {
        if (isStreaming || remoteLockedByTab) return;
        setEditingMsgId(msg.id);
        setEditingMsgText(msg.content);
    }, [isStreaming, remoteLockedByTab]);

    const handleConfirmEditResend = useCallback((msgId: string) => {
        const trimmed = editingMsgText.trim();
        if (!trimmed || isStreaming || remoteLockedByTab) return;
        setEditingMsgId(null);
        truncateMessagesFrom(msgId);
        scrollToBottom('smooth');
        void runner.send(trimmed);
    }, [editingMsgText, isStreaming, remoteLockedByTab, truncateMessagesFrom, scrollToBottom, runner]);

    const handleRegenerateFromAssistant = useCallback((assistantMsgId: string) => {
        if (isStreaming || remoteLockedByTab) return;
        const idx = messages.findIndex(m => m.id === assistantMsgId);
        if (idx <= 0) return;
        // 找到紧邻的上一条用户消息，截断该条用户消息及其后回复并重新发送
        let userIdx = idx - 1;
        while (userIdx >= 0 && messages[userIdx].role !== 'user') userIdx--;
        if (userIdx < 0) return;
        const userMsg = messages[userIdx];
        truncateMessagesFrom(userMsg.id);
        scrollToBottom('smooth');
        void runner.send(userMsg.content, userMsg.modelContent ? { modelText: userMsg.modelContent } : {});
    }, [isStreaming, remoteLockedByTab, messages, truncateMessagesFrom, scrollToBottom, runner]);

    // Execute the pending plan
    const handleExecutePlan = useCallback(() => {
        const plan = aiStore.getState().pendingPlan;
        if (!plan) return;
        clearPlan();
        aiStore.getState().addSessionNote(`用户确认执行计划「${plan.title}」`, { source: 'card', category: 'decision' });
        onAiEvent?.({ type: 'plan:executed', timestamp: Date.now() });
        runner.send(`执行方案：${plan.title}`, { modelText: formatPlanForModel(plan) });
    }, [clearPlan, runner, onAiEvent, aiStore]);

    const handleCancelPlan = useCallback(() => {
        const plan = aiStore.getState().pendingPlan;
        if (plan) aiStore.getState().addSessionNote(`用户取消了计划「${plan.title}」，不要原样再提`, { source: 'card', category: 'decision' });
        clearPlan();
        onAiEvent?.({ type: 'plan:cancelled', timestamp: Date.now() });
    }, [clearPlan, onAiEvent, aiStore]);

    const POLL_REPAIR_ATTEMPTS = 5;
    const POLL_REPAIR_INTERVAL_MS = 3000;
    const REPAIR_TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'TERMINATED']);
    const pollRepairOutcome = useCallback(async (wfId: string, actionLabel: string) => {
        if (!onPollExecution || !wfId) return;
        for (let i = 0; i < POLL_REPAIR_ATTEMPTS; i++) {
            await new Promise(resolve => setTimeout(resolve, POLL_REPAIR_INTERVAL_MS));
            try {
                const instance = await onPollExecution(wfId);
                if (instance && REPAIR_TERMINAL_STATUSES.has(instance.status)) {
                    const outcome = instance.status === 'COMPLETED'
                        ? `${actionLabel}成功，工作流已恢复正常执行。`
                        : `${actionLabel}后仍未成功（状态：${instance.status}），可能需要进一步排查。`;
                    aiStore.getState().addMessage({ role: 'assistant', content: outcome });
                    return;
                }
            } catch {
                // ignore individual poll errors
            }
        }
    }, [onPollExecution, aiStore]);

    const canEditForRepair = aiPermissions?.canEdit !== false;
    const hostActions = isSandboxInstance ? undefined : executionActions;
    const repairCapabilities: RepairCapabilities = {
        onRerunFromTask: hostActions?.onRerunFromTask,
        onSkipTask: hostActions?.onSkipTask,
        onRetry: hostActions?.onRetry,
        canEditDefinition: canEditForRepair,
    };

    const handleRepairAction = useCallback((action: RepairAction) => {
        if (!isRepairActionExecutable(action, {
            onRerunFromTask: wfStoreApi.getState().workflowInstance?.isSandbox ? undefined : executionActions?.onRerunFromTask,
            onSkipTask: wfStoreApi.getState().workflowInstance?.isSandbox ? undefined : executionActions?.onSkipTask,
            onRetry: wfStoreApi.getState().workflowInstance?.isSandbox ? undefined : executionActions?.onRetry,
            canEditDefinition: canEditForRepair,
        })) return;
        onAiEvent?.({ type: 'repair:confirmed', timestamp: Date.now(), repairActionType: action.type });
        const instance = wfStoreApi.getState().workflowInstance;
        const wfId = instance?.workflowId ?? '';
        const diagnosis = aiStore.getState().pendingRepair?.diagnosis ?? '';
        switch (action.type) {
            case 'rerun_from':
                executionActions?.onRerunFromTask?.(wfId, action.taskRef ?? '');
                pollRepairOutcome(wfId, `从「${action.taskRef}」重跑`);
                break;
            case 'skip':
                executionActions?.onSkipTask?.(wfId, action.taskRef ?? '');
                pollRepairOutcome(wfId, `跳过「${action.taskRef}」`);
                break;
            case 'retry_workflow':
                executionActions?.onRetry?.(wfId);
                pollRepairOutcome(wfId, '重试整个工作流');
                break;
            case 'modify_def': {
                clearRepair();
                wfStoreApi.getState().setMode('edit');
                const modelText = `请根据下面的故障诊断修改工作流定义，并生成变更方案供我确认：\n诊断：${diagnosis}\n修改建议：${action.label}${action.description ? `（${action.description}）` : ''}`;
                runner.send(`按修复建议修改工作流：${action.label}`, { modelText });
                break;
            }
        }
        aiStore.getState().addSessionNote(`用户执行了修复操作：${action.label}`, { source: 'card', category: 'decision' });
        onAiEvent?.({ type: 'repair:executed', timestamp: Date.now(), repairActionType: action.type });
        clearRepair();
    }, [wfStoreApi, executionActions, clearRepair, onAiEvent, pollRepairOutcome, canEditForRepair, aiStore, runner]);

    const handleDismissRepair = useCallback(() => {
        clearRepair();
        onAiEvent?.({ type: 'repair:dismissed', timestamp: Date.now() });
    }, [clearRepair, onAiEvent]);

    const handleUndo = useCallback(() => {
        const prev = popUndo();
        if (!prev) return;
        wfStoreApi.getState().setWorkflow(prev);
        wfStoreApi.getState().setMode('edit');
        onAiEvent?.({ type: 'undo:applied', timestamp: Date.now() });
    }, [wfStoreApi, popUndo, onAiEvent]);

    const welcomeChips = buildWelcomeChips(!!workflowDef, libraryItems);
    const hasLibrary = libraryItems.length > 0 || !!libraryCatalog?.hasProvider();
    const noApiKey = !config.apiKey && !config.transport && showConfigButton;
    const showTemplates = !workflowDef && messages.length === 1 && messages[0].id === 'welcome' && libraryItems.length === 0;
    const isProposalStale = !!(pendingProposal && pendingProposal.baselineHash !== JSON.stringify(workflowDef));

    const handleClarificationSelect = useCallback((option: ClarificationOption) => {
        const clarification = aiStore.getState().pendingClarification;
        clearClarification();
        if (clarification) aiStore.getState().addSessionNote(`关于「${clarification.question}」，用户选择了「${option.label}」`, { source: 'card', category: 'decision' });
        runner.send(option.label, clarification ? { modelText: formatClarificationAnswer(clarification, option) } : {});
    }, [clearClarification, runner, aiStore]);

    const handleClarificationCustom = useCallback(() => {
        clearClarification();
        if (textareaRef.current) textareaRef.current.focus();
    }, [clearClarification]);

    const handleUseWorkflow = useCallback((workflowName: string) => {
        clearRecommendation();
        void runner.useLibraryWorkflow(workflowName);
    }, [clearRecommendation, runner]);

    const handleModifyWorkflow = useCallback((workflowName: string) => {
        clearRecommendation();
        aiStore.getState().addSessionNote(`用户选择以流程库中的「${workflowName}」为基础修改`, { source: 'card', category: 'decision' });
        runner.send(`以「${workflowName}」为基础，按照我的需求修改`);
    }, [clearRecommendation, runner, aiStore]);

    const handleCreateNew = useCallback(() => {
        clearRecommendation();
        aiStore.getState().addSessionNote('用户不使用流程库中的推荐，要求从头创建', { source: 'card', category: 'decision' });
        runner.send('不使用现有工作流，从头创建新工作流');
    }, [clearRecommendation, runner, aiStore]);

    const selectedTaskErrors = selectedTask
        ? validationResults.errors.filter(e => e.ref === selectedTask.taskReferenceName)
        : [];
    const canEdit = aiPermissions?.canEdit !== false;
    const isRestricted = !canEdit;
    const restrictionMessage = aiPermissions?.restrictionMessage ?? 'AI 当前处于只读模式，无法修改工作流';
    const runtimeStatus = getRuntimeStatus(mode, workflowInstance?.status, executionData);
    const runtimeChips = buildRuntimeChips(runtimeStatus, workflowDef?.name ?? '', executionData);

    const firstFailedTask = runtimeStatus === 'failed' ? getFirstFailedTask(executionData) : null;
    const currentExecutionId = workflowInstance?.workflowId ?? '';
    const showFailureCard = !!firstFailedTask && !pendingRepair && !isStreaming && dismissedFailureFor !== currentExecutionId;

    // 上下文预算与窗口计算
    const resolvedBudgets = useMemo(
        () => resolveMemoryBudgets(memory, config.model),
        [memory, config.model],
    );
    const contextUsagePct = resolvedBudgets.contextWindow > 0
        ? Math.min(100, Math.round((lastPromptTokens / resolvedBudgets.contextWindow) * 100))
        : 0;
    const memoryBadgeCount = sessionNotes.length + (rollingSummary ? 1 : 0);
    const nonWelcomeMessages = useMemo(() => messages.filter(m => m.id !== 'welcome'), [messages]);
    const lastAssistantId = useMemo(() => {
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === 'assistant' && messages[i].id !== 'welcome') return messages[i].id;
        }
        return null;
    }, [messages]);

    // 长列表窗口化渲染（超过 visibleLimit 条时按需展开更早消息）
    const hiddenMessageCount = Math.max(0, messages.length - visibleLimit);
    const visibleMessages = hiddenMessageCount > 0 ? messages.slice(hiddenMessageCount) : messages;

    return (
        <>
            {/* Tab bar */}
            <div className="ai-panel-tabs" role="tablist">
                <button
                    className={`ai-panel-tab ${activeTab === 'chat' ? 'active' : ''}`}
                    onClick={() => setActiveTab('chat')}
                    role="tab"
                    aria-selected={activeTab === 'chat'}
                >
                    <CmIcon name="message" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />对话
                </button>
                {hasLibrary && (
                    <button
                        className={`ai-panel-tab ${activeTab === 'library' ? 'active' : ''}`}
                        onClick={() => setActiveTab('library')}
                        role="tab"
                        aria-selected={activeTab === 'library'}
                    >
                        <CmIcon name="library" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />工作流库
                        <span className="ai-panel-tab-count">{libraryItems.length}</span>
                    </button>
                )}
            </div>

            {/* Library panel */}
            {activeTab === 'library' && <LibraryPanel />}

            {/* Chat panel */}
            {activeTab === 'chat' && (
                <>
                    <div className="ai-cc-header">
                        <div className="ai-cc-title">
                            <span className="ai-cc-title-icon"><CmIcon name="sparkles" size={16} /></span>
                            <span>AI 工作流助手</span>
                            {workflowDef && (
                                <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 400, marginLeft: 4 }}>
                                    · {workflowDef.name}
                                </span>
                            )}
                        </div>
                        <div className="ai-cc-actions">
                            {workflowDef && onTriggerExecution && onPollExecution && !showRunCard && (
                                <button
                                    className="ai-run-header-btn"
                                    onClick={() => setShowRunCard(true)}
                                    disabled={isStreaming}
                                    title="执行当前工作流"
                                >
                                    <CmIcon name="play" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />执行
                                </button>
                            )}
                            {sessionManager && (
                                <>
                                    <button
                                        onClick={() => {
                                            void sessionManager.createNewSession();
                                            onAiEvent?.({ type: 'session:created', timestamp: Date.now() });
                                        }}
                                        disabled={isStreaming}
                                        title="新建独立会话"
                                        aria-label="新建独立会话"
                                    >
                                        <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                                    </button>
                                    <button
                                        onClick={() => setOpenDrawer(d => d === 'sessions' ? 'none' : 'sessions')}
                                        title={`切换或管理会话（当前：${activeSessionTitle}）`}
                                        aria-label="会话列表"
                                        className={openDrawer === 'sessions' ? 'active' : ''}
                                    >
                                        <FolderOpen size={16} strokeWidth={1.75} aria-hidden="true" />
                                    </button>
                                </>
                            )}
                            <button
                                onClick={() => setOpenDrawer(d => d === 'memory' ? 'none' : 'memory')}
                                title="查看与编辑会话记忆"
                                aria-label="会话记忆"
                                className={`ai-memory-toggle-btn${openDrawer === 'memory' ? ' active' : ''}`}
                            >
                                <Bookmark size={16} strokeWidth={1.75} aria-hidden="true" />
                                {memoryBadgeCount > 0 && (
                                    <span className="ai-header-badge">{memoryBadgeCount}</span>
                                )}
                            </button>
                            {(onOpenCanvas || onCloseCanvas) && (
                                <button
                                    onClick={canvasOpen ? onCloseCanvas : onOpenCanvas}
                                    title={canvasOpen ? '关闭画布' : '查看画布'}
                                    aria-label={canvasOpen ? '关闭画布' : '查看画布'}
                                    className={`ai-canvas-toggle-btn${canvasOpen ? ' active' : ''}`}
                                >
                                    <CmIcon name="map" size={16} />
                                </button>
                            )}
                            {showConfigButton && (
                                <button onClick={onShowConfig} title="配置 AI 服务" aria-label="配置 AI 服务"><CmIcon name="settings" size={16} /></button>
                            )}
                            <button
                                onClick={() => { runner.reset(); clearMessages(); }}
                                title="清空对话"
                                aria-label="清空对话"
                            ><CmIcon name="trash" size={16} /></button>
                        </div>
                    </div>

                    {/* 会话列表抽屉 */}
                    {openDrawer === 'sessions' && sessionManager && (
                        <SessionHistoryPopover
                            sessionManager={sessionManager}
                            activeSessionId={activeSessionId}
                            activeSessionTitle={activeSessionTitle}
                            currentWorkflowName={workflowDef?.name}
                            isStreaming={isStreaming}
                            onClose={() => setOpenDrawer('none')}
                        />
                    )}

                    {/* 会话记忆与上下文抽屉 */}
                    {openDrawer === 'memory' && (
                        <SessionMemoryPanel
                            sessionNotes={sessionNotes}
                            rollingSummary={rollingSummary}
                            isCompacting={isCompacting}
                            isStreaming={isStreaming}
                            lastPromptTokens={lastPromptTokens}
                            contextWindow={resolvedBudgets.contextWindow}
                            messageCount={nonWelcomeMessages.length}
                            onAddNote={text => {
                                addSessionNote(text, { source: 'user' });
                                onAiEvent?.({ type: 'memory:fact_saved', timestamp: Date.now() });
                            }}
                            onUpdateNote={updateSessionNote}
                            onRemoveNote={removeSessionNote}
                            onCompactNow={() => { void runner.compactHistory({ force: true }); }}
                            onClose={() => setOpenDrawer('none')}
                        />
                    )}

                    {/* 会话持久化异常横幅（R2：不再静默丢数据） */}
                    {sessionSaveError && (
                        <div className="ai-storage-error-banner" role="alert">
                            <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>{sessionSaveError}</span>
                            <button
                                type="button"
                                onClick={() => setSessionSaveError(null)}
                                title="关闭提示"
                                aria-label="关闭存储错误提示"
                            >
                                <X size={13} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                        </div>
                    )}

                    {/* 多标签页并发锁提示横幅（R3） */}
                    {remoteLockedByTab && (
                        <div className="ai-multitab-lock-banner" role="status">
                            <Lock size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>另一浏览器标签页正在此会话中生成回复，完成后自动同步</span>
                            {sessionManager && (
                                <button
                                    type="button"
                                    className="ai-multitab-fork-btn"
                                    onClick={() => { void sessionManager.createNewSession(); }}
                                >
                                    新建独立会话
                                </button>
                            )}
                        </div>
                    )}

                    {/* F2: Runtime status banner */}
                    {mode === 'run' && runtimeStatus !== 'none' && (
                        <div className={`ai-runtime-banner ai-runtime-banner-${runtimeStatus}`}>
                            <span className="ai-runtime-banner-icon">
                                <CmIcon name={runtimeStatus === 'failed' ? 'x' : runtimeStatus === 'completed' ? 'approval' : 'activity'} size={14} />
                            </span>
                            <span className="ai-runtime-banner-text">
                                {runtimeStatus === 'failed' && '工作流执行失败 — AI 可协助分析原因'}
                                {runtimeStatus === 'completed' && '工作流执行完成 — AI 可生成摘要报告'}
                                {runtimeStatus === 'running' && '工作流执行中 — AI 可解释当前进度'}
                            </span>
                        </div>
                    )}

                    <div
                        ref={messagesContainerRef}
                        onScroll={handleMessagesScroll}
                        className="ai-cc-messages"
                        role="log"
                        aria-live="polite"
                        aria-relevant="additions"
                    >
                        {isRestricted && (
                            <div className="ai-permission-banner" role="alert">
                                <span className="ai-permission-icon"><CmIcon name="lock" size={16} /></span>
                                <span>{restrictionMessage}</span>
                            </div>
                        )}

                        {noApiKey && (
                            <div className="ai-onboarding-card">
                                <div className="ai-onboarding-icon"><CmIcon name="sparkles" size={16} /></div>
                                <div className="ai-onboarding-title">配置 AI 服务，开始使用</div>
                                <div className="ai-onboarding-desc">
                                    只需填写 API Key，即可用自然语言创建和编辑工作流。支持 OpenAI、Anthropic、DeepSeek、Groq 等主流服务。
                                </div>
                                <button className="ai-onboarding-btn" onClick={onShowConfig}>
                                    <CmIcon name="settings" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />立即配置
                                </button>
                            </div>
                        )}

                        {/* 超长会话按需展开更早消息按钮 */}
                        {hiddenMessageCount > 0 && (
                            <div className="ai-load-older-row">
                                <button
                                    type="button"
                                    className="ai-load-older-btn"
                                    onClick={() => setVisibleLimit(n => n + 100)}
                                >
                                    加载更早的 {Math.min(100, hiddenMessageCount)} 条消息（共隐藏 {hiddenMessageCount} 条）
                                </button>
                            </div>
                        )}

                        {/* Messages */}
                        {visibleMessages.map(msg => {
                            const isWelcome = msg.id === 'welcome';
                            const isEditingThis = editingMsgId === msg.id;
                            const isPinnedToast = pinnedToastMsgId === msg.id;
                            return (
                                <React.Fragment key={msg.id}>
                                    <div className={`ai-cc-msg-wrap ${msg.role}`}>
                                        {isEditingThis ? (
                                            <div className="ai-cc-msg-editor">
                                                <textarea
                                                    value={editingMsgText}
                                                    onChange={e => setEditingMsgText(e.target.value)}
                                                    rows={3}
                                                    aria-label="编辑消息并重发"
                                                />
                                                <div className="ai-cc-msg-editor-actions">
                                                    <button
                                                        type="button"
                                                        className="ai-msg-edit-confirm"
                                                        onClick={() => handleConfirmEditResend(msg.id)}
                                                    >
                                                        <Check size={13} strokeWidth={1.75} aria-hidden="true" />
                                                        <span>重发并从此处继续</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="ai-msg-edit-cancel"
                                                        onClick={() => setEditingMsgId(null)}
                                                    >
                                                        取消
                                                    </button>
                                                </div>
                                            </div>
                                        ) : (
                                            <div className={`ai-cc-msg ${msg.role}`}>
                                                {/* R4：中间推理步骤默认折叠展示，不丢过程也不喧宾夺主 */}
                                                {msg.role === 'assistant' && msg.stepNotes && msg.stepNotes.length > 0 && (
                                                    <details className="ai-step-notes-disclosure">
                                                        <summary>查看中间分析过程（{msg.stepNotes.length} 步）</summary>
                                                        <div className="ai-step-notes-list">
                                                            {msg.stepNotes.map((note, idx) => (
                                                                <div key={idx} className="ai-step-note-item">
                                                                    {renderMarkdown(note)}
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </details>
                                                )}
                                                {msg.role === 'assistant'
                                                    ? renderMarkdown(msg.content)
                                                    : msg.content
                                                }
                                            </div>
                                        )}

                                        {/* 消息悬浮操作条：固定到记忆 / 编辑重发 / 重新生成 */}
                                        {!isWelcome && !isEditingThis && !isStreaming && !remoteLockedByTab && (
                                            <div className="ai-cc-msg-toolbar">
                                                <button
                                                    type="button"
                                                    onClick={() => handlePinMessage(msg)}
                                                    title="固定到会话记忆（长对话压缩时不丢失）"
                                                    aria-label="固定到会话记忆"
                                                >
                                                    <Bookmark size={12} strokeWidth={1.75} aria-hidden="true" />
                                                    <span>{isPinnedToast ? '已记入记忆' : '记住'}</span>
                                                </button>
                                                {msg.role === 'user' && (
                                                    <button
                                                        type="button"
                                                        onClick={() => handleStartEditMessage(msg)}
                                                        title="编辑此消息并从该处重新对话"
                                                        aria-label="编辑并重发"
                                                    >
                                                        <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                                                        <span>编辑重发</span>
                                                    </button>
                                                )}
                                                {msg.role === 'assistant' && msg.id === lastAssistantId && (
                                                    <button
                                                        type="button"
                                                        onClick={() => handleRegenerateFromAssistant(msg.id)}
                                                        title="重新生成本轮回复"
                                                        aria-label="重新生成"
                                                    >
                                                        <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" />
                                                        <span>重新生成</span>
                                                    </button>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                    {msg.role === 'assistant' && <TurnNotices notices={msg.notices} />}
                                    {isWelcome && (
                                        <>
                                            {showTemplates && (
                                                <div className="ai-template-gallery">
                                                    <div className="ai-template-gallery-label">快速开始 — 选择一个场景模板</div>
                                                    <div className="ai-template-grid">
                                                        {WORKFLOW_TEMPLATES.map(t => (
                                                            <button
                                                                key={t.name}
                                                                className="ai-template-card"
                                                                onClick={() => handleChipClick(t.prompt)}
                                                                disabled={isStreaming}
                                                                title={t.prompt}
                                                            >
                                                                <span className="ai-template-icon"><CmIcon name={t.icon} size={18} /></span>
                                                                <span className="ai-template-name">{t.name}</span>
                                                                <span className="ai-template-desc">{t.desc}</span>
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                            {welcomeChips.length > 0 && (
                                                <div className="ai-welcome-chips">
                                                    {welcomeChips.map(chip => (
                                                        <button
                                                            key={chip}
                                                            className="ai-welcome-chip"
                                                            onClick={() => handleChipClick(chip)}
                                                            disabled={isStreaming}
                                                        >
                                                            {chip}
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                            {runtimeChips.length > 0 && (
                                                <div className="ai-follow-up-chips">
                                                    <div className="ai-follow-up-label">
                                                        {runtimeStatus === 'failed' ? '失败分析' : runtimeStatus === 'completed' ? '执行报告' : '执行洞察'}
                                                    </div>
                                                    {runtimeChips.map(chip => (
                                                        <button
                                                            key={chip}
                                                            className={`ai-welcome-chip follow-up runtime-${runtimeStatus}`}
                                                            onClick={() => handleChipClick(chip)}
                                                            disabled={isStreaming}
                                                        >
                                                            {chip}
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                        </>
                                    )}
                                </React.Fragment>
                            );
                        })}

                        {showRunCard && workflowDef && onTriggerExecution && onPollExecution && (
                            <WorkflowRunCard
                                workflowDef={workflowDef}
                                onTriggerExecution={onTriggerExecution}
                                onPollExecution={onPollExecution}
                                onClose={() => setShowRunCard(false)}
                            />
                        )}

                        {pendingProposal && !isStreaming && onAccept && onReject && (
                            <ProposalPreviewCard
                                proposal={pendingProposal}
                                currentDef={workflowDef}
                                isStale={isProposalStale}
                                onAccept={onAccept}
                                onReject={onReject}
                            />
                        )}

                        {pendingPlan && !isStreaming && (
                            <PlanCard
                                plan={pendingPlan}
                                onExecute={handleExecutePlan}
                                onCancel={handleCancelPlan}
                            />
                        )}

                        {showFailureCard && firstFailedTask && (
                            <FailureSummaryCard
                                taskRef={firstFailedTask.ref}
                                taskType={taskMap[firstFailedTask.ref]?.type ?? '未知类型'}
                                reason={firstFailedTask.reason}
                                onDiagnose={() => runner.send(`「${firstFailedTask.ref}」执行失败，请诊断失败原因并生成修复方案`)}
                                onDismiss={() => setDismissedFailureFor(currentExecutionId)}
                            />
                        )}

                        {pendingRepair && !isStreaming && (
                            <RepairCard
                                repair={pendingRepair}
                                capabilities={repairCapabilities}
                                onExecuteAction={handleRepairAction}
                                onDismiss={handleDismissRepair}
                            />
                        )}

                        {pendingClarification && !isStreaming && (
                            <ClarificationCard
                                clarification={pendingClarification}
                                onSelect={handleClarificationSelect}
                                onCustom={handleClarificationCustom}
                            />
                        )}

                        {pendingRecommendation && !isStreaming && (
                            <RecommendationCard
                                recommendation={pendingRecommendation}
                                onUseWorkflow={handleUseWorkflow}
                                onModifyWorkflow={handleModifyWorkflow}
                                onCreateNew={handleCreateNew}
                            />
                        )}

                        {isStreaming && (
                            <AgentTimeline
                                entries={timelineEntries}
                                activeLabel={toolStatus}
                                synthesisPhase={synthesisPhase}
                                workingDraft={workingDraft}
                            />
                        )}

                        {isStreaming && streamingText && (
                            <div className="ai-cc-streaming">
                                {renderMarkdown(streamingText)}
                                <span className="ai-streaming-cursor" />
                            </div>
                        )}

                        {isStreaming && !streamingText && !toolStatus && timelineEntries.length === 0 && (
                            <div className="ai-cc-thinking">
                                <div className="ai-skeleton-line" style={{ width: '80%' }} />
                                <div className="ai-skeleton-line" style={{ width: '60%' }} />
                                <div className="ai-skeleton-line" style={{ width: '70%' }} />
                            </div>
                        )}

                        {followUpChips && followUpChips.length > 0 && !isStreaming && (
                            <div className="ai-follow-up-chips">
                                <div className="ai-follow-up-label">继续优化</div>
                                {followUpChips.map(chip => (
                                    <button
                                        key={chip}
                                        className="ai-welcome-chip follow-up"
                                        onClick={() => handleChipClick(chip)}
                                    >
                                        {chip}
                                    </button>
                                ))}
                            </div>
                        )}

                        {durableCheckpoint && durableCheckpoint.status !== 'completed' && !isStreaming && (
                            <div className={`ai-checkpoint-card ${durableCheckpoint.status}`} role="region" aria-label="断点续跑恢复">
                                <div className="ai-checkpoint-header">
                                    <span className="ai-checkpoint-icon">
                                        <CmIcon name={durableCheckpoint.status === 'failed' ? 'zap' : 'pause'} size={14} />
                                    </span>
                                    <span className="ai-checkpoint-title">
                                        {durableCheckpoint.status === 'failed'
                                            ? '编排生成异常中断 · 已保存阶段断点'
                                            : durableCheckpoint.status === 'running'
                                                ? '编排生成被中断 · 可从当前断点继续'
                                                : '编排生成已暂停 · 可从当前断点继续'}
                                    </span>
                                </div>
                                <div className="ai-checkpoint-meta">
                                    <span>
                                        进度：
                                        {durableCheckpoint.phase === 'blueprint' ? '阶段 1/4（蓝图定义）'
                                            : durableCheckpoint.phase === 'topology' ? '阶段 2/4（拓扑编排）'
                                                : durableCheckpoint.phase === 'configure' ? '阶段 3/4（任务配置）'
                                                    : durableCheckpoint.phase === 'verify' ? '阶段 4/4（整体校验）'
                                                        : `第 ${durableCheckpoint.stepIndex} 步`}
                                    </span>
                                    {durableCheckpoint.workingDraft?.name && (
                                        <span>
                                            草稿：{durableCheckpoint.workingDraft.name}
                                            {Array.isArray(durableCheckpoint.workingDraft.tasks) && durableCheckpoint.workingDraft.tasks.length > 0
                                                ? `（已构建 ${durableCheckpoint.workingDraft.tasks.length} 个顶层节点）`
                                                : ''}
                                        </span>
                                    )}
                                    {durableCheckpoint.lastError && (
                                        <span>原因：{durableCheckpoint.lastError}</span>
                                    )}
                                </div>
                                {pendingSend && (
                                    <div className="ai-checkpoint-pending" role="status">
                                        <span>
                                            「{pendingSend.text.length > 40 ? `${pendingSend.text.slice(0, 40)}…` : pendingSend.text}」还没有发送：上次的生成没完成，发送新消息会放弃这个断点。
                                        </span>
                                        <div className="ai-checkpoint-actions">
                                            <button
                                                className="ai-checkpoint-btn resume"
                                                onClick={() => { void runner.resume(pendingSend.text); }}
                                            >
                                                <CmIcon name="play" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />继续上次（把这条作为补充要求）
                                            </button>
                                            <button
                                                className="ai-checkpoint-btn discard"
                                                onClick={() => { void runner.send(pendingSend.text, { modelText: pendingSend.modelText, discardCheckpoint: true }); }}
                                            >
                                                放弃断点并发送
                                            </button>
                                            <button
                                                className="ai-checkpoint-btn discard"
                                                onClick={() => setPendingSend(null)}
                                            >
                                                暂不发送
                                            </button>
                                        </div>
                                    </div>
                                )}
                                {!pendingSend && (
                                    <div className="ai-checkpoint-actions">
                                        <button
                                            className="ai-checkpoint-btn resume"
                                            onClick={() => runner.resume()}
                                        >
                                            <CmIcon name="play" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />从断点继续生成
                                        </button>
                                        {durableCheckpoint.workingDraft && Array.isArray(durableCheckpoint.workingDraft.tasks) && durableCheckpoint.workingDraft.tasks.length > 0 && (
                                            <button
                                                className="ai-checkpoint-btn commit"
                                                onClick={() => runner.commitDraftNow()}
                                                title="对当前已生成的草稿立即执行语义校验并生成变更方案"
                                            >
                                                <CmIcon name="approval" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />校验并采用当前草稿
                                            </button>
                                        )}
                                        <button
                                            className="ai-checkpoint-btn discard"
                                            onClick={() => clearCheckpoint()}
                                        >
                                            <X size={14} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />放弃断点
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}

                        {retryInput && !isStreaming && !durableCheckpoint && (
                            <div className="ai-retry-row">
                                <button
                                    className="ai-retry-btn"
                                    onClick={() => {
                                        const t = retryInput;
                                        const modelText = retryModelText ?? undefined;
                                        setRetryInput(null);
                                        runner.send(t, modelText ? { modelText } : {});
                                    }}
                                >
                                    <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />重试上一条消息
                                </button>
                            </div>
                        )}

                        <div ref={messagesEndRef} />
                    </div>

                    {/* R10：用户向上滚动浏览历史时出现的悬浮「回到底部」胶囊 */}
                    {!isNearBottom && (
                        <div className="ai-scroll-bottom-row">
                            <button
                                type="button"
                                className="ai-scroll-bottom-btn"
                                onClick={() => scrollToBottom('smooth')}
                            >
                                <ArrowDown size={13} strokeWidth={1.75} aria-hidden="true" />
                                <span>{isStreaming ? '查看最新生成' : '回到底部'}</span>
                            </button>
                        </div>
                    )}

                    {/* Undo button */}
                    {undoStack.length > 0 && !isStreaming && !pendingProposal && (
                        <div className="ai-undo-row">
                            <button className="ai-undo-btn" onClick={handleUndo} title="撤销最近一次 AI 变更，恢复到变更前的状态">
                                <CmIcon name="undo" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />撤销上次 AI 变更
                                <span className="ai-undo-depth">{undoStack.length}</span>
                            </button>
                        </div>
                    )}

                    {/* E2: Selected node context strip */}
                    {selectedTask && !isStreaming && (
                        <div className="ai-node-context-strip">
                            <div className="ai-node-context-header">
                                <span className="ai-node-context-label">
                                    <span className="ai-node-context-type">{selectedTask.type}</span>
                                    <span className="ai-node-context-ref">{selectedTask.taskReferenceName}</span>
                                </span>
                                <button
                                    className="ai-node-context-dismiss"
                                    onClick={() => selectTaskAction(null)}
                                    title="取消选中"
                                    aria-label="取消选中节点"
                                >
                                    <X size={12} strokeWidth={1.75} aria-hidden="true" />
                                </button>
                            </div>
                            <div className="ai-node-context-chips">
                                {selectedTaskErrors.length > 0 && canEdit && (
                                    <button
                                        className="ai-node-context-chip error-fix"
                                        onClick={() => handleChipClick(`修复「${selectedTask.taskReferenceName}」的 ${selectedTaskErrors.length} 个校验错误`)}
                                    >
                                        <CmIcon name="wrench" size={14} style={{ verticalAlign: -2, marginRight: 4 }} />修复 {selectedTaskErrors.length} 个校验错误
                                    </button>
                                )}
                                {buildNodeChips(
                                    selectedTask.taskReferenceName,
                                    selectedTask.type,
                                    executionData?.[selectedTask.taskReferenceName]?.status,
                                ).map(chip => (
                                    <button
                                        key={chip}
                                        className="ai-node-context-chip"
                                        onClick={() => handleChipClick(chip)}
                                    >
                                        {chip}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* 生成中排队消息条 */}
                    {queuedInputs.length > 0 && (
                        <div className="ai-queued-inputs-bar" role="status">
                            {queuedInputs.map(item => (
                                <div key={item.id} className="ai-queued-input-pill">
                                    <Clock size={12} strokeWidth={1.75} aria-hidden="true" />
                                    <span className="ai-queued-status-word">排队中</span>
                                    <span className="ai-queued-text">{item.text}</span>
                                    <button
                                        type="button"
                                        onClick={() => removeQueuedInput(item.id)}
                                        title="取消发送此排队消息"
                                        aria-label="移除排队消息"
                                    >
                                        <X size={12} strokeWidth={1.75} aria-hidden="true" />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}

                    <div className="ai-cc-input-area">
                        {/* 斜杠快捷命令建议浮层 */}
                        {matchingSlashCommands.length > 0 && (
                            <div className="ai-popup-menu" role="listbox" aria-label="快捷命令">
                                {matchingSlashCommands.map(sc => (
                                    <button
                                        key={sc.cmd}
                                        type="button"
                                        className="ai-popup-menu-item"
                                        onClick={() => {
                                            setInputValue('');
                                            executeSlashCommand(sc.cmd);
                                        }}
                                    >
                                        <code className="ai-popup-cmd-code">{sc.cmd}</code>
                                        <span className="ai-popup-cmd-label">{sc.label}</span>
                                        <span className="ai-popup-cmd-desc">{sc.desc}</span>
                                    </button>
                                ))}
                            </div>
                        )}

                        {/* @ 节点与能力引用菜单 */}
                        {showMentionMenu && mentionCandidates.length > 0 && (
                            <div className="ai-popup-menu" role="listbox" aria-label="引用节点或能力">
                                {mentionCandidates.map(cand => (
                                    <button
                                        key={cand.id}
                                        type="button"
                                        className="ai-popup-menu-item"
                                        onClick={() => handlePickMention(cand)}
                                    >
                                        <span className={`ai-mention-kind-tag ${cand.kind}`}>
                                            {cand.kind === 'task' ? '节点' : '能力'}
                                        </span>
                                        <code className="ai-popup-cmd-code">@{cand.label}</code>
                                    </button>
                                ))}
                            </div>
                        )}

                        {/* 已附加的 @ 引用标签 + 上下文用量状态条（仅在已有附件、对话已开始或后台整理记忆时呈现） */}
                        {(attachments.length > 0 || lastPromptTokens > 0 || isCompacting) && (
                            <div className="ai-input-meta-strip">
                                <div className="ai-attached-chips">
                                    {attachments.map(att => (
                                        <span key={att.id} className="ai-attached-chip">
                                            <AtSign size={11} strokeWidth={1.75} aria-hidden="true" />
                                            <code>{att.label}</code>
                                            <button
                                                type="button"
                                                onClick={() => setAttachments(prev => prev.filter(a => a.id !== att.id))}
                                                title="移除引用"
                                                aria-label={`移除引用 ${att.label}`}
                                            >
                                                <X size={11} strokeWidth={1.75} aria-hidden="true" />
                                            </button>
                                        </span>
                                    ))}
                                </div>
                                {(lastPromptTokens > 0 || isCompacting) && (
                                    <button
                                        type="button"
                                        className={`ai-context-usage-pill${contextUsagePct >= 65 ? ' warning' : ''}`}
                                        onClick={() => setOpenDrawer(d => d === 'memory' ? 'none' : 'memory')}
                                        title="点击查看会话记忆与上下文详情"
                                    >
                                        <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
                                        <span>
                                            {isCompacting
                                                ? '正在整理早期对话…'
                                                : `上下文 ${contextUsagePct}%`}
                                        </span>
                                    </button>
                                )}
                            </div>
                        )}

                        <div className="ai-cc-input-container">
                            <textarea
                                ref={textareaRef}
                                value={inputValue}
                                onChange={handleInputChange}
                                onInput={autoResize}
                                onKeyDown={handleKeyDown}
                                placeholder={
                                    remoteLockedByTab ? '另一标签页正在生成回复…'
                                        : isStreaming ? 'AI 正在生成，可继续输入下一条消息排队…'
                                            : pendingProposal ? '继续描述修改意见，或点击上方"应用变更"…'
                                                : '描述你想要的工作流...（Shift+Enter 换行）'
                                }
                                aria-label="向 AI 描述你想要的工作流"
                                disabled={remoteLockedByTab}
                                rows={1}
                            />
                            {isStreaming ? (
                                <div className="ai-streaming-btn-group">
                                    {inputValue.trim() && (
                                        <button
                                            className="ai-cc-send-btn queue"
                                            onClick={handleSend}
                                            title="加入发送队列（当前回复完成后自动发送）"
                                            aria-label="加入发送队列"
                                        >
                                            <ListPlus size={16} strokeWidth={1.75} aria-hidden="true" />
                                        </button>
                                    )}
                                    <button
                                        className="ai-cc-send-btn stop"
                                        onClick={handleStop}
                                        title="停止"
                                        aria-label="停止生成"
                                    >
                                        <CmIcon name="stop" size={16} />
                                    </button>
                                </div>
                            ) : (
                                <button
                                    className="ai-cc-send-btn"
                                    onClick={handleSend}
                                    disabled={remoteLockedByTab}
                                    title="发送（Enter）"
                                    aria-label="发送消息"
                                >
                                    <CmIcon name="send" size={16} />
                                </button>
                            )}
                        </div>
                    </div>
                </>
            )}
        </>
    );
};

export default AiCommandCenter;
