import { useMemo, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { CapabilityOpenListManager } from '../components/exposure/CapabilityOpenListManager';
import { AgentGrantManager } from '../components/exposure/AgentGrantManager';
import { McpKillSwitchPanel } from '../components/exposure/McpKillSwitchPanel';
import { createMockAgentGrantProvider, createMockCapabilityProvider, createMockGrantState } from './mockGovernance';

type View = 'openlist' | 'grants' | 'killswitch';

/**
 * 演示站：v1.4.0 的两个管理组件（开放清单、智能体授权）。宿主会把它们挂在自己的管理后台里，不在 IDE 里。
 * 数据来自演示用的模拟实现，改动只保存在当前页面。
 */
export function AdminDemo() {
    const params = new URLSearchParams(location.search);
    const initialView = params.get('view');
    const [view, setView] = useState<View>(initialView === 'grants' || initialView === 'killswitch' ? initialView : 'openlist');
    const [theme, setTheme] = useState<'dark' | 'light'>(params.get('theme') === 'light' ? 'light' : 'dark');
    const [isAdmin, setIsAdmin] = useState(params.get('admin') !== '0');
    // 切换管理员身份时重建模拟实现，演示非管理员看到的只读状态
    // 两个模拟实现共用授权数据：急停的客户端、用户粒度会改动授权
    const { capabilities, grants } = useMemo(() => {
        const grantState = createMockGrantState();
        return {
            capabilities: createMockCapabilityProvider({ isAdmin, grantState }),
            grants: createMockAgentGrantProvider({ isAdmin, grantState }),
        };
    }, [isAdmin]);

    const tab = (v: View, label: string) => (
        <button
            type="button"
            role="tab"
            aria-selected={view === v}
            onClick={() => setView(v)}
            style={{
                background: 'transparent', border: 'none', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer',
                padding: '14px 12px', color: view === v ? 'var(--cm-text-primary)' : 'var(--cm-text-secondary)',
                borderBottom: view === v ? '2px solid var(--color-accent)' : '2px solid transparent',
            }}
        >
            {label}
        </button>
    );

    return (
        <div data-mode={theme} data-brand="orange" style={{ minHeight: '100vh', width: '100%', background: 'var(--cm-canvas)', colorScheme: theme, display: 'flex', flexDirection: 'column' }}>
            <header style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '0 24px', height: 48, background: 'var(--cm-surface-0)', borderBottom: '1px solid var(--cm-border-default)', color: 'var(--cm-text-primary)' }}>
                <strong style={{ fontSize: 14 }}>CMASTER 管理后台（演示）</strong>
                <nav role="tablist" aria-label="管理页" style={{ display: 'flex', alignSelf: 'stretch', alignItems: 'flex-end' }}>
                    {tab('openlist', '开放清单')}
                    {tab('grants', '智能体授权')}
                    {tab('killswitch', 'MCP 急停')}
                </nav>
                <span style={{ flex: 1 }} />
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--cm-text-secondary)', cursor: 'pointer' }}>
                    <input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} />
                    以 CMASTER 管理员身份查看
                </label>
                <button
                    type="button"
                    onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                    aria-label={theme === 'dark' ? '切换浅色' : '切换深色'}
                    title={theme === 'dark' ? '切换浅色' : '切换深色'}
                    style={{ background: 'transparent', border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-md)', color: 'var(--cm-text-secondary)', height: 28, width: 28, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
                >
                    {theme === 'dark' ? <Sun size={16} strokeWidth={1.75} aria-hidden="true" /> : <Moon size={16} strokeWidth={1.75} aria-hidden="true" />}
                </button>
            </header>
            <main style={{ flex: 1, maxWidth: 1200, width: '100%', margin: '0 auto' }}>
                {view === 'openlist' && <CapabilityOpenListManager key={`o-${isAdmin}`} provider={capabilities} theme={theme} />}
                {view === 'grants' && <AgentGrantManager key={`g-${isAdmin}`} provider={grants} theme={theme} isAdmin={isAdmin} capabilities={capabilities} />}
                {view === 'killswitch' && <McpKillSwitchPanel key={`k-${isAdmin}`} capabilities={capabilities} agentGrants={grants} theme={theme} />}
            </main>
        </div>
    );
}
