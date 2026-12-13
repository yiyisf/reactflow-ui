import { useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { CapabilityExposureProvider, KillSwitch, KillSwitchTarget } from '../../exposure/types';
import { AdminDialog } from './AdminDialog';
import { Notice, buttonStyle, errorMessage, inputStyle, labelStyle } from './ui';
import { GLOBAL_CONFIRM_WORD, activateBlock, activateLabel, consequences } from './killSwitchModel';

export interface KillSwitchDialogProps {
    provider: CapabilityExposureProvider;
    theme: 'dark' | 'light';
    /** 急停对象；全局的「保留只读」、能力的「终止运行中的实例」可以在对话框里改 */
    target: KillSwitchTarget;
    /** 对象的显示名（客户端名、能力名、用户名） */
    targetName?: string;
    onDone: (k: KillSwitch) => void;
    onClose: () => void;
}

/** 启用急停的确认对话框（设计 7.4）：写明会发生什么，必须填原因；全局急停还要输入确认词 */
export function KillSwitchDialog({ provider, theme, target: initial, targetName, onDone, onClose }: KillSwitchDialogProps) {
    const [target, setTarget] = useState<KillSwitchTarget>(initial);
    const [reason, setReason] = useState('');
    const [typed, setTyped] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const block = activateBlock(target, reason, typed);

    const go = async () => {
        if (block || !provider.activateKillSwitch) return;
        setBusy(true);
        setError(null);
        try {
            onDone(await provider.activateKillSwitch(target, reason.trim()));
        } catch (e) {
            setError(errorMessage(e, '急停失败，请稍后重试'));
        } finally {
            setBusy(false);
        }
    };

    const title = target.scope === 'global' ? '停止全部 MCP 调用？' : `急停「${targetName ?? ''}」？`;
    return (
        <AdminDialog
            title={title}
            theme={theme}
            width={480}
            onClose={() => { if (!busy) onClose(); }}
            footer={
                <>
                    <button type="button" style={buttonStyle('secondary')} disabled={busy} onClick={onClose}>取消</button>
                    <button
                        type="button"
                        style={buttonStyle('danger', { disabled: busy || !!block })}
                        disabled={busy || !!block}
                        title={block ?? undefined}
                        onClick={go}
                    >
                        {busy && <LoaderCircle size={14} strokeWidth={1.75} aria-hidden="true" className="cm-spin" />}
                        {activateLabel(target, targetName)}
                    </button>
                </>
            }
        >
            <ul style={{ margin: 0, paddingLeft: 18 }}>
                {consequences(target).map((line) => <li key={line}>{line}</li>)}
            </ul>
            {target.scope === 'global' && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={target.keepReadOnly} onChange={(e) => setTarget({ scope: 'global', keepReadOnly: e.target.checked })} />
                    保留只读查询（查能力、看运行结果）
                </label>
            )}
            {target.scope === 'capability' && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={target.terminateRunning} onChange={(e) => setTarget({ ...target, terminateRunning: e.target.checked })} />
                    同时终止运行中的实例
                </label>
            )}
            <div>
                <label htmlFor="cm-ks-reason" style={labelStyle}>急停原因（写入审计）</label>
                <input id="cm-ks-reason" style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：发现批量异常调用" />
            </div>
            {target.scope === 'global' && (
                <div>
                    <label htmlFor="cm-ks-confirm" style={labelStyle}>输入「{GLOBAL_CONFIRM_WORD}」确认</label>
                    <input
                        id="cm-ks-confirm"
                        style={inputStyle}
                        value={typed}
                        onChange={(e) => setTyped(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key !== 'Enter') return;
                            // 阻止回车的默认动作：对话框关闭后焦点回到打开它的按钮，未阻止时同一次回车会再次「点击」它、重新打开对话框
                            e.preventDefault();
                            void go();
                        }}
                        autoComplete="off"
                    />
                </div>
            )}
            {error && <Notice kind="error">{error}</Notice>}
        </AdminDialog>
    );
}
