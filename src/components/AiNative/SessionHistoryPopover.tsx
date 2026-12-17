import React, { useEffect, useMemo, useState } from 'react';
import { Check, FolderOpen, MessageSquare, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import type { SessionManager } from '../../services/ai/sessionManager';
import type { ConversationSessionMeta } from '../../services/ai/sessionStorage';

export interface SessionHistoryPopoverProps {
    sessionManager: SessionManager;
    activeSessionId: string;
    activeSessionTitle: string;
    currentWorkflowName?: string;
    isStreaming: boolean;
    onClose: () => void;
}

function formatRelativeTime(ts: number, now: number): string {
    const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
    if (diffSec < 60) return '刚刚';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} 小时前`;
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay < 30) return `${diffDay} 天前`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}-${d.getDate()}`;
}

export const SessionHistoryPopover: React.FC<SessionHistoryPopoverProps> = ({
    sessionManager,
    activeSessionId,
    activeSessionTitle,
    currentWorkflowName,
    isStreaming,
    onClose,
}) => {
    const [sessions, setSessions] = useState<ConversationSessionMeta[]>(() => sessionManager.getSessions());
    const [searchQuery, setSearchQuery] = useState('');
    const [filterCurrentWf, setFilterCurrentWf] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingTitle, setEditingTitle] = useState('');
    const [mountNow] = useState(() => Date.now());

    useEffect(() => {
        void sessionManager.refreshList().then(setSessions);
        return sessionManager.subscribe(() => {
            setSessions(sessionManager.getSessions());
        });
    }, [sessionManager]);

    // 确保当前正在进行的会话即使尚未落盘也显示在顶部
    const mergedList = useMemo(() => {
        const hasActive = sessions.some(s => s.id === activeSessionId);
        const list = hasActive
            ? sessions
            : [
                {
                    id: activeSessionId,
                    title: activeSessionTitle || '新会话',
                    scope: currentWorkflowName ? { workflowName: currentWorkflowName } : undefined,
                    messageCount: 0,
                    factCount: 0,
                    hasSummary: false,
                    createdAt: mountNow,
                    updatedAt: mountNow,
                    revision: 0,
                },
                ...sessions,
            ];
        const q = searchQuery.trim().toLowerCase();
        return list.filter(item => {
            if (filterCurrentWf && currentWorkflowName && item.scope?.workflowName && item.scope.workflowName !== currentWorkflowName) {
                return false;
            }
            if (!q) return true;
            return (
                item.title.toLowerCase().includes(q) ||
                (item.preview ?? '').toLowerCase().includes(q) ||
                (item.scope?.workflowName ?? '').toLowerCase().includes(q)
            );
        });
    }, [sessions, activeSessionId, activeSessionTitle, currentWorkflowName, searchQuery, filterCurrentWf, mountNow]);

    const handleCreateNew = async () => {
        await sessionManager.createNewSession();
        onClose();
    };

    const handleSelect = async (id: string) => {
        if (editingId === id) return;
        await sessionManager.switchSession(id);
        onClose();
    };

    const startRename = (e: React.MouseEvent, item: ConversationSessionMeta) => {
        e.stopPropagation();
        setEditingId(item.id);
        setEditingTitle(item.title);
    };

    const commitRename = async (id: string) => {
        if (editingTitle.trim()) {
            await sessionManager.renameSession(id, editingTitle.trim());
        }
        setEditingId(null);
    };

    const handleDelete = async (e: React.MouseEvent, id: string) => {
        e.stopPropagation();
        await sessionManager.deleteSession(id);
    };

    return (
        <div className="ai-session-drawer" role="dialog" aria-label="AI 会话列表">
            <div className="ai-session-drawer-header">
                <div className="ai-session-drawer-title">
                    <FolderOpen size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>AI 会话管理</span>
                </div>
                <div className="ai-session-drawer-actions">
                    <button
                        type="button"
                        className="ai-session-new-btn"
                        onClick={() => void handleCreateNew()}
                        disabled={isStreaming}
                        title="新建独立会话"
                    >
                        <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span>新建会话</span>
                    </button>
                    <button
                        type="button"
                        className="ai-drawer-close-btn"
                        onClick={onClose}
                        title="收起会话列表"
                        aria-label="收起会话列表"
                    >
                        <X size={15} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                </div>
            </div>

            <div className="ai-session-toolbar">
                <div className="ai-session-search">
                    <Search size={13} strokeWidth={1.75} aria-hidden="true" />
                    <input
                        type="text"
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        placeholder="搜索会话标题或内容…"
                        aria-label="搜索会话"
                    />
                </div>
                {currentWorkflowName && (
                    <button
                        type="button"
                        className={`ai-session-filter-pill${filterCurrentWf ? ' active' : ''}`}
                        onClick={() => setFilterCurrentWf(v => !v)}
                        title="仅显示当前流程关联的会话"
                    >
                        仅当前流程
                    </button>
                )}
            </div>

            <div className="ai-session-list" role="listbox" aria-label="历史会话">
                {mergedList.length === 0 ? (
                    <div className="ai-session-empty">未找到匹配的会话记录</div>
                ) : (
                    mergedList.map(item => {
                        const isActive = item.id === activeSessionId;
                        const isEditing = editingId === item.id;
                        return (
                            <div
                                key={item.id}
                                role="option"
                                aria-selected={isActive}
                                className={`ai-session-item${isActive ? ' active' : ''}`}
                                onClick={() => void handleSelect(item.id)}
                            >
                                <div className="ai-session-item-main">
                                    <div className="ai-session-item-top">
                                        <MessageSquare size={13} strokeWidth={1.75} aria-hidden="true" className="ai-session-item-icon" />
                                        {isEditing ? (
                                            <div className="ai-session-rename-row" onClick={e => e.stopPropagation()}>
                                                <input
                                                    type="text"
                                                    value={editingTitle}
                                                    onChange={e => setEditingTitle(e.target.value)}
                                                    onKeyDown={e => {
                                                        if (e.key === 'Enter') void commitRename(item.id);
                                                        if (e.key === 'Escape') setEditingId(null);
                                                    }}
                                                    autoFocus
                                                    aria-label="编辑会话标题"
                                                />
                                                <button
                                                    type="button"
                                                    onClick={() => void commitRename(item.id)}
                                                    title="保存标题"
                                                    aria-label="保存标题"
                                                >
                                                    <Check size={13} strokeWidth={1.75} aria-hidden="true" />
                                                </button>
                                            </div>
                                        ) : (
                                            <span className="ai-session-item-title">{item.title}</span>
                                        )}
                                    </div>
                                    <div className="ai-session-item-meta">
                                        <span>{formatRelativeTime(item.updatedAt, mountNow)}</span>
                                        <span>· {item.messageCount} 条对话</span>
                                        {item.factCount > 0 && <span>· {item.factCount} 条记忆</span>}
                                        {item.scope?.workflowName && (
                                            <span className="ai-session-wf-code">{item.scope.workflowName}</span>
                                        )}
                                    </div>
                                </div>
                                {!isEditing && (
                                    <div className="ai-session-item-ops">
                                        <button
                                            type="button"
                                            onClick={e => startRename(e, item)}
                                            title="重命名会话"
                                            aria-label="重命名会话"
                                        >
                                            <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
                                        </button>
                                        {item.revision > 0 && (
                                            <button
                                                type="button"
                                                onClick={e => void handleDelete(e, item.id)}
                                                title="删除会话"
                                                aria-label="删除会话"
                                            >
                                                <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
};
