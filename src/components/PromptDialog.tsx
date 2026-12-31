import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useActiveWorkflowStore } from '../store/ideStoresContext';
import { useShallow } from 'zustand/react/shallow';
import { CircleAlert } from 'lucide-react';

interface PromptDialogProps {
    title: string;
    /** 输入框上方的说明文字（可选） */
    label?: string;
    defaultValue?: string;
    placeholder?: string;
    confirmText?: string;
    cancelText?: string;
    onConfirm: (value: string) => void;
    onCancel: () => void;
    /** 可选校验：返回错误原因时不提交，并在输入框下方显示 */
    validate?: (value: string) => string | null;
}

/**
 * 页面内输入弹框，替代 window.prompt。
 * 使用 createPortal 渲染到 document.body，继承 CSS 主题变量。
 */
const PromptDialog = ({
    title,
    label,
    defaultValue = '',
    placeholder = '',
    confirmText = '保存',
    cancelText = '取消',
    onConfirm,
    onCancel,
    validate,
}: PromptDialogProps) => {
    const { theme, themeColor } = useActiveWorkflowStore(useShallow((s) => ({ theme: s.theme, themeColor: s.themeColor })));
    const [value, setValue] = useState(defaultValue);
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        // 自动聚焦并全选，方便直接输入新值
        if (inputRef.current) {
            inputRef.current.focus({ preventScroll: true });
            inputRef.current.select();
        }

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onCancel();
            }
        };
        window.addEventListener('keydown', handleKeyDown, true);
        return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [onCancel]);

    const error = validate ? validate(value.trim()) : null;
    const canConfirm = !!value.trim() && !error;

    const handleConfirm = () => {
        const trimmed = value.trim();
        if (trimmed && !error) onConfirm(trimmed);
    };

    return createPortal(
        <div
            data-mode={theme}
            data-brand={themeColor}
            onClick={onCancel}
            style={{
                position: 'fixed',
                top: 0,
                left: 0,
                width: '100vw',
                height: '100vh',
                backgroundColor: 'var(--cm-overlay)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 2000,
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label={title}
                onClick={e => e.stopPropagation()}
                style={{
                    backgroundColor: 'var(--bg-secondary)',
                    border: '1px solid var(--border-primary)',
                    borderRadius: '10px',
                    padding: '24px 28px',
                    maxWidth: '400px',
                    width: '90%',
                    boxShadow: 'var(--cm-shadow-float)',
                }}
            >
                {/* 标题 */}
                <div style={{
                    fontSize: '15px',
                    fontWeight: 600,
                    color: 'var(--text-primary)',
                    marginBottom: '16px',
                }}>
                    {title}
                </div>

                {/* 说明标签 */}
                {label && (
                    <div style={{
                        fontSize: '12px',
                        color: 'var(--text-secondary)',
                        marginBottom: '8px',
                    }}>
                        {label}
                    </div>
                )}

                {/* 输入框 */}
                <input
                    ref={inputRef}
                    type="text"
                    value={value}
                    placeholder={placeholder}
                    onChange={e => setValue(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); handleConfirm(); }
                        e.stopPropagation(); // 防止 ReactFlow 快捷键被触发
                    }}
                    style={{
                        width: '100%',
                        padding: '9px 12px',
                        borderRadius: '6px',
                        border: '1px solid var(--border-primary)',
                        background: 'var(--bg-tertiary)',
                        color: 'var(--text-primary)',
                        fontSize: '13px',
                        outline: 'none',
                        boxSizing: 'border-box',
                        marginBottom: error ? '8px' : '20px',
                        transition: 'border-color 0.15s',
                    }}
                    onFocus={e => { e.currentTarget.style.borderColor = 'var(--color-accent)'; }}
                    onBlur={e => { e.currentTarget.style.borderColor = 'var(--border-primary)'; }}
                />

                {error && (
                    <div role="alert" style={{
                        display: 'flex', alignItems: 'center', gap: '6px',
                        fontSize: '12px', color: 'var(--cm-status-failed)', marginBottom: '16px',
                    }}>
                        <CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span>{error}</span>
                    </div>
                )}

                {/* 操作按钮 */}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                    <button
                        onClick={onCancel}
                        style={{
                            padding: '7px 18px',
                            backgroundColor: 'var(--bg-tertiary)',
                            border: '1px solid var(--border-primary)',
                            borderRadius: '6px',
                            color: 'var(--text-primary)',
                            cursor: 'pointer',
                            fontSize: '13px',
                            fontWeight: 500,
                        }}
                    >
                        {cancelText}
                    </button>
                    <button
                        onClick={handleConfirm}
                        disabled={!canConfirm}
                        style={{
                            padding: '7px 18px',
                            backgroundColor: canConfirm ? 'var(--color-accent)' : 'var(--bg-tertiary)',
                            border: 'none',
                            borderRadius: '6px',
                            color: canConfirm ? 'var(--color-on-accent)' : 'var(--text-secondary)',
                            cursor: canConfirm ? 'pointer' : 'not-allowed',
                            fontSize: '13px',
                            fontWeight: 600,
                            transition: 'background-color 0.15s, color 0.15s',
                        }}
                    >
                        {confirmText}
                    </button>
                </div>
            </div>
        </div>,
        document.body
    );
};

export default PromptDialog;
