import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import './AIChatPanel.css';
import DiffCard from './DiffCard';

import { createAiStore, type AiChatMessage, type ProposedChange } from '../../store/aiStore';
import useLibraryStoreSingleton from '../../store/libraryStore';
import {
    useActiveWorkflowStore,
    useActiveWorkflowStoreApi,
    useActiveIdeEventBus,
    useIdeStoresOptional,
    useIsIdeKeyboardActive,
} from '../../store/ideStoresContext';
import { useShallow } from 'zustand/react/shallow';
import { isAiConfigured, type AIServiceConfig } from '../../services/ai/protocolAdapter';
import { toolRegistry as toolRegistrySingleton } from '../../services/ai/toolRegistry';
import type { AgentRunner } from '../../services/ai/agentRunner';
import type { DiffSummary } from '../../services/ai/toolExecutor';
import type { TaskType, WorkflowDef } from '../../types/conductor';
import type { WorkflowDiff, WorkflowDiffRow } from '../../types/workflow';
import { Check, Copy, Rocket, Sparkles, Square, Trash2 } from 'lucide-react';

interface AIChatPanelProps {
    aiConfig?: Partial<AIServiceConfig>;
}

interface MessageProposalCardState {
    proposalId: string;
    proposedDef: WorkflowDef;
    baselineDef: WorkflowDef | null;
    diff: WorkflowDiff;
    applied: boolean;
}

const loadAgentRunner = () => import('../../services/ai/agentRunner');

function isCanvasEmpty(def: WorkflowDef | null | undefined): boolean {
    return !def || !Array.isArray(def.tasks) || def.tasks.length === 0;
}

function summarizeProposalDiff(diff: DiffSummary): string {
    const parts: string[] = [];
    if (diff.added.length > 0) parts.push(`新增 ${diff.added.length} 个任务（${diff.added.slice(0, 4).join(', ')}${diff.added.length > 4 ? '…' : ''}）`);
    if (diff.modified.length > 0) parts.push(`修改 ${diff.modified.length} 个任务（${diff.modified.slice(0, 4).join(', ')}${diff.modified.length > 4 ? '…' : ''}）`);
    if (diff.removed.length > 0) parts.push(`移除 ${diff.removed.length} 个任务（${diff.removed.slice(0, 4).join(', ')}${diff.removed.length > 4 ? '…' : ''}）`);
    if (parts.length === 0 && diff.propsChanged) parts.push('更新工作流元信息与参数契约');
    return parts.join('；') || '应用 AI 生成的工作流变更';
}

function toWorkflowDiffCard(diff: DiffSummary, emptyCanvas: boolean, summaryOverride?: string): WorkflowDiff {
    const rows: WorkflowDiffRow[] = [
        ...diff.added.map((ref) => ({ kind: 'add' as const, desc: `新增节点 ${ref}` })),
        ...diff.modified.map((ref) => ({ kind: 'mod' as const, desc: `修改节点 ${ref}` })),
        ...diff.removed.map((ref) => ({ kind: 'del' as const, desc: `移除节点 ${ref}` })),
        ...(diff.propsChanged ? [{ kind: 'mod' as const, desc: '更新工作流属性与输入输出契约' }] : []),
    ];
    const kind: WorkflowDiff['kind'] = emptyCanvas
        ? 'replace'
        : diff.added.length > 0 && diff.modified.length === 0 && diff.removed.length === 0 && !diff.propsChanged
            ? 'add'
            : diff.removed.length > 0 && diff.added.length === 0 && diff.modified.length === 0 && !diff.propsChanged
                ? 'del'
                : 'mod';
    return {
        kind,
        summary: summaryOverride ?? summarizeProposalDiff(diff),
        rows,
    };
}

function buildProposalEntry(
    proposal: ProposedChange,
    baselineDef: WorkflowDef | null,
    summaryOverride?: string,
): MessageProposalCardState {
    return {
        proposalId: proposal.id,
        proposedDef: proposal.proposedDef,
        baselineDef,
        diff: toWorkflowDiffCard(proposal.diff, isCanvasEmpty(baselineDef), summaryOverride),
        applied: false,
    };
}

/** Lightweight markdown renderer — no external deps */
const renderMessageContent = (content: string): React.ReactNode => {
    const parts = content.split(/(```[\s\S]*?```)/);
    return parts.map((part, i) => {
        if (part.startsWith('```') && part.endsWith('```')) {
            const inner = part.slice(3, -3);
            const newlineIdx = inner.indexOf('\n');
            const code = newlineIdx >= 0 ? inner.slice(newlineIdx + 1) : inner;
            return <pre key={i}><code>{code}</code></pre>;
        }
        return <span key={i}>{renderInline(part)}</span>;
    });
};

const renderInline = (text: string): React.ReactNode => {
    const tokens: React.ReactNode[] = [];
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\n)/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = re.exec(text)) !== null) {
        if (match.index > lastIndex) {
            tokens.push(text.slice(lastIndex, match.index));
        }
        const m = match[0];
        if (m.startsWith('**') && m.endsWith('**')) {
            tokens.push(<strong key={match.index}>{m.slice(2, -2)}</strong>);
        } else if (m.startsWith('`') && m.endsWith('`')) {
            tokens.push(<code key={match.index}>{m.slice(1, -1)}</code>);
        } else if (m === '\n') {
            tokens.push(<br key={match.index} />);
        }
        lastIndex = match.index + m.length;
    }
    if (lastIndex < text.length) {
        tokens.push(text.slice(lastIndex));
    }
    return tokens;
};

const AIChatPanel: React.FC<AIChatPanelProps> = ({ aiConfig }) => {
    const ideStores = useIdeStoresOptional();
    const wfStoreApi = useActiveWorkflowStoreApi();
    const [fallbackAiStore] = useState(() => createAiStore(false, {
        getBaselineDef: () => wfStoreApi.getState().workflowDef,
    }));
    const activeAiStore = ideStores?.aiStore ?? fallbackAiStore;
    const activeLibraryStore = ideStores?.libraryStore ?? useLibraryStoreSingleton;
    const activeToolRegistry = ideStores?.toolRegistry ?? toolRegistrySingleton;

    const { setWorkflow, mode } = useActiveWorkflowStore(useShallow((s) => ({
        setWorkflow: s.setWorkflow,
        mode: s.mode,
    })));

    const { messages, isStreaming, streamingText, toolStatus, storeAiConfig } = activeAiStore(useShallow((s) => ({
        messages: s.messages,
        isStreaming: s.isStreaming,
        streamingText: s.streamingText,
        toolStatus: s.toolStatus,
        storeAiConfig: s.config,
    })));

    const resolvedAiConfig = useMemo<Partial<AIServiceConfig>>(() => {
        if (!aiConfig) return storeAiConfig;
        return {
            ...storeAiConfig,
            ...aiConfig,
            apiKey: aiConfig.apiKey?.trim() ? aiConfig.apiKey : (storeAiConfig.apiKey || aiConfig.apiKey || ''),
            transport: aiConfig.transport ?? storeAiConfig.transport,
        };
    }, [aiConfig, storeAiConfig]);

    const [isOpen, setIsOpen] = useState(false);
    const [inputValue, setInputValue] = useState('');
    const [demoLoading, setDemoLoading] = useState(false);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [proposalsByMsg, setProposalsByMsg] = useState<Record<string, MessageProposalCardState>>(() => {
        const initialProposal = activeAiStore.getState().pendingProposal;
        if (!initialProposal) return {};
        return {
            [initialProposal.messageId]: buildProposalEntry(initialProposal, wfStoreApi.getState().workflowDef),
        };
    });

    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const runnerRef = useRef<AgentRunner | null>(null);
    const demoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const isLoading = isStreaming || demoLoading;

    // 侧栏展开时在后台预热 AgentRunner 模块，发送首条消息零等待；未展开面板时不触发加载
    useEffect(() => {
        if (isOpen && isAiConfigured(resolvedAiConfig)) {
            void loadAgentRunner();
        }
    }, [isOpen, resolvedAiConfig]);

    // 订阅本实例 aiStore 的提案变化：
    // 1. 无论是侧栏对话还是画布 Cmd+K 生成的新提案，都同步绑定到对应消息的 DiffCard；
    // 2. 若用户直接在画布顶部 Shadow Graph 浮条点击「全部采纳」，侧栏卡片自动切换为「已应用」。
    useEffect(() => {
        const unsub = activeAiStore.subscribe((state, prevState) => {
            const nextProposal = state.pendingProposal;
            const prevProposal = prevState.pendingProposal;
            if (nextProposal && nextProposal.id !== prevProposal?.id) {
                const baselineDef = wfStoreApi.getState().workflowDef;
                setProposalsByMsg((prev) => ({
                    ...prev,
                    [nextProposal.messageId]: buildProposalEntry(nextProposal, baselineDef),
                }));
            } else if (!nextProposal && prevProposal && state.metrics.acceptedProposals > prevState.metrics.acceptedProposals) {
                setProposalsByMsg((prev) => {
                    const existing = prev[prevProposal.messageId];
                    if (!existing || existing.applied) return prev;
                    return {
                        ...prev,
                        [prevProposal.messageId]: { ...existing, applied: true },
                    };
                });
            }
        });
        return unsub;
    }, [activeAiStore, wfStoreApi]);

    // ─── Proposal apply / undo ────────────────────────────────────────────
    const handleApplyProposal = useCallback((msgId: string) => {
        const entry = proposalsByMsg[msgId];
        if (!entry || entry.applied) return;
        const currentDef = wfStoreApi.getState().workflowDef;
        if (currentDef) {
            activeAiStore.getState().pushUndo(currentDef);
        }
        setWorkflow(entry.proposedDef);
        if (activeAiStore.getState().pendingProposal?.id === entry.proposalId) {
            activeAiStore.getState().recordAccept();
            activeAiStore.getState().clearProposal();
        }
        activeAiStore.getState().addSessionNote(`已应用方案：${entry.diff.summary}`);
        setProposalsByMsg((prev) => ({
            ...prev,
            [msgId]: { ...entry, baselineDef: currentDef, applied: true },
        }));
    }, [proposalsByMsg, wfStoreApi, activeAiStore, setWorkflow]);

    const handleUndoProposal = useCallback((msgId: string) => {
        const entry = proposalsByMsg[msgId];
        if (!entry || !entry.applied) return;
        if (entry.baselineDef) {
            setWorkflow(entry.baselineDef);
        } else {
            wfStoreApi.setState({
                workflowDef: null,
                nodes: [],
                edges: [],
                taskMap: {},
                selectedTask: null,
                isDetailPanelOpen: false,
                graphStale: false,
                validationResults: { isValid: true, errors: [], warnings: [] },
            });
        }
        activeAiStore.getState().addSessionNote(`已撤销方案：${entry.diff.summary}`);
        setProposalsByMsg((prev) => ({
            ...prev,
            [msgId]: { ...entry, applied: false },
        }));
    }, [proposalsByMsg, setWorkflow, wfStoreApi, activeAiStore]);

    const autoResize = () => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = Math.min(el.scrollHeight, 120) + 'px';
    };

    const resetTextareaHeight = () => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
    };

    // Cleanup on unmount
    useEffect(() => {
        return () => {
            runnerRef.current?.abort();
            if (demoTimerRef.current) clearTimeout(demoTimerRef.current);
        };
    }, []);

    // Store 引用变化时重置缓存的 AgentRunner 实例
    useEffect(() => {
        runnerRef.current = null;
    }, [
        activeAiStore,
        activeLibraryStore,
        activeToolRegistry,
        wfStoreApi,
        ideStores?.ruleEngine,
        ideStores?.schemaRegistry,
        ideStores?.libraryCatalog,
    ]);

    const eventBus = useActiveIdeEventBus();
    const isKeyboardActive = useIsIdeKeyboardActive();

    // 监听打开面板事件：
    // 1. IDE 内部入口（EmptyStatePanel「AI 生成」与 ref.openAiChat()）走本实例 eventBus，精确命中当前实例；
    // 2. 兼容宿主旧代码派发的 window CustomEvent('open-ai-chat')（已弃用），多实例下仅当前激活实例响应。
    useEffect(() => {
        const offBus = eventBus.on('open-ai-chat', () => setIsOpen(true));
        const onWindowOpen = () => {
            if (!isKeyboardActive()) return;
            setIsOpen(true);
        };
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('open-ai-chat', onWindowOpen);
        }
        return () => {
            offBus();
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('open-ai-chat', onWindowOpen);
            }
        };
    }, [eventBus, isKeyboardActive]);

    const scrollToBottom = () => {
        messagesEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
    };

    useEffect(() => {
        if (isOpen) {
            scrollToBottom();
        }
    }, [messages, isOpen, streamingText, toolStatus]);

    const handleSend = async (retryContent?: string) => {
        const text = retryContent || inputValue.trim();
        if (!text || isLoading) return;

        if (!retryContent) {
            setInputValue('');
            resetTextareaHeight();
        }

        if (!isAiConfigured(resolvedAiConfig)) {
            activeAiStore.getState().addMessage({ role: 'user', content: text });
            setDemoLoading(true);
            if (demoTimerRef.current) clearTimeout(demoTimerRef.current);
            demoTimerRef.current = setTimeout(() => {
                demoTimerRef.current = null;
                const currentDef = wfStoreApi.getState().workflowDef;
                const canvasEmpty = isCanvasEmpty(currentDef);
                const demoWorkflow: WorkflowDef = {
                    name: 'demo_approval_workflow',
                    description: '演示审批流程',
                    version: 1,
                    schemaVersion: 2,
                    tasks: [
                        { name: 'submit_request', taskReferenceName: 'submit_request', type: 'SIMPLE' as TaskType, inputParameters: {} },
                        { name: 'human_approval', taskReferenceName: 'human_approval', type: 'HUMAN' as TaskType, inputParameters: {} },
                        { name: 'process_result', taskReferenceName: 'process_result', type: 'SIMPLE' as TaskType, inputParameters: {} },
                    ],
                };
                const configHint = '未配置 AI 服务，AI 助手暂时只能演示。请由集成方通过 `aiConfig` 传入 API Key 或代理服务（演示站点可点击标题栏的「AI 配置」按钮填写）后重试。';
                if (canvasEmpty) {
                    const msgId = activeAiStore.getState().addMessage({
                        role: 'assistant',
                        content: `**演示模式**：${configHint}\n\n下面是一个示例审批流程，可应用到空白画布上体验。`,
                    });
                    const demoDiff: DiffSummary = {
                        added: ['submit_request', 'human_approval', 'process_result'],
                        modified: [],
                        removed: [],
                        propsChanged: false,
                    };
                    activeAiStore.getState().setProposal({
                        proposedDef: demoWorkflow,
                        diff: demoDiff,
                        messageId: msgId,
                    });
                    const created = activeAiStore.getState().pendingProposal;
                    if (created) {
                        setProposalsByMsg((prev) => ({
                            ...prev,
                            [msgId]: buildProposalEntry(created, currentDef, '生成三步审批流程（演示）'),
                        }));
                    }
                } else {
                    activeAiStore.getState().addMessage({
                        role: 'assistant',
                        content: `**演示模式**：${configHint}\n\n当前画布已有工作流，演示模式不会改动它。`,
                    });
                }
                setDemoLoading(false);
            }, 400);
            return;
        }

        activeAiStore.getState().setConfig({ ...resolvedAiConfig });

        try {
            const { AgentRunner: LoadedAgentRunner } = await loadAgentRunner();
            const runner = runnerRef.current ?? new LoadedAgentRunner(
                () => ({ aiPermissions: { canEdit: wfStoreApi.getState().mode !== 'run' } }),
                {
                    aiStore: activeAiStore,
                    libraryStore: activeLibraryStore,
                    toolRegistry: activeToolRegistry,
                    workflowStore: wfStoreApi,
                    ruleEngine: ideStores?.ruleEngine,
                    schemaRegistry: ideStores?.schemaRegistry,
                    libraryCatalog: ideStores?.libraryCatalog,
                },
            );
            runnerRef.current = runner;
            await runner.send(text, { discardCheckpoint: true });
        } catch (err: unknown) {
            if (err instanceof Error && err.name === 'AbortError') return;
            const errMsg = err instanceof Error && err.message
                ? err.message
                : 'AI 服务返回了无法识别的错误。请重试；如持续出现，请联系管理员。';
            activeAiStore.getState().addMessage({
                role: 'assistant',
                content: `**出错了**：${errMsg}`,
                status: 'error',
            });
            activeAiStore.getState().setStreaming(false);
        }
    };

    const handleStop = () => {
        runnerRef.current?.abort();
        if (demoTimerRef.current) {
            clearTimeout(demoTimerRef.current);
            demoTimerRef.current = null;
            setDemoLoading(false);
        }
    };

    const handleClear = () => {
        runnerRef.current?.reset();
        if (demoTimerRef.current) {
            clearTimeout(demoTimerRef.current);
            demoTimerRef.current = null;
        }
        setDemoLoading(false);
        setProposalsByMsg({});
        activeAiStore.getState().clearMessages();
    };

    const handleCopy = (msg: AiChatMessage) => {
        void navigator.clipboard?.writeText(msg.content ?? '');
        setCopiedId(msg.id);
        setTimeout(() => setCopiedId(null), 1500);
    };

    const handleKeyPress = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void handleSend();
        }
    };

    // AI 助手仅在编辑模式下可用；只读/运行态不渲染，避免功能混乱
    if (mode !== 'edit') return null;

    if (!isOpen) {
        return (
            <div className="ai-chat-panel collapsed" onClick={() => setIsOpen(true)}>
                <div className="ai-header" style={{ borderBottom: 'none' }}>
                    <div className="ai-title">
                        <span className="ai-sparkles"><Sparkles size={14} strokeWidth={1.75} aria-hidden="true" /></span>
                        AI 助手
                    </div>
                </div>
            </div>
        );
    }

    const visibleMessages = messages.filter(
        (m, idx) => !(isStreaming && idx === messages.length - 1 && m.role === 'assistant' && !m.content),
    );

    return (
        <div className="ai-chat-panel">
            <div className="ai-header">
                <div className="ai-title">
                    <span className="ai-sparkles"><Sparkles size={14} strokeWidth={1.75} aria-hidden="true" /></span>
                    AI 助手
                </div>
                <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <button className="ai-close" onClick={handleClear} title="清空对话"><Trash2 size={14} strokeWidth={1.75} aria-hidden="true" /></button>
                    <button className="ai-close" onClick={() => setIsOpen(false)}>×</button>
                </div>
            </div>

            <div className="ai-messages">
                {visibleMessages.map((msg) => {
                    const roleClass = msg.role === 'assistant' ? 'ai' : 'user';
                    const proposalEntry = proposalsByMsg[msg.id];
                    return (
                        <div key={msg.id} className={`message ${roleClass}${msg.status === 'error' ? ' error' : ''}`}>
                            <div className="message-content">
                                {msg.role === 'assistant' ? (
                                    renderMessageContent(msg.content ?? '')
                                ) : (
                                    msg.content
                                )}
                            </div>
                            {proposalEntry && (
                                <DiffCard
                                    diff={proposalEntry.diff}
                                    applied={proposalEntry.applied}
                                    onApply={() => handleApplyProposal(msg.id)}
                                    onUndo={() => handleUndoProposal(msg.id)}
                                />
                            )}
                            {msg.role === 'assistant' && msg.content && (
                                <button
                                    className="copy-btn"
                                    onClick={() => handleCopy(msg)}
                                    title="复制"
                                >
                                    {copiedId === msg.id ? <Check size={14} strokeWidth={1.75} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
                                </button>
                            )}
                        </div>
                    );
                })}
                {/* Streaming content */}
                {isLoading && streamingText && (
                    <div className="message ai" style={{ opacity: 0.9 }}>
                        <div className="message-content">
                            {renderMessageContent(streamingText)}
                        </div>
                        {toolStatus && (
                            <div style={{ marginTop: 6, fontSize: 11, color: 'var(--text-secondary)' }}>
                                {toolStatus}
                            </div>
                        )}
                        <span className="streaming-cursor">▊</span>
                    </div>
                )}
                {/* Thinking skeleton */}
                {isLoading && !streamingText && (
                    <div className="message ai thinking-skeleton">
                        {toolStatus && (
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginBottom: 4 }}>
                                {toolStatus}
                            </div>
                        )}
                        <div className="skeleton-line" style={{ width: '80%' }} />
                        <div className="skeleton-line" style={{ width: '60%' }} />
                        <div className="skeleton-line" style={{ width: '70%' }} />
                    </div>
                )}
                <div ref={messagesEndRef} />
            </div>

            <div className="ai-input-area">
                <div className="ai-input-container">
                    <textarea
                        ref={textareaRef}
                        className="ai-input"
                        placeholder={isLoading ? 'AI 正在响应...' : '描述您的需求…（Shift+Enter 换行）'}
                        value={inputValue}
                        onChange={(e) => setInputValue(e.target.value)}
                        onInput={autoResize}
                        onKeyDown={handleKeyPress}
                        disabled={isLoading}
                        rows={2}
                    />
                    {isLoading ? (
                        <button className="ai-send stop" onClick={handleStop} title="停止生成" aria-label="停止生成">
                            <Square size={14} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                    ) : (
                        <button className="ai-send" onClick={() => { void handleSend(); }} title="发送">
                            <Rocket size={14} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};

export default AIChatPanel;
