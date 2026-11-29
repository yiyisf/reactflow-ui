/**
 * TurnNotices — A23：助手消息下方折叠显示本轮的拦截与警告记录（如「已拒绝调用 replace_workflow：…」）。
 * 时间线只在生成过程中显示，本轮结束后这些记录原来就查不到了。
 * 状态 = 颜色 + 图标 + 中文（设计规则 5）。
 */
import React from 'react';
import { TriangleAlert } from 'lucide-react';

interface TurnNoticesProps {
    notices?: string[];
}

const TurnNotices: React.FC<TurnNoticesProps> = ({ notices }) => {
    if (!notices || notices.length === 0) return null;
    return (
        <details className="ai-turn-notices">
            <summary>
                <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>本轮有 {notices.length} 条拦截记录</span>
            </summary>
            <ul>
                {notices.map((n) => <li key={n}>{n}</li>)}
            </ul>
        </details>
    );
};

export default TurnNotices;
