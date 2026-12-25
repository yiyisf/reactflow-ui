import { useEffect, useState } from 'react';
import { BellRing, Check, FileSearch, Inbox, RefreshCw, Sparkles, ThumbsDown, ThumbsUp } from 'lucide-react';
import { MetroMapView } from '../../components/metro/MetroMapView';
import { Badge, buttonStyle, formatTime, Notice } from '../../components/exposure/ui';
import { ACTION_LABELS, buildIncidentFacts, CATEGORY_LABELS, diagnosisSource, type Diagnosis, type Execution } from '../../core/incident';
import samples from '../../core/incident/__fixtures__/executions.json';
import { buildMetro, overlayRun } from '../../core/metro';
import { redactForModel } from '../../services/ai/redact';
import { DecisionBadge } from './AiResult';
import { labApi, type LabIncident, type ServiceState } from './api';

type Sample = { title: string; chain: Execution[]; baseline: Execution | null };
const SAMPLES = Object.entries(samples as unknown as Record<string, Sample>).map(([id, s]) => {
    const facts = buildIncidentFacts({ ...s, redact: redactForModel });
    const incident: LabIncident = {
        id, facts, firstAt: facts.occurredAt, lastAt: facts.occurredAt, count: 1, notifiedAt: null, feedback: null,
        diagnosis: { decision: 'fallback', result: { ...facts.ruleDiagnosis }, reasons: [], citations: [], trace: { card: null, model: null, calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, truncatedInputs: [] } },
    };
    return { incident, title: s.title, execution: s.chain[s.chain.length - 1] };
});

export function IncidentTab({ service }: { service: ServiceState }) {
    const [live, setLive] = useState<LabIncident[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<string | null>(null);
    const [execution, setExecution] = useState<{ id: string; value: Execution } | null>(null);
    const [evidenceStep, setEvidenceStep] = useState<string | null>(null);

    const refresh = () => labApi.incidents().then((l) => { setLive(l); setError(null); }, (e: Error) => setError(`读取异常记录失败：${e.message}`));
    useEffect(() => { if (service.online) void refresh(); }, [service.online]);

    const usingLive = Boolean(live?.length);
    const items = usingLive ? live!.map((incident) => ({ incident, title: null, execution: null })) : SAMPLES;
    const item = items.find((i) => i.incident.id === picked) ?? items[0];
    const { incident } = item;
    const { facts } = incident;

    useEffect(() => {
        if (!usingLive) return;
        let stale = false;
        labApi.execution(incident.id).then((value) => { if (!stale) setExecution({ id: incident.id, value }); }, () => { if (!stale) setExecution(null); });
        return () => { stale = true; };
    }, [usingLive, incident.id]);

    const exec = item.execution ?? (execution?.id === incident.id ? execution.value : null);
    const metro = exec?.workflowDefinition ? buildMetro(exec.workflowDefinition) : null;
    const run = metro && exec ? overlayRun(metro, exec.tasks, exec.status === 'COMPLETED') : null;

    const output = incident.diagnosis;
    const d = (output?.result as unknown as Diagnosis | null | undefined) ?? facts.ruleDiagnosis;
    const cited = new Map<string, string[]>();
    output?.citations.forEach((c) => cited.set(c.source, [...(cited.get(c.source) ?? []), c.quote]));
    const send = (verdict: 'right' | 'wrong') => labApi.feedback(incident.id, verdict).then(() => refresh(), (e: Error) => setError(`反馈没有保存：${e.message}`));

    const stages = [
        { icon: Inbox, name: '接收', note: `${formatTime(new Date(incident.firstAt).toISOString())}${incident.count > 1 ? `，已合并 ${incident.count} 次` : ''}`, done: true },
        { icon: FileSearch, name: '取证', note: `${facts.evidence.length} 条事实`, done: true },
        { icon: Sparkles, name: '诊断', note: output ? diagnosisSource(output) : '进行中', done: Boolean(output) },
        { icon: BellRing, name: '通知', note: incident.notifiedAt ? formatTime(new Date(incident.notifiedAt).toISOString()) : usingLive ? (output ? '没有匹配的通知路由' : '等待诊断') : '样本不发送', done: Boolean(incident.notifiedAt) },
    ];

    return (
        <div className="lab-split lab-incident">
            <section className="lab-pane" aria-label="异常列表">
                <div className="lab-bar"><h2>{usingLive ? '最近异常' : '样本异常'}</h2><span className="lab-grow" />{service.online && <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => void refresh()}><RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />刷新</button>}</div>
                {error && <Notice kind="error">{error}</Notice>}
                {!usingLive && <p className="lab-muted">样本数据：在 Conductor OSS 3.21.20 上人工制造的故障，诊断由规则给出，没有调用模型。</p>}
                <ul className="lab-list">
                    {items.map((i) => {
                        const x = (i.incident.diagnosis?.result as unknown as Diagnosis | null) ?? i.incident.facts.ruleDiagnosis;
                        return (
                            <li key={i.incident.id}><button type="button" aria-pressed={i.incident.id === incident.id} onClick={() => { setPicked(i.incident.id); setEvidenceStep(null); }}>
                                <b>{i.title ?? i.incident.facts.path.join(' / ')}</b>
                                <span>{CATEGORY_LABELS[x.category]} · {i.incident.facts.failedStep}{i.incident.count > 1 ? ` · ${i.incident.count} 次` : ''}</span>
                            </button></li>
                        );
                    })}
                </ul>
            </section>
            <section className="lab-pane lab-detail" aria-label="异常详情">
                <ol className="lab-stages">
                    {stages.map(({ icon: Icon, name, note, done }) => <li key={name} data-done={done || undefined}><Icon size={16} strokeWidth={1.75} aria-hidden="true" /><b>{name}</b><span>{note}</span></li>)}
                </ol>
                <article className="lab-verdict">
                    <div className="lab-bar"><Badge tone="failed">{CATEGORY_LABELS[d.category]}</Badge>{output && <DecisionBadge decision={output.decision} />}<span className="lab-muted lab-mono">{facts.path.join(' / ')}</span></div>
                    <h2>{d.rootCause}</h2>
                    <p>{d.suggestion}</p>
                    <p><b>下一步：{ACTION_LABELS[d.nextAction]}</b>{facts.doneWrites.length > 0 && `。${facts.doneWrites.join('、')} 已执行过，重试前先确认是否会重复操作`}</p>
                    {output && output.reasons.length > 0 && <Notice kind="warning">{output.reasons.join('；')}</Notice>}
                    {usingLive && (
                        <div className="lab-bar">
                            {incident.feedback ? <Badge tone="neutral" icon={Check}>{incident.feedback.verdict === 'right' ? '已标记：诊断正确' : '已标记：诊断有误'}</Badge> : <>
                                <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => void send('right')}><ThumbsUp size={14} strokeWidth={1.75} aria-hidden="true" />诊断正确</button>
                                <button type="button" style={buttonStyle('secondary', { size: 'sm' })} onClick={() => void send('wrong')}><ThumbsDown size={14} strokeWidth={1.75} aria-hidden="true" />诊断有误</button>
                            </>}
                        </div>
                    )}
                </article>
                {metro && <div className="lab-canvas lab-canvas-run"><MetroMapView map={metro} run={run} rootStep={d.rootStep} selected={evidenceStep} onSelect={(s) => setEvidenceStep(s === evidenceStep ? null : s)} /></div>}
                <h2>事实依据</h2>
                <ul className="lab-evidence">
                    {facts.evidence.map((e) => (
                        <li key={e.id} data-cited={cited.has(e.id) || undefined} data-related={(evidenceStep && e.step === evidenceStep) || undefined}>
                            <h3><code>{e.id}</code>{e.title}{cited.has(e.id) && <Badge tone="ai" icon={Sparkles}>AI 引用</Badge>}</h3>
                            <pre>{e.text}</pre>
                        </li>
                    ))}
                </ul>
            </section>
        </div>
    );
}
