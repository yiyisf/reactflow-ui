import React, { useState } from 'react';
import { Bookmark, Check, Pencil, Plus, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import type { RollingSummaryState, SessionNote } from '../../services/ai/conversationMemory';

export interface SessionMemoryPanelProps {
    sessionNotes: SessionNote[];
    rollingSummary: RollingSummaryState | null;
    isCompacting: boolean;
    isStreaming: boolean;
    lastPromptTokens: number;
    contextWindow: number;
    messageCount: number;
    onAddNote: (text: string) => void;
    onUpdateNote: (id: string, text: string) => void;
    onRemoveNote: (id: string) => void;
    onCompactNow: () => void;
    onClose: () => void;
}

function formatTokenCount(tokens: number): string {
    if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
    return String(tokens);
}

function sourceLabel(source?: SessionNote['source']): string {
    if (source === 'tool') return 'AI 自动记录';
    if (source === 'card') return '方案决策';
    if (source === 'user') return '手动固定';
    return '会话记录';
}

export const SessionMemoryPanel: React.FC<SessionMemoryPanelProps> = ({
    sessionNotes,
    rollingSummary,
    isCompacting,
    isStreaming,
    lastPromptTokens,
    contextWindow,
    messageCount,
    onAddNote,
    onUpdateNote,
    onRemoveNote,
    onCompactNow,
    onClose,
}) => {
    const [newNoteText, setNewNoteText] = useState('');
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingText, setEditingText] = useState('');

    const usagePct = contextWindow > 0 ? Math.min(100, Math.round((lastPromptTokens / contextWindow) * 100)) : 0;
    const isNearLimit = usagePct >= 65;

    const handleAdd = () => {
        const t = newNoteText.trim();
        if (!t) return;
        onAddNote(t);
        setNewNoteText('');
    };

    const handleSaveEdit = (id: string) => {
        if (editingText.trim()) {
            onUpdateNote(id, editingText.trim());
        }
        setEditingId(null);
    };

    return (
        <div className="ai-memory-drawer" role="dialog" aria-label="AI 会话记忆面板">
            <div className="ai-session-drawer-header">
                <div className="ai-session-drawer-title">
                    <Bookmark size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>会话记忆与上下文</span>
                </div>
                <div className="ai-session-drawer-actions">
                    <button
                        type="button"
                        className="ai-memory-compact-btn"
                        onClick={onCompactNow}
                        disabled={isStreaming || isCompacting || messageCount <= 4}
                        title={messageCount <= 4 ? '对话超过 4 条后可整理压缩早期历史' : '使用模型增量压缩早期对话，释放上下文空间'}
                    >
                        <RefreshCw
                            size={13}
                            strokeWidth={1.75}
                            aria-hidden="true"
                            className={isCompacting ? 'ai-spin-icon' : ''}
                        />
                        <span>{isCompacting ? '整理中' : '整理早期对话'}</span>
                    </button>
                    <button
                        type="button"
                        className="ai-drawer-close-btn"
                        onClick={onClose}
                        title="收起记忆面板"
                        aria-label="收起记忆面板"
                    >
                        <X size={15} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                </div>
            </div>

            {/* 上下文容量状态条 */}
            <div className="ai-memory-meter-card">
                <div className="ai-memory-meter-top">
                    <span className="ai-memory-meter-label">
                        <Sparkles size={13} strokeWidth={1.75} aria-hidden="true" />
                        <span>{isCompacting ? '正在整理记忆' : isNearLimit ? '上下文占用较高' : '上下文容量充足'}</span>
                    </span>
                    <span className="ai-memory-meter-num">
                        {formatTokenCount(lastPromptTokens)} / {formatTokenCount(contextWindow)} ({usagePct}%)
                    </span>
                </div>
                <div className="ai-memory-meter-track" role="progressbar" aria-valuenow={usagePct} aria-valuemin={0} aria-valuemax={100}>
                    <div
                        className={`ai-memory-meter-fill${isNearLimit ? ' warning' : ''}`}
                        style={{ width: `${Math.max(usagePct, lastPromptTokens > 0 ? 2 : 0)}%` }}
                    />
                </div>
            </div>

            <div className="ai-memory-body">
                {/* L3 固定事实与长期约定 */}
                <div className="ai-memory-section">
                    <div className="ai-memory-section-title">
                        <span>长期约定与固定事实（不随长对话压缩丢失）</span>
                        <span className="ai-memory-count-pill">{sessionNotes.length}</span>
                    </div>

                    <div className="ai-memory-add-row">
                        <input
                            type="text"
                            value={newNoteText}
                            onChange={e => setNewNoteText(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }}
                            placeholder="添加长期约定，如：任务引用名统一加 ord_ 前缀"
                            aria-label="添加会话记忆约定"
                        />
                        <button
                            type="button"
                            className="ai-memory-add-btn"
                            onClick={handleAdd}
                            disabled={!newNoteText.trim()}
                            title="添加约定"
                        >
                            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>添加约定</span>
                        </button>
                    </div>

                    {sessionNotes.length === 0 ? (
                        <div className="ai-memory-empty-hint">
                            暂无固定约定。你在对话中提出的命名规范、超时规则或点击卡片做出的决策会自动记录在此，也可在消息气泡旁点击「固定到记忆」。
                        </div>
                    ) : (
                        <div className="ai-memory-note-list">
                            {sessionNotes.map(note => {
                                const isEditing = editingId === note.id;
                                return (
                                    <div key={note.id} className="ai-memory-note-item">
                                        {isEditing ? (
                                            <div className="ai-memory-note-edit">
                                                <input
                                                    type="text"
                                                    value={editingText}
                                                    onChange={e => setEditingText(e.target.value)}
                                                    onKeyDown={e => {
                                                        if (e.key === 'Enter') handleSaveEdit(note.id);
                                                        if (e.key === 'Escape') setEditingId(null);
                                                    }}
                                                    autoFocus
                                                    aria-label="编辑记忆内容"
                                                />
                                                <button
                                                    type="button"
                                                    onClick={() => handleSaveEdit(note.id)}
                                                    title="保存修改"
                                                    aria-label="保存修改"
                                                >
                                                    <Check size={13} strokeWidth={1.75} aria-hidden="true" />
                                                </button>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="ai-memory-note-content">
                                                    {note.key && <code className="ai-memory-key-pill">{note.key}</code>}
                                                    <span>{note.text}</span>
                                                </div>
                                                <div className="ai-memory-note-footer">
                                                    <span className="ai-memory-source-tag">{sourceLabel(note.source)}</span>
                                                    <div className="ai-memory-note-ops">
                                                        <button
                                                            type="button"
                                                            onClick={() => { setEditingId(note.id); setEditingText(note.text); }}
                                                            title="编辑记忆"
                                                            aria-label="编辑记忆"
                                                        >
                                                            <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => onRemoveNote(note.id)}
                                                            title="删除记忆"
                                                            aria-label="删除记忆"
                                                        >
                                                            <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                                                        </button>
                                                    </div>
                                                </div>
                                            </>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                {/* L2 早期对话滚动摘要 */}
                <div className="ai-memory-section">
                    <div className="ai-memory-section-title">
                        <span>早期对话归档摘要</span>
                        {rollingSummary && (
                            <span className="ai-memory-count-pill">已归档 {rollingSummary.coveredCount} 条</span>
                        )}
                    </div>
                    {rollingSummary ? (
                        <div className="ai-memory-summary-box">{rollingSummary.summary}</div>
                    ) : (
                        <div className="ai-memory-empty-hint">
                            当前会话尚未触发归档压缩。当多轮历史接近预算阈值时，系统会在后台自动提炼结构化摘要；AI 也可随时检索完整历史原文。
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};
