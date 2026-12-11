/**
 * v1.4.0 AI 能力开放界面共用的小组件与样式。只使用 `--cm-*` tokens。
 * 状态永远是颜色 + 图标 + 中文词（Badge）；橙色只用于主操作。
 */
import React from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import '../../styles/tokens.css';
import './exposure.css';

export type ButtonKind = 'primary' | 'secondary' | 'ghost' | 'danger';

export function buttonStyle(kind: ButtonKind = 'secondary', opts: { size?: 'sm' | 'md'; disabled?: boolean } = {}): CSSProperties {
    const sm = opts.size === 'sm';
    const base: CSSProperties = {
        height: sm ? 26 : 32,
        padding: sm ? '0 10px' : '0 14px',
        borderRadius: 'var(--cm-radius-md)',
        fontSize: sm ? 12 : 13,
        fontWeight: 600,
        fontFamily: 'inherit',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        cursor: opts.disabled ? 'not-allowed' : 'pointer',
        whiteSpace: 'nowrap',
        border: '1px solid transparent',
    };
    const byKind: Record<ButtonKind, CSSProperties> = {
        // 走品牌别名：随 data-brand / data-mode 切换（浅色主题用 brand-600 保证对比度；已弃用的蓝色主题仍为蓝色）。
        // 组件根节点必须带 data-brand，否则 --color-on-accent 会落到默认的白色。
        primary: { background: 'var(--color-accent)', color: 'var(--color-on-accent)', borderColor: 'var(--color-accent)' },
        secondary: { background: 'var(--cm-surface-3)', color: 'var(--cm-text-primary)', borderColor: 'var(--cm-border-default)' },
        ghost: { background: 'transparent', color: 'var(--cm-text-secondary)', borderColor: 'var(--cm-border-default)' },
        danger: { background: 'var(--cm-status-failed)', color: 'var(--cm-on-danger)', borderColor: 'var(--cm-status-failed)' },
    };
    const style = { ...base, ...byKind[kind] };
    if (opts.disabled) {
        return { ...style, background: 'var(--cm-surface-2)', color: 'var(--cm-text-disabled)', borderColor: 'var(--cm-border-subtle)' };
    }
    return style;
}

export type BadgeTone = 'success' | 'warning' | 'failed' | 'pending' | 'running' | 'skipped' | 'neutral' | 'ai' | 'data';

const TONE_COLOR: Record<BadgeTone, string> = {
    success: 'var(--cm-status-success)',
    warning: 'var(--cm-status-warning)',
    failed: 'var(--cm-status-failed)',
    pending: 'var(--cm-status-pending)',
    running: 'var(--cm-status-running)',
    skipped: 'var(--cm-status-skipped)',
    neutral: 'var(--cm-text-secondary)',
    ai: 'var(--cm-ai)',
    data: 'var(--cm-data)',
};

/** 状态徽章：颜色 + 图标 + 中文词 */
export function Badge({ tone, icon: Icon, children, title }: { tone: BadgeTone; icon?: LucideIcon; children: ReactNode; title?: string }) {
    const color = TONE_COLOR[tone];
    return (
        <span
            title={title}
            style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 22,
                padding: '0 8px',
                borderRadius: 'var(--cm-radius-sm)',
                fontSize: 12,
                fontWeight: 600,
                whiteSpace: 'nowrap',
                color: tone === 'neutral' ? 'var(--cm-text-secondary)' : color,
                background: tone === 'neutral' ? 'var(--cm-surface-3)' : `color-mix(in srgb, ${color} 14%, transparent)`,
                border: tone === 'neutral' ? '1px solid var(--cm-border-default)' : '1px solid transparent',
            }}
        >
            {Icon && <Icon size={12} strokeWidth={1.75} aria-hidden="true" />}
            {children}
        </span>
    );
}

/** 提示条：错误、警告、说明 */
export function Notice({ kind, children, role }: { kind: 'error' | 'warning' | 'info'; children: ReactNode; role?: 'alert' | 'status' }) {
    const color = kind === 'error' ? 'var(--cm-status-failed)' : kind === 'warning' ? 'var(--cm-status-warning)' : 'var(--cm-data)';
    const Icon = kind === 'error' ? CircleAlert : kind === 'warning' ? TriangleAlert : Info;
    return (
        <div
            role={role ?? (kind === 'error' ? 'alert' : 'status')}
            style={{
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                padding: '8px 10px',
                borderRadius: 'var(--cm-radius-md)',
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--cm-text-primary)',
                background: `color-mix(in srgb, ${color} 10%, transparent)`,
                border: `1px solid color-mix(in srgb, ${color} 35%, transparent)`,
            }}
        >
            <Icon size={14} strokeWidth={1.75} aria-hidden="true" style={{ color, flex: 'none', marginTop: 2 }} />
            <div style={{ minWidth: 0 }}>{children}</div>
        </div>
    );
}

export const sectionTitleStyle: CSSProperties = {
    margin: '0 0 8px',
    fontSize: 12,
    fontWeight: 600,
    color: 'var(--cm-text-secondary)',
};

export const labelStyle: CSSProperties = {
    display: 'block',
    fontSize: 12,
    fontWeight: 600,
    color: 'var(--cm-text-secondary)',
    marginBottom: 4,
};

export const inputStyle: CSSProperties = {
    width: '100%',
    boxSizing: 'border-box',
    minHeight: 32,
    padding: '6px 8px',
    background: 'var(--cm-surface-0)',
    color: 'var(--cm-text-primary)',
    border: '1px solid var(--cm-border-default)',
    borderRadius: 'var(--cm-radius-md)',
    fontSize: 13,
    fontFamily: 'inherit',
};

export const codeStyle: CSSProperties = {
    fontFamily: 'var(--cm-font-mono)',
    fontSize: 12,
    padding: '1px 5px',
    borderRadius: 'var(--cm-radius-sm)',
    background: 'var(--cm-surface-3)',
    border: '1px solid var(--cm-border-default)',
};

/** 加载超过 300ms 才显示加载指示，避免闪烁（设计规范） */
export function useDelayedFlag(on: boolean, delayMs = 300): boolean {
    const [shown, setShown] = React.useState(false);
    React.useEffect(() => {
        if (!on) return;
        const t = setTimeout(() => setShown(true), delayMs);
        return () => {
            clearTimeout(t);
            setShown(false);
        };
    }, [on, delayMs]);
    return on && shown;
}

/** 取消请求的错误不当作失败 */
export const isAbortError = (e: unknown) => e instanceof Error && e.name === 'AbortError';

export const errorMessage = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

/** 2027-01-05T10:00:00Z → 2027-01-05 18:00（本地时间） */
export function formatTime(iso: string | undefined): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
