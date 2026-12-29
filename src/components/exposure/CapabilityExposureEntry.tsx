import { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useActiveWorkflowStore } from '../../store/ideStoresContext';
import type { CapabilityExposureProvider } from '../../exposure/types';
import { CapabilityExposurePanel } from './CapabilityExposurePanel';

export interface CapabilityExposureEntryProps {
    /** 解析后的 providers.capabilities；不存在时不渲染 */
    provider: CapabilityExposureProvider | undefined;
    /** 只读、运行态时隐藏 */
    disabled?: boolean;
    /** 提交或撤回后回调（埋点用） */
    onChanged?: (event: { type: 'submitted' | 'withdrawn'; capabilityId: string }) => void;
}

/** 工具栏入口「登记为 AI 能力」（v1.4.0）。宿主接了 `capabilities` 扩展点、画布上有命名的流程时显示 */
export function CapabilityExposureEntry({ provider, disabled, onChanged }: CapabilityExposureEntryProps) {
    const workflowDef = useActiveWorkflowStore((s) => s.workflowDef);
    const [open, setOpen] = useState(false);
    if (!provider || disabled) return null;
    const hasName = !!workflowDef?.name;
    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                disabled={!hasName}
                title={hasName ? '把这个流程的已发布版本登记为智能体可以调用的能力' : '先给流程命名并发布，再登记为 AI 能力'}
                aria-label="登记为 AI 能力"
                style={{
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 'var(--cm-radius-md)',
                    border: '1px solid var(--cm-border-default)',
                    background: 'var(--cm-surface-2)',
                    color: hasName ? 'var(--cm-text-primary)' : 'var(--cm-text-disabled)',
                    fontSize: 12,
                    fontWeight: 600,
                    fontFamily: 'inherit',
                    cursor: hasName ? 'pointer' : 'not-allowed',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    whiteSpace: 'nowrap',
                }}
            >
                <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" style={{ color: hasName ? 'var(--cm-ai)' : 'inherit' }} />
                登记为 AI 能力
            </button>
            {open && workflowDef && (
                <CapabilityExposurePanel provider={provider} workflowDef={workflowDef} onClose={() => setOpen(false)} onChanged={onChanged} />
            )}
        </>
    );
}
