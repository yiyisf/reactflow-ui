import React, { useState, useRef, useEffect, useCallback } from 'react';
import './AIChatPanel.css';
import DiffCard from './DiffCard';

import { useActiveWorkflowStore, useActiveIdeEventBus, useIsIdeKeyboardActive } from '../../store/ideStoresContext';
import { useShallow } from 'zustand/react/shallow';
import { callAICopilotStream, CONDUCTOR_SYSTEM_PROMPT, ChatMessage, AIServiceConfig, isAiConfigured } from '../../services/aiService';
import { generateWorkflowSuggestionPrompt } from '../../services/promptTemplates';
import { AIChatMessage } from '../../types/workflow';
import { applyWorkflowDiff, parseDiffFromAIResponse } from '../../utils/workflowDiff';
import { buildModelHistory, formatSessionMemory, type HistoryMessage } from '../../services/ai/conversationMemory';
import { TaskType } from '../../types/conductor';
import { Check, Copy, Rocket, Sparkles, Square, Trash2 } from 'lucide-react';

interface AIChatPanelProps {
    aiConfig?: Partial<AIServiceConfig>;
}

const WELCOME_MESSAGE: AIChatMessage = {
    id: '1',
    role: 'ai',
    content: '你好！我是您的流程助手。我可以帮你生成工作流框架、优化逻辑或提供参数配置建议。你想实现什么样的流程？',
};

/** Lightweight markdown renderer — no external deps */
const renderMessageContent = (content: string): React.ReactNode => {
    // Split by code blocks first
    const parts = content.split(/(```[\s\S]*?```)/);
    return parts.map((part, i) => {
        // Code block
        if (part.startsWith('```') && part.endsWith('```')) {
            const inner = part.slice(3, -3);
            const newlineIdx = inner.indexOf('\n');
            const code = newlineIdx >= 0 ? inner.slice(newlineIdx + 1) : inner;
            return <pre key={i}><code>{code}</code></pre>;
        }
        // Inline formatting
        return <span key={i}>{renderInline(part)}</span>;
    });
};

const renderInline = (text: string): React.ReactNode => {
    // Process bold, inline code, and newlines
    const tokens: React.ReactNode[] = [];
    // Split by **bold** and `inline code`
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
    const { workflowDef, setWorkflow, mode } = useActiveWorkflowStore(useShallow((s) => ({
            workflowDef: s.workflowDef,
            setWorkflow: s.setWorkflow,
            mode: s.mode,
        })));
    const [isOpen, setIsOpen] = useState(false);
    const [inputValue, setInputValue] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [messages, setMessages] = useState<AIChatMessage[]>([WELCOME_MESSAGE]);
    const [streamingContent, setStreamingContent] = useState('');
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const abortRef = useRef<AbortController | null>(null);

    // ─── Diff apply / undo ────────────────────────────────────────────────
    const handleApplyDiff = useCallback((msg: AIChatMessage) => {
        if (!msg.diff || msg.applied || !workflowDef) return;
        const { next, inverse } = applyWorkflowDiff(workflowDef, msg.diff);
        setWorkflow(next);
        setMessages((prev) =>
            prev.map((m) => (m.id === msg.id ? { ...m, applied: true, inverse } : m)),
        );
    }, [workflowDef, setWorkflow]);

    const handleUndoDiff = useCallback((msg: AIChatMessage) => {
        if (!msg.inverse || !msg.applied || !workflowDef) return;
        const { next } = applyWorkflowDiff(workflowDef, msg.inverse);
        setWorkflow(next);
        setMessages((prev) =>
            prev.map((m) => (m.id === msg.id ? { ...m, applied: false, inverse: undefined } : m)),
        );
    }, [workflowDef, setWorkflow]);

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

    // Cleanup abort on unmount
    useEffect(() => {
        return () => { abortRef.current?.abort(); };
    }, []);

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
    }, [messages, isOpen, streamingContent]);

    // 构建带预算保护与早期摘要压缩的多轮对话历史（R11：防止旧版面板长会话溢出模型窗口）
    const buildChatHistory = useCallback((userInput: string): ChatMessage[] => {
        const normalized: HistoryMessage[] = messages
            .filter(m => m.id !== WELCOME_MESSAGE.id && m.content && !m.thinking)
            .map(m => ({
                id: m.id,
                role: m.role === 'user' ? 'user' : 'assistant',
                content: m.content ?? '',
            }));
        const built = buildModelHistory(normalized);
        const memoryBlock = formatSessionMemory([], built.earlierDigest);
        const systemContent = memoryBlock
            ? `${CONDUCTOR_SYSTEM_PROMPT}\n\n${memoryBlock}`
            : CONDUCTOR_SYSTEM_PROMPT;

        const history: ChatMessage[] = [
            { role: 'system', content: systemContent },
            ...built.messages.map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        ];

        const prompt = generateWorkflowSuggestionPrompt(userInput, workflowDef);
        history.push({ role: 'user', content: prompt });

        return history;
    }, [messages, workflowDef]);

    const handleSend = async (retryContent?: string) => {
        const text = retryContent || inputValue.trim();
        if (!text || isLoading) return;

        // Abort previous request
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        const userMsg: AIChatMessage = {
            id: Date.now().toString(),
            role: 'user',
            content: text,
        };

        if (!retryContent) {
            setMessages(prev => [...prev, userMsg]);
            setInputValue('');
            resetTextareaHeight();
        }
        setIsLoading(true);
        setStreamingContent('');

        try {
            // Same config as every other AI entry point: provider / baseUrl / model / transport from
            // the host's aiConfig (OpenAI, Anthropic, endpoint proxy or custom transport).
            const apiConfig: Partial<AIServiceConfig> = { ...(aiConfig ?? {}) };

            if (!isAiConfigured(apiConfig)) {
                setTimeout(() => {
                    if (controller.signal.aborted) return;
                    // Demo mode: the sample is offered only on an empty canvas, so "应用" can never
                    // replace a workflow the user has already built.
                    const canvasEmpty = !workflowDef || (workflowDef.tasks ?? []).length === 0;
                    const demoWorkflow = {
                        name: 'demo_approval_workflow',
                        description: '演示审批流程',
                        tasks: [
                            { name: 'submit_request', taskReferenceName: 'submit_request', type: 'SIMPLE' as TaskType, inputParameters: {} },
                            { name: 'human_approval', taskReferenceName: 'human_approval', type: 'HUMAN' as TaskType, inputParameters: {} },
                            { name: 'process_result', taskReferenceName: 'process_result', type: 'SIMPLE' as TaskType, inputParameters: {} },
                        ],
                    };
                    const configHint = '未配置 AI 服务，AI 助手暂时只能演示。请由集成方通过 `aiConfig` 传入 API Key 或代理服务（演示站点可点击标题栏的「AI 配置」按钮填写）后重试。';
                    const aiMsg: AIChatMessage = canvasEmpty
                        ? {
                            id: (Date.now() + 1).toString(),
                            role: 'ai',
                            content: `**演示模式**：${configHint}\n\n下面是一个示例审批流程，可应用到空白画布上体验。`,
                            diff: {
                                kind: 'replace',
                                summary: '生成三步审批流程（演示）',
                                rows: [
                                    { kind: 'add', desc: 'submit_request — 提交申请任务' },
                                    { kind: 'add', desc: 'human_approval — 人工审批任务' },
                                    { kind: 'add', desc: 'process_result — 处理审批结果' },
                                ],
                                payload: demoWorkflow,
                            },
                        }
                        : {
                            id: (Date.now() + 1).toString(),
                            role: 'ai',
                            content: `**演示模式**：${configHint}\n\n当前画布已有工作流，演示模式不会改动它。`,
                        };
                    setMessages(prev => [...prev, aiMsg]);
                    setIsLoading(false);
                }, 800);
                return;
            }

            const chatHistory = buildChatHistory(text);

            const fullResponse = await callAICopilotStream(
                chatHistory,
                apiConfig,
                (token) => {
                    setStreamingContent(prev => prev + token);
                },
                () => { /* streaming done */ },
                controller.signal
            );

            // 优先解析 diff-json 块（结构化 diff），否则降级到全量 json 替换
            const diff = parseDiffFromAIResponse(fullResponse);
            let parsedDiff = diff;
            if (!parsedDiff) {
                const jsonMatch = fullResponse.match(/```json\n([\s\S]*?)\n```/);
                if (jsonMatch) {
                    try {
                        const payload = JSON.parse(jsonMatch[1]);
                        parsedDiff = {
                            kind: 'replace',
                            summary: '应用 AI 生成的工作流',
                            rows: [{ kind: 'add', desc: '全量替换为 AI 生成的工作流定义' }],
                            payload,
                        };
                    } catch { /* ignore */ }
                }
            }

            const aiMsg: AIChatMessage = {
                id: (Date.now() + 1).toString(),
                role: 'ai',
                content: fullResponse,
                diff: parsedDiff ?? undefined,
                applied: false,
            };

            setMessages(prev => [...prev, aiMsg]);
            setStreamingContent('');
        } catch (err: any) {
            if (err.name === 'AbortError') {
                // User stopped generation — save what we have
                setStreamingContent(prev => {
                    if (prev) {
                        const interruptedMsg: AIChatMessage = {
                            id: (Date.now() + 1).toString(),
                            role: 'ai',
                            content: prev,
                        };
                        setMessages(p => [...p, interruptedMsg]);
                    }
                    return '';
                });
            } else {
                const errorMsg: AIChatMessage = {
                    id: Date.now().toString(),
                    role: 'ai',
                    // aiService already turns provider errors into "what happened + how to fix it"
                    content: `**出错了**：${err?.message || 'AI 服务返回了无法识别的错误。请重试；如持续出现，请联系管理员。'}`,
                };
                setMessages(prev => [...prev, errorMsg]);
                setStreamingContent('');
            }
        } finally {
            setIsLoading(false);
        }
    };

    const handleStop = () => {
        abortRef.current?.abort();
    };

    const handleClear = () => {
        abortRef.current?.abort();
        setMessages([WELCOME_MESSAGE]);
        setStreamingContent('');
        setIsLoading(false);
    };

    const handleCopy = (msg: AIChatMessage) => {
        navigator.clipboard.writeText(msg.content ?? '');
        setCopiedId(msg.id);
        setTimeout(() => setCopiedId(null), 1500);
    };

    const handleKeyPress = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSend();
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
                {messages.map((msg) => (
                    <div key={msg.id} className={`message ${msg.role}`}>
                        <div className="message-content">
                            {msg.thinking ? (
                                <div className="thinking-skeleton">
                                    <div className="skeleton-line" style={{ width: '80%' }} />
                                    <div className="skeleton-line" style={{ width: '60%' }} />
                                </div>
                            ) : msg.role === 'ai' ? (
                                renderMessageContent(msg.content ?? '')
                            ) : (
                                msg.content
                            )}
                        </div>
                        {msg.diff && !msg.thinking && (
                            <DiffCard
                                diff={msg.diff}
                                applied={msg.applied ?? false}
                                onApply={() => handleApplyDiff(msg)}
                                onUndo={() => handleUndoDiff(msg)}
                            />
                        )}
                        {msg.role === 'ai' && msg.content && (
                            <button
                                className="copy-btn"
                                onClick={() => handleCopy(msg)}
                                title="复制"
                            >
                                {copiedId === msg.id ? <Check size={14} strokeWidth={1.75} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
                            </button>
                        )}
                    </div>
                ))}
                {/* Streaming content */}
                {isLoading && streamingContent && (
                    <div className="message ai" style={{ opacity: 0.9 }}>
                        <div className="message-content">
                            {renderMessageContent(streamingContent)}
                        </div>
                        <span className="streaming-cursor">▊</span>
                    </div>
                )}
                {/* Thinking skeleton */}
                {isLoading && !streamingContent && (
                    <div className="message ai thinking-skeleton">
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
                        placeholder={isLoading ? "AI 正在响应..." : "描述您的需求…（Shift+Enter 换行）"}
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
                        <button className="ai-send" onClick={() => handleSend()} title="发送">
                            <Rocket size={14} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};

export default AIChatPanel;
