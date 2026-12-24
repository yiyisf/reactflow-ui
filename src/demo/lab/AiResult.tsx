import { CircleCheck, ShieldCheck, UserCheck } from 'lucide-react';
import { Badge } from '../../components/exposure/ui';
import type { AiTaskOutput } from '../../core/aitask';

export function DecisionBadge({ decision }: { decision: AiTaskOutput['decision'] }) {
    if (decision === 'auto') return <Badge tone="success" icon={CircleCheck}>可直接采用</Badge>;
    if (decision === 'review') return <Badge tone="warning" icon={UserCheck}>待人工确认</Badge>;
    return <Badge tone="neutral" icon={ShieldCheck}>保底结果</Badge>;
}

const show = (v: unknown) => (v === null || v === undefined || v === '' ? '（空）' : Array.isArray(v) ? v.join('、') || '（空）' : String(v));

export function AiResult({ output }: { output: AiTaskOutput }) {
    const { trace: t } = output;
    return (
        <div className="lab-result">
            <DecisionBadge decision={output.decision} />
            {output.reasons.length > 0 && <ul className="lab-reasons">{output.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
            {output.result && <dl>{Object.entries(output.result).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{show(v)}</dd></div>)}</dl>}
            {output.citations.map((c, i) => <blockquote key={i}><b>{c.source}</b>{c.quote}</blockquote>)}
            <p className="lab-muted">{t.model ? `模型 ${t.model}，调用 ${t.calls} 次，输入 ${t.inputTokens} token，输出 ${t.outputTokens} token，用时 ${(t.durationMs / 1000).toFixed(1)} 秒` : '没有调用模型'}</p>
        </div>
    );
}
