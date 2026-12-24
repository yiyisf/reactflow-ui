import { useMemo, useState } from 'react';
import { Copy, Play, Sparkles } from 'lucide-react';
import { buttonStyle, Notice } from '../../components/exposure/ui';
import { aiTaskDef, BUILTIN_CARDS, resolveTask, type AiTaskOutput, type AiTaskRequest } from '../../core/aitask';
import { AiResult } from './AiResult';
import { labApi, modelHint, type ServiceState } from './api';

const SAMPLES: Record<string, Record<string, string>> = {
    'ticket.triage': { ticket: '订单服务主机 i-7f3a 从今天 9:40 开始 ping 不通，页面打不开，用户无法下单。昨晚有人改过安全组。' },
    'request.extract': { text: '申请 2 台测试环境云主机，4 核 8G，用来做支付网关的压测，下周一前要用。' },
    'change.review': { plan: '今晚 23:00 给生产库 orders 表加索引，预计锁表 5 分钟。执行 ALTER TABLE orders ADD INDEX idx_user(user_id)。', target: 'orders 生产库' },
};
const CUSTOM = 'custom';
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);

export function AiTaskTab({ service }: { service: ServiceState }) {
    const cards = BUILTIN_CARDS.filter((c) => c.id in SAMPLES);
    const [cardId, setCardId] = useState(cards[0].id);
    const [inputs, setInputs] = useState(SAMPLES);
    const [custom, setCustom] = useState({ goal: '判断这条告警是否需要立即处理，并给出理由', text: '磁盘 /data 使用率 91%，过去 7 天每天增长约 0.3%。', output: 'urgent = boolean\nlevel = 立即|今天内|可忽略\nreason = string(80) — 判断理由', review: 'level = 立即', cite: true });
    const [output, setOutput] = useState<AiTaskOutput | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [copied, setCopied] = useState(false);
    const card = cards.find((c) => c.id === cardId);

    const { request, problem } = useMemo(() => {
        const req: AiTaskRequest = card
            ? { card: `${card.id}@${card.version}`, input: inputs[card.id] }
            : {
                goal: custom.goal, input: { text: custom.text },
                output: Object.fromEntries(lines(custom.output).map((l) => { const i = l.indexOf('='); return i < 0 ? [l, ''] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })),
                ...(custom.review.trim() ? { reviewWhen: lines(custom.review) } : {}), ...(custom.cite ? { cite: true } : {}),
            };
        try {
            resolveTask(req, BUILTIN_CARDS);
            return { request: req, problem: null };
        } catch (e) {
            return { request: req, problem: e instanceof Error ? e.message : String(e) };
        }
    }, [card, inputs, custom]);

    // 放进流程时，材料改为引用流程输入
    const taskJson = JSON.stringify(aiTaskDef('ai_1', { ...request, input: Object.fromEntries(Object.keys(request.input).map((k) => [k, `\${workflow.input.${k}}`])) }, card?.title ?? 'AI 判断'), null, 2);
    const run = async () => {
        setBusy(true);
        setError(null);
        setOutput(null);
        try { setOutput(await labApi.run(request)); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
    };
    const pick = (id: string) => { setCardId(id); setOutput(null); setError(null); };
    const hint = modelHint(service);
    const blocked = Boolean(hint) || Boolean(problem) || busy;

    return (
        <div className="lab-split lab-ai">
            <section className="lab-pane lab-form" aria-label="配置 AI 任务">
                <div className="lab-cards" role="radiogroup" aria-label="选择任务卡">
                    {[...cards.map((c) => ({ id: c.id, title: c.title, note: c.goal })), { id: CUSTOM, title: '自己写一个', note: '写清目标和要得到的字段就能用，不需要开发 worker。' }].map((c) => (
                        <button key={c.id} type="button" role="radio" aria-checked={cardId === c.id} onClick={() => pick(c.id)}><b>{c.title}</b><span>{c.note}</span></button>
                    ))}
                </div>
                {card ? (
                    <>
                        {Object.entries(card.input).map(([k, d]) => (
                            <label key={k}>{d.description}<code>{k}</code><textarea rows={k === 'target' ? 1 : 5} value={inputs[card.id][k] ?? ''} onChange={(e) => setInputs({ ...inputs, [card.id]: { ...inputs[card.id], [k]: e.target.value } })} /></label>
                        ))}
                        <div className="lab-contract">
                            <h3>得到</h3>
                            <dl>{Object.entries(card.output).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{typeof v === 'string' ? v : v.type}</dd></div>)}</dl>
                            {card.reviewWhen && <><h3>转人工</h3><p>{card.reviewWhen.join('；')}</p></>}
                        </div>
                    </>
                ) : (
                    <>
                        <label>目标<textarea rows={2} value={custom.goal} onChange={(e) => setCustom({ ...custom, goal: e.target.value })} /></label>
                        <label>材料<code>text</code><textarea rows={4} value={custom.text} onChange={(e) => setCustom({ ...custom, text: e.target.value })} /></label>
                        <label>得到，每行写「名称 = 类型 — 说明」<textarea className="lab-mono" rows={4} spellCheck={false} value={custom.output} onChange={(e) => setCustom({ ...custom, output: e.target.value })} /></label>
                        <label>什么情况转人工，每行一条<textarea className="lab-mono" rows={2} spellCheck={false} value={custom.review} onChange={(e) => setCustom({ ...custom, review: e.target.value })} /></label>
                        <label className="lab-check"><input type="checkbox" checked={custom.cite} onChange={(e) => setCustom({ ...custom, cite: e.target.checked })} />结论必须引用原文，对不上就转人工</label>
                    </>
                )}
                {problem && <Notice kind="error">{problem}</Notice>}
                <div className="lab-bar">
                    <button type="button" style={buttonStyle('primary', { disabled: blocked })} disabled={blocked} onClick={() => void run()}><Play size={16} strokeWidth={1.75} aria-hidden="true" />{busy ? '正在判断' : '试跑'}</button>
                    {hint && <span className="lab-muted">{hint}</span>}
                </div>
            </section>
            <section className="lab-pane lab-form" aria-label="结果与定义">
                <h2><Sparkles size={16} strokeWidth={1.75} aria-hidden="true" data-tone="ai" />试跑结果</h2>
                {error && <Notice kind="error">{error}</Notice>}
                {output ? <AiResult output={output} /> : !error && <p className="lab-muted">{busy ? '正在等模型回答' : '试跑后在这里显示结论、依据和是否需要人工确认。'}</p>}
                <div className="lab-bar"><h2>放进流程</h2><span className="lab-grow" /><button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => void navigator.clipboard.writeText(taskJson).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); })}><Copy size={14} strokeWidth={1.75} aria-hidden="true" />{copied ? '已复制' : '复制任务定义'}</button></div>
                <pre className="lab-json">{taskJson}</pre>
                <p className="lab-muted">下游用 <code>{'${ai_1.output.decision}'}</code> 分支：auto 直接往下走，review 交给人，fallback 表示用了保底结果。</p>
            </section>
        </div>
    );
}
