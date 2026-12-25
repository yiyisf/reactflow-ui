import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Braces, CircleCheck, CircleX, Flag, GitFork, GitMerge, Globe, Hourglass, Play, Settings, Shuffle, Sparkles, User, Workflow, type LucideIcon } from 'lucide-react';
import type { MetroMap, Station, StationKind, Track } from '../../core/metro';
import { getStatusMeta } from '../../utils/statusMeta';
import './metro.css';

const COL = 148;
const ROW = 108;
const PAD_X = 72;
const PAD_Y = 44;
const TURN = 46;
const RADIUS = 14;
const MIN_ZOOM = 0.72;

const ICONS: Record<StationKind, LucideIcon> = {
    start: Play, end: Flag, task: Settings, ai: Sparkles, human: User, http: Globe, sub: Workflow, wait: Hourglass, switch: Shuffle,
    fork: GitFork, join: GitMerge, merge: ArrowRight, loop: Shuffle, data: Braces, stop: Flag,
};
const KIND_LABEL: Record<StationKind, string> = {
    start: '起点', end: '终点', task: '任务', ai: 'AI 判断', human: '人工处理', http: '接口调用', sub: '子流程', wait: '等待', switch: '判断',
    fork: '并行开始', join: '并行汇合', merge: '分支汇合', loop: '循环', data: '数据处理', stop: '结束流程',
};
const TONE: Partial<Record<StationKind, string>> = { ai: 'var(--cm-ai)', human: 'var(--cm-cat-human)', switch: 'var(--cm-cat-control)', fork: 'var(--cm-cat-control)', join: 'var(--cm-cat-control)', wait: 'var(--cm-cat-control)', data: 'var(--cm-cat-data)' };

const x = (col: number) => PAD_X + col * COL;
const y = (row: number) => PAD_Y + row * ROW;

/** 先转到所在的行，再水平走，临近目标站时转回去 */
function pathOf(t: Track, a: Station, b: Station): string {
    const [x1, y1, x2, y2, yl] = [x(a.col), y(a.row), x(b.col), y(b.row), y(t.lane)];
    let d = `M ${x1} ${y1}`;
    if (yl !== y1) d += ` H ${x1 + TURN - RADIUS} Q ${x1 + TURN} ${y1} ${x1 + TURN} ${y1 + RADIUS} V ${yl - RADIUS} Q ${x1 + TURN} ${yl} ${x1 + TURN + RADIUS} ${yl}`;
    if (yl !== y2) d += ` H ${x2 - TURN - RADIUS} Q ${x2 - TURN} ${yl} ${x2 - TURN} ${yl - RADIUS} V ${y2 + RADIUS} Q ${x2 - TURN} ${y2} ${x2 - TURN + RADIUS} ${y2}`;
    return `${d} H ${x2}`;
}

export interface MetroMapViewProps {
    map: MetroMap;
    /** 高亮的线 */
    lineId?: string | null;
    /** 执行叠加：每站状态与走过的轨道 */
    run?: { status: Record<string, string>; tracks: number[] } | null;
    /** 根因所在的站 */
    rootStep?: string | null;
    selected?: string | null;
    onSelect?: (stationId: string) => void;
}

export function MetroMapView({ map, lineId, run, rootStep, selected, onSelect }: MetroMapViewProps) {
    const byId = useMemo(() => new Map(map.stations.map((s) => [s.id, s])), [map]);
    const line = map.lines.find((l) => l.id === lineId);
    const onLine = new Set(line?.stations);
    const lit = new Set(run ? run.tracks : line?.tracks);
    const focusing = Boolean(run || line);
    const [w, h] = [PAD_X * 2 + (map.cols - 1) * COL, PAD_Y * 2 + (map.rows - 1) * ROW + 36];
    // 缩小到整图可见；低于 MIN_ZOOM 字会看不清，改为横向滚动
    const root = useRef<HTMLDivElement>(null);
    const [zoom, setZoom] = useState(1);
    useLayoutEffect(() => {
        const box = root.current?.parentElement;
        if (!box) return;
        const fit = () => setZoom(Math.max(MIN_ZOOM, Math.min(1, box.clientWidth / w)));
        fit();
        const ro = new ResizeObserver(fit);
        ro.observe(box);
        return () => ro.disconnect();
    }, [w]);
    // 亮起的轨道后画，交叉处压在上面
    const order = map.tracks.map((_, i) => i).sort((a, b) => Number(lit.has(a)) - Number(lit.has(b)));

    return (
        <div ref={root} className="metro" style={{ width: w, height: h, zoom }} data-mode-run={run ? '' : undefined}>
            <svg width={w} height={h} aria-hidden="true">
                {map.loops.map((l) => (
                    <rect key={l.ref} className="metro-loop" x={x(l.fromCol) - 58} y={y(l.fromRow) - 30} width={(l.toCol - l.fromCol) * COL + 116} height={(l.toRow - l.fromRow) * ROW + 96} rx={16} />
                ))}
                {order.map((i) => {
                    const t = map.tracks[i];
                    return <path key={i} className="metro-track" data-lit={lit.has(i) || undefined} data-dim={(focusing && !lit.has(i)) || undefined} d={pathOf(t, byId.get(t.from)!, byId.get(t.to)!)} />;
                })}
            </svg>
            {map.loops.map((l) => <span key={l.ref} className="metro-loop-label" style={{ left: x(l.fromCol) - 50, top: y(l.fromRow) - 40 }}>{`循环 ${l.ref}`}</span>)}
            {map.tracks.map((t, i) => t.label && (
                <span key={i} className="metro-branch" data-lit={lit.has(i) || undefined} data-dim={(focusing && !lit.has(i)) || undefined} title={t.label} style={{ left: x(byId.get(t.from)!.col) + COL / 2 + 6, top: y(t.lane) }}>{t.label}</span>
            ))}
            {map.stations.map((s) => {
                if (s.kind === 'merge') return <span key={s.id} className="metro-merge" style={{ left: x(s.col), top: y(s.row) }} />;
                const status = run?.status[s.id];
                const meta = status ? getStatusMeta(status) : null;
                const active = run ? Boolean(status) : !line || onLine.has(s.id);
                const terminal = s.kind === 'stop' || s.kind === 'end';
                const Icon = meta?.isFailure ? meta.icon : terminal ? (s.outcome === 'failure' ? CircleX : CircleCheck) : ICONS[s.kind];
                const tone = meta?.isFailure ? meta.color : terminal ? (s.outcome === 'failure' ? 'var(--cm-status-failed)' : 'var(--cm-status-success)') : TONE[s.kind] ?? 'var(--cm-text-secondary)';
                const fixed = s.id.startsWith('__');
                const isRoot = rootStep === s.id;
                const notes = [KIND_LABEL[s.kind], s.writes ? '可能有写操作' : '', meta ? meta.label : run && !fixed ? '没有执行到' : '', isRoot ? '根因' : ''].filter(Boolean);
                return (
                    <button
                        key={s.id} type="button" className="metro-station" disabled={fixed || !onSelect}
                        data-dim={!active || undefined} data-failed={meta?.isFailure || undefined} data-root={isRoot || undefined}
                        aria-pressed={selected === s.id} aria-label={`${s.label}，${notes.join('，')}`} title={`${s.label}\n${notes.join(' · ')}`}
                        style={{ left: x(s.col), top: y(s.row) }} onClick={() => onSelect?.(s.id)}
                    >
                        <span className="metro-dot" style={{ color: tone }}><Icon size={16} strokeWidth={1.75} aria-hidden="true" />{s.writes && <i className="metro-write" />}</span>
                        <span className="metro-name">{s.label}</span>
                        {(isRoot || meta?.isFailure) && <span className="metro-flag" data-root={isRoot || undefined}>{[isRoot ? '根因' : '', meta?.isFailure ? meta.label : ''].filter(Boolean).join(' · ')}</span>}
                    </button>
                );
            })}
        </div>
    );
}
