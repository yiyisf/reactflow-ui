import { useDeferredValue, useMemo, useRef, useState } from 'react';
import { BookOpen, CircleCheck, CircleX, Copy, FileInput, Pencil, Sparkles, TriangleAlert, User } from 'lucide-react';
import { MetroMapView } from '../../components/metro/MetroMapView';
import { Badge, buttonStyle, inputStyle } from '../../components/exposure/ui';
import { buildMetro, type MetroLine } from '../../core/metro';
import { compileSketch, printSketch, SKETCH_EXAMPLES, SKETCH_GUIDE } from '../../core/sketch';
import type { WorkflowDef } from '../../types/conductor';
import { validateWorkflow } from '../../utils/validator';
import { labApi, modelHint, type ServiceState } from './api';

const lineTitle = (l: MetroLine) => (l.conditions.length ? l.conditions.map((c) => `${c.subject} ${c.value === '其余' ? '为其他情况' : ['是', '否'].includes(c.value) ? `：${c.value}` : `= ${c.value}`}`).join('，且 ') : '主线');

export function SketchTab({ service }: { service: ServiceState }) {
    const [text, setText] = useState(SKETCH_EXAMPLES[0].text);
    /** 导入的现有流程：编译时以它为底，速写不管理的配置不丢 */
    const [base, setBase] = useState<WorkflowDef | null>(null);
    const [caretLine, setCaretLine] = useState(0);
    const [lineId, setLineId] = useState<string>('main');
    const [panel, setPanel] = useState<'guide' | 'import' | null>(null);
    const [importText, setImportText] = useState('');
    const [need, setNeed] = useState('');
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<{ tone: 'success' | 'failed'; text: string } | null>(null);
    const editor = useRef<HTMLTextAreaElement>(null);
    const gutter = useRef<HTMLDivElement>(null);

    const deferred = useDeferredValue(text);
    const { def, issues, lineOf } = useMemo(() => compileSketch(deferred, base), [deferred, base]);
    const metro = useMemo(() => buildMetro(def), [def]);
    const checks = useMemo(() => (issues.some((i) => i.level === 'error') ? [] : validateWorkflow(def).errors), [def, issues]);
    const errors = issues.filter((i) => i.level === 'error').length + checks.length;
    const line = metro.lines.find((l) => l.id === lineId) ?? metro.lines[0];

    /** 光标所在的步骤：不晚于光标行的最后一个步骤 */
    const current = Object.entries(lineOf).filter(([, n]) => n <= caretLine).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const labelOf = (id: string) => metro.stations.find((s) => s.id === id)?.label ?? id;

    const syncCaret = () => { const el = editor.current; if (el) setCaretLine(el.value.slice(0, el.selectionStart).split('\n').length); };
    const goTo = (n: number) => {
        const el = editor.current;
        if (!el || !n) return;
        const lines = text.split('\n');
        const start = lines.slice(0, n - 1).join('\n').length + (n > 1 ? 1 : 0);
        el.focus();
        el.setSelectionRange(start, start + (lines[n - 1]?.length ?? 0));
        el.scrollTop = Math.max(0, (n - 6) * 22);
        setCaretLine(n);
    };
    const load = (t: string, from: WorkflowDef | null) => { setText(t); setBase(from); setLineId('main'); setCaretLine(0); };

    const importDef = () => {
        try {
            const d = JSON.parse(importText) as WorkflowDef;
            if (!Array.isArray(d?.tasks) || typeof d.name !== 'string') throw new Error('缺少 name 或 tasks');
            load(printSketch(d), d);
            setPanel(null);
            setMessage({ tone: 'success', text: `已导入 ${d.name}` });
        } catch (e) {
            setMessage({ tone: 'failed', text: `导入失败：${e instanceof Error ? e.message : String(e)}。粘贴完整的流程定义 JSON` });
        }
    };
    const copy = () => navigator.clipboard.writeText(JSON.stringify(def, null, 2)).then(
        () => setMessage({ tone: 'success', text: '已复制流程定义 JSON' }), () => setMessage({ tone: 'failed', text: '浏览器不允许写剪贴板，请检查页面权限' }));

    const write = async () => {
        setBusy(true);
        setMessage(null);
        try {
            const out = await labApi.run({ card: 'workflow.sketch@1', input: { need, syntax: `${SKETCH_GUIDE}\n\n示例：\n${SKETCH_EXAMPLES[0].text}`, ...(text.trim() ? { current: text } : {}) } });
            if (!out.result) throw new Error(out.reasons.join('；'));
            const next = String(out.result.sketch);
            const bad = compileSketch(next, base).issues.filter((i) => i.level === 'error').length;
            load(next, base);
            setMessage({ tone: bad ? 'failed' : 'success', text: bad ? `AI 写的速写有 ${bad} 处问题，已在下方列出` : `已生成。假设：${(out.result.assumptions as string[]).join('；') || '无'}` });
        } catch (e) {
            setMessage({ tone: 'failed', text: `AI 没有写成：${e instanceof Error ? e.message : String(e)}` });
        } finally {
            setBusy(false);
        }
    };
    const hint = modelHint(service);

    return (
        <div className="lab-split">
            <section className="lab-pane lab-editor" aria-label="速写">
                <div className="lab-bar">
                    <select aria-label="选择示例" style={{ ...inputStyle, width: 'auto' }} value="" onChange={(e) => { const x = SKETCH_EXAMPLES.find((s) => s.id === e.target.value); if (x) load(x.text, null); }}>
                        <option value="" disabled>选择示例</option>
                        {SKETCH_EXAMPLES.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
                    </select>
                    <button type="button" style={buttonStyle()} aria-expanded={panel === 'import'} onClick={() => setPanel(panel === 'import' ? null : 'import')}><FileInput size={16} strokeWidth={1.75} aria-hidden="true" />导入流程</button>
                    <button type="button" style={buttonStyle()} aria-expanded={panel === 'guide'} onClick={() => setPanel(panel === 'guide' ? null : 'guide')}><BookOpen size={16} strokeWidth={1.75} aria-hidden="true" />查看语法</button>
                    <span className="lab-grow" />
                    <button type="button" style={buttonStyle('primary', { disabled: errors > 0 })} disabled={errors > 0} title={errors ? '先处理下方的问题' : undefined} onClick={copy}><Copy size={16} strokeWidth={1.75} aria-hidden="true" />复制定义</button>
                </div>
                {panel === 'guide' && <pre className="lab-guide">{SKETCH_GUIDE}</pre>}
                {panel === 'import' && (
                    <div className="lab-import">
                        <textarea aria-label="流程定义 JSON" rows={6} placeholder="粘贴 Conductor 流程定义 JSON" value={importText} onChange={(e) => setImportText(e.target.value)} />
                        <button type="button" style={buttonStyle('primary', { size: 'sm', disabled: !importText.trim() })} disabled={!importText.trim()} onClick={importDef}>转成速写</button>
                    </div>
                )}
                <form className="lab-ask" onSubmit={(e) => { e.preventDefault(); void write(); }}>
                    <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
                    <input aria-label="用一句话描述需求" placeholder={hint || '用一句话描述要做的事，或要改的地方'} disabled={Boolean(hint)} value={need} onChange={(e) => setNeed(e.target.value)} />
                    <button type="submit" style={buttonStyle('secondary', { size: 'sm', disabled: Boolean(hint) || busy || !need.trim() })} disabled={Boolean(hint) || busy || !need.trim()}>{busy ? '正在写' : '让 AI 写'}</button>
                </form>
                <div className="lab-code">
                    <div ref={gutter} className="lab-gutter" aria-hidden="true">
                        {text.split('\n').map((_, i) => <span key={i} data-current={lineOf[current ?? ''] === i + 1 || undefined} data-error={issues.some((x) => x.line === i + 1 && x.level === 'error') || undefined}>{i + 1}</span>)}
                    </div>
                    <textarea
                        ref={editor} aria-label="流程速写" spellCheck={false} wrap="off" value={text}
                        onChange={(e) => { setText(e.target.value); setMessage(null); syncCaret(); }} onSelect={syncCaret}
                        onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }}
                        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { const el = e.currentTarget; const indent = /^\s*/.exec(el.value.slice(el.value.lastIndexOf('\n', el.selectionStart - 1) + 1, el.selectionStart))![0]; if (indent) { e.preventDefault(); document.execCommand('insertText', false, `\n${indent}`); } } }}
                    />
                </div>
                <div className="lab-issues" role="status">
                    {message && <p data-tone={message.tone}>{message.text}</p>}
                    {issues.map((i, k) => <button key={k} type="button" onClick={() => goTo(i.line)}>{i.level === 'error' ? <CircleX size={14} strokeWidth={1.75} data-tone="failed" aria-label="错误" /> : <TriangleAlert size={14} strokeWidth={1.75} data-tone="warning" aria-label="提醒" />}<b>第 {i.line} 行</b>{i.message}</button>)}
                    {checks.map((c, k) => <p key={`c${k}`} data-tone="failed">Conductor 校验：{c.message}</p>)}
                    {!issues.length && !checks.length && <p><CircleCheck size={14} strokeWidth={1.75} data-tone="success" aria-hidden="true" />{Object.keys(lineOf).length} 个步骤，可以在 Conductor 上注册</p>}
                </div>
            </section>
            <section className="lab-pane lab-map" aria-label="线路图">
                <div className="lab-canvas"><MetroMapView map={metro} lineId={line?.id} selected={current} onSelect={(id) => goTo(lineOf[id])} /></div>
                <div className="lab-lines">
                    <h2>{metro.lines.length} 条线，覆盖所有分支</h2>
                    <ul>
                        {metro.lines.map((l) => (
                            <li key={l.id}>
                                <button type="button" aria-pressed={l.id === line?.id} onClick={() => setLineId(l.id)}>
                                    <span className="lab-line-title">{lineTitle(l)}</span>
                                    {l.outcome === 'success' ? <Badge tone="success" icon={CircleCheck}>成功结束</Badge> : <Badge tone="failed" icon={CircleX}>失败结束</Badge>}
                                    {l.waitsFor.length > 0 && <Badge tone="neutral" icon={User}>等人处理 {l.waitsFor.length} 次</Badge>}
                                    {l.writes.length > 0 && <Badge tone="warning" icon={Pencil} title={l.writes.map(labelOf).join('、')}>可能写入 {l.writes.length} 处</Badge>}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            </section>
        </div>
    );
}
