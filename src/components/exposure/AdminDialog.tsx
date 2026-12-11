import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

export interface AdminDialogProps {
    title: string;
    theme: 'dark' | 'light';
    onClose: () => void;
    children: ReactNode;
    footer: ReactNode;
    width?: number;
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 管理页里的确认对话框（开放清单、授权管理是独立组件，不在 IDE 里，主题由宿主传入）。
 * role="dialog"、Esc 与点击遮罩等同取消、Tab 在对话框内循环、关闭后焦点回到原处。
 */
export function AdminDialog({ title, theme, onClose, children, footer, width = 440 }: AdminDialogProps) {
    const titleId = useId();
    const ref = useRef<HTMLDivElement>(null);
    const onCloseRef = useRef(onClose);
    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    useEffect(() => {
        const previous = document.activeElement as HTMLElement | null;
        const first = ref.current?.querySelector<HTMLElement>(FOCUSABLE);
        (first ?? ref.current)?.focus({ preventScroll: true });
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onCloseRef.current();
                return;
            }
            if (e.key !== 'Tab' || !ref.current) return;
            const nodes = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE));
            if (nodes.length === 0) return;
            const a = document.activeElement;
            if (e.shiftKey && a === nodes[0]) {
                e.preventDefault();
                nodes[nodes.length - 1].focus();
            } else if (!e.shiftKey && a === nodes[nodes.length - 1]) {
                e.preventDefault();
                nodes[0].focus();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('keydown', onKey);
            if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
        };
    }, []);

    if (typeof document === 'undefined') return null;
    return createPortal(
        <div
            data-mode={theme}
            data-brand="orange"
            onClick={onClose}
            style={{
                position: 'fixed', inset: 0, zIndex: 2000, background: 'var(--cm-overlay)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
                colorScheme: theme,
            }}
        >
            <div
                ref={ref}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                tabIndex={-1}
                className="cm-exposure-root"
                onClick={(e) => e.stopPropagation()}
                style={{
                    width, maxWidth: '100%', background: 'var(--cm-surface-1)', color: 'var(--cm-text-primary)',
                    border: '1px solid var(--cm-border-default)', borderRadius: 'var(--cm-radius-xl)',
                    boxShadow: 'var(--cm-shadow-dialog)', outline: 'none', fontSize: 13,
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', padding: '16px 20px 0' }}>
                    <h2 id={titleId} style={{ margin: 0, flex: 1, fontSize: 16, fontWeight: 700 }}>{title}</h2>
                    <button
                        type="button" onClick={onClose} aria-label="关闭" title="关闭 (Esc)"
                        style={{ background: 'transparent', border: 'none', color: 'var(--cm-text-muted)', cursor: 'pointer', padding: 4, display: 'inline-flex' }}
                    >
                        <X size={16} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                </div>
                <div style={{ padding: '12px 20px', display: 'flex', flexDirection: 'column', gap: 12, lineHeight: 1.6 }}>{children}</div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '0 20px 16px' }}>{footer}</div>
            </div>
        </div>,
        document.body,
    );
}
