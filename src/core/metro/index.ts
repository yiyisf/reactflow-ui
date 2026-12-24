import type { TaskDef, WorkflowDef } from '../../types/conductor';
import { AI_TASK_NAME } from '../aitask/conductor';

/**
 * 线路图：把流程看成地铁网。
 * - 站 = 步骤；线 = 一种完整走法（从起点到终点）。
 * - 线数随分支数线性增长：每条线走一个还没覆盖过的分支，其余路口走默认走向，合起来正好覆盖所有分支。
 * 看不懂 DAG 的人可以逐条线读：「在什么情况下，会经过哪些步骤，最后怎样」。
 */

export type StationKind = 'start' | 'end' | 'task' | 'ai' | 'human' | 'http' | 'sub' | 'wait' | 'switch' | 'fork' | 'join' | 'merge' | 'loop' | 'data' | 'stop';
export interface Station {
    id: string;
    kind: StationKind;
    label: string;
    col: number;
    row: number;
    /** 结束站：流程在这里结束的状态 */
    outcome?: 'success' | 'failure';
    /** 可能改变外部系统 */
    writes: boolean;
    /** 所在循环的引用名 */
    loop?: string;
}
export interface Track {
    from: string;
    to: string;
    /** 分支名，画在轨道上 */
    label?: string;
    /** 轨道水平段所在的行：空分支没有站，也要有自己的一行，否则会和主干重叠 */
    lane: number;
}
export interface MetroLine {
    id: string;
    /** 走这条线的条件；主线为空 */
    conditions: { ref: string; subject: string; value: string }[];
    stations: string[];
    tracks: number[];
    outcome: 'success' | 'failure';
    writes: string[];
    /** 需要人处理的步骤 */
    waitsFor: string[];
}
export interface LoopArea { ref: string; label: string; fromCol: number; toCol: number; fromRow: number; toRow: number }
export interface MetroMap {
    stations: Station[];
    tracks: Track[];
    lines: MetroLine[];
    loops: LoopArea[];
    cols: number;
    rows: number;
}

const DATA = new Set(['INLINE', 'LAMBDA', 'JSON_JQ_TRANSFORM', 'SET_VARIABLE', 'NOOP']);
const isSwitch = (t: TaskDef) => t.type === 'SWITCH' || t.type === 'DECISION';
const isFork = (t: TaskDef) => t.type === 'FORK_JOIN' || t.type === 'FORK_JOIN_DYNAMIC';

function kindOf(t: TaskDef): StationKind {
    if (t.name === AI_TASK_NAME) return 'ai';
    if (isSwitch(t)) return 'switch';
    if (isFork(t)) return 'fork';
    if (DATA.has(t.type)) return 'data';
    const map: Partial<Record<TaskDef['type'], StationKind>> = { HTTP: 'http', HUMAN: 'human', WAIT: 'wait', SUB_WORKFLOW: 'sub', START_WORKFLOW: 'sub', JOIN: 'join', EXCLUSIVE_JOIN: 'join', DO_WHILE: 'loop', TERMINATE: 'stop' };
    return map[t.type] ?? 'task';
}
/** 保守判断：说不清有没有写操作的一律算有 */
function mayWrite(t: TaskDef): boolean {
    const k = kindOf(t);
    if (k === 'http') return !['GET', 'HEAD'].includes(String(t.inputParameters?.http_request?.method ?? 'POST').toUpperCase());
    return k === 'task' || k === 'sub' || t.type === 'EVENT' || t.type === 'KAFKA_PUBLISH';
}
function titleOf(t: TaskDef): string {
    if (t.type === 'TERMINATE' && !t.description) {
        const reason = t.inputParameters?.terminationReason;
        return `${t.inputParameters?.terminationStatus === 'COMPLETED' ? '成功结束' : '失败结束'}${reason ? `：${reason}` : ''}`;
    }
    return t.description || t.name || t.taskReferenceName;
}

function branchesOf(t: TaskDef): { value: string; tasks: TaskDef[] }[] {
    return [...Object.entries(t.decisionCases ?? {}).map(([value, tasks]) => ({ value, tasks })), { value: '其余', tasks: t.defaultCase ?? [] }]
        // 「是 / 否」这类已写全的分支，空的默认分支不会真的走到
        .filter((b, _i, all) => !(b.value === '其余' && !b.tasks.length && all.some((x) => x.value === '是') && all.some((x) => x.value === '否')));
}
function subjectOf(t: TaskDef): string {
    const p = t.inputParameters ?? {};
    const show = (v: unknown) => String(v ?? '').replace(/\$\{(?:workflow\.)?([^{}]+)\}/g, '$1').replace(/\.output\.(?:response\.body\.|response\.|result\.)?/g, '.').replace(/^input\./, '输入.');
    if (t.type === 'SWITCH' && t.evaluatorType === 'value-param') return show(p[t.expression ?? '']);
    if (t.type === 'DECISION' && t.caseValueParam) return show(p[t.caseValueParam]);
    const m = /^\$\.left (\S+) \$\.right \?/.exec(t.expression ?? '');
    return m ? `${show(p.left)} ${m[1] === '==' ? '=' : m[1]} ${show(p.right)}` : titleOf(t);
}

/** 子列表里是否一定会结束流程 */
const terminates = (list: TaskDef[]): boolean => list.some((t) => t.type === 'TERMINATE' || (isSwitch(t) && branchesOf(t).every((b) => terminates(b.tasks))));
const size = (list: TaskDef[]): number => list.reduce((n, t) => n + 1 + Math.max(0, ...branchesOf(t).map((b) => size(b.tasks)), ...(t.forkTasks ?? []).map(size), size(t.loopOver ?? [])), 0);

/** 流程在这个分支里的结局：2 继续往下走，1 成功结束，0 失败结束 */
function ending(list: TaskDef[]): number {
    for (const t of list) {
        if (t.type === 'TERMINATE') return t.inputParameters?.terminationStatus === 'COMPLETED' ? 1 : 0;
        if (isSwitch(t) && terminates([t])) return Math.max(...branchesOf(t).map((b) => ending(b.tasks)));
    }
    return 2;
}
/** 路口只有在每个分支都要人处理时才算：有一条不用人的走法，就能走那条 */
const needsHuman = (list: TaskDef[]): boolean => list.some((t) => t.type === 'HUMAN' || (isSwitch(t) && branchesOf(t).every((b) => needsHuman(b.tasks))) || (t.forkTasks ?? []).some(needsHuman) || needsHuman(t.loopOver ?? []));

/** 默认走向放在主干上：依次比较结局、是否不用人处理、步骤多少 */
function mainBranch(t: TaskDef): number {
    const rank = branchesOf(t).map((b) => [ending(b.tasks), Number(!needsHuman(b.tasks)), size(b.tasks)]);
    let best = 0;
    rank.forEach((r, i) => {
        const k = r.findIndex((v, j) => v !== rank[best][j]);
        if (k >= 0 && r[k] > rank[best][k]) best = i;
    });
    return best;
}

const START = '__start';
const END = '__end';

export function buildMetro(def: WorkflowDef): MetroMap {
    const stations: Station[] = [];
    const tracks: Track[] = [];
    const loops: LoopArea[] = [];
    const addStation = (s: Station) => { stations.push(s); return s.id; };
    interface Open { id: string; label?: string; lane?: number }
    const at = (id: string) => stations.find((s) => s.id === id)!.row;
    const addTrack = (o: Open, to: string) => { tracks.push({ from: o.id, to, lane: Math.max(at(o.id), at(to), o.lane ?? 0), ...(o.label ? { label: o.label } : {}) }); };

    /** 返回占用的宽高与未接续的出口；rows 向下增长，主干始终留在起始行 */
    const layout = (list: TaskDef[], col: number, row: number, entry: Open[], loop?: string): { cols: number; rows: number; exits: Open[] } => {
        let c = col;
        let rows = 1;
        let open = entry;
        const connect = (id: string) => { open.forEach((o) => addTrack(o, id)); open = [{ id }]; };
        for (const t of list) {
            // TERMINATE 之后的步骤永远到不了，不画
            if (!open.length) break;
            const id = t.taskReferenceName;
            if (t.type === 'DO_WHILE') {
                const inner = layout(t.loopOver ?? [], c, row, open, id);
                loops.push({ ref: id, label: titleOf(t), fromCol: c, toCol: c + inner.cols - 1, fromRow: row, toRow: row + inner.rows - 1 });
                open = inner.exits;
                rows = Math.max(rows, inner.rows);
                c += inner.cols;
                continue;
            }
            const kind = kindOf(t);
            const failed = t.type === 'TERMINATE' && t.inputParameters?.terminationStatus !== 'COMPLETED';
            connect(addStation({ id, kind, label: isSwitch(t) ? subjectOf(t) : titleOf(t), col: c, row, writes: mayWrite(t), ...(loop ? { loop } : {}), ...(kind === 'stop' ? { outcome: failed ? 'failure' as const : 'success' as const } : {}) }));
            c += 1;
            if (kind === 'stop') { open = []; continue; }
            const parts = isSwitch(t) ? branchesOf(t) : t.type === 'FORK_JOIN' ? (t.forkTasks ?? []).map((tasks) => ({ value: undefined, tasks })) : null;
            if (!parts?.length) continue;
            const main = isSwitch(t) ? mainBranch(t) : 0;
            const order = [main, ...parts.map((_, i) => i).filter((i) => i !== main)];
            let r = row;
            let width = 0;
            const exits: Open[] = [];
            for (const i of order) {
                const b = layout(parts[i].tasks, c, r, [{ id, label: parts[i].value, lane: r }], loop);
                exits.push(...b.exits);
                r += b.rows;
                width = Math.max(width, b.cols);
            }
            rows = Math.max(rows, r - row);
            c += width;
            open = exits;
            if (isSwitch(t) && exits.length > 1) {
                const m = `${id}__merge`;
                connect(addStation({ id: m, kind: 'merge', label: '', col: c, row, writes: false, ...(loop ? { loop } : {}) }));
                c += 1;
            }
        }
        return { cols: c - col, rows, exits: open };
    };

    addStation({ id: START, kind: 'start', label: '开始', col: 0, row: 0, writes: false });
    const body = layout(def.tasks ?? [], 1, 0, [{ id: START }]);
    if (body.exits.length) {
        addStation({ id: END, kind: 'end', label: '完成', col: 1 + body.cols, row: 0, writes: false, outcome: 'success' });
        body.exits.forEach((o) => addTrack(o, END));
    }
    const cols = Math.max(...stations.map((s) => s.col)) + 1;
    const rows = Math.max(...stations.map((s) => s.row)) + 1;
    return { stations, tracks, loops, cols, rows, lines: buildLines(def, stations, tracks) };
}

interface Choice { task: TaskDef; branch: number }

function buildLines(def: WorkflowDef, stations: Station[], tracks: Track[]): MetroLine[] {
    /** 到达某个路口所需的上游选择 */
    const parents = new Map<string, Choice[]>();
    const switches: TaskDef[] = [];
    const scan = (list: TaskDef[], path: Choice[]) => {
        for (const t of list) {
            if (isSwitch(t)) {
                parents.set(t.taskReferenceName, path);
                switches.push(t);
                branchesOf(t).forEach((b, i) => scan(b.tasks, [...path, { task: t, branch: i }]));
                // 顺序在后的步骤只有在本路口没走「提前结束」的分支时才到得了，默认走向已优先避开
            }
            (t.forkTasks ?? []).forEach((l) => scan(l, path));
            scan(t.loopOver ?? [], path);
            if (t.type === 'TERMINATE') break;
        }
    };
    scan(def.tasks ?? [], []);

    const byId = new Map(stations.map((s) => [s.id, s]));
    const next = new Map<string, number[]>();
    tracks.forEach((t, i) => next.set(t.from, [...(next.get(t.from) ?? []), i]));

    const walk = (picks: Map<string, number>) => {
        const seen = new Set<string>();
        const used: number[] = [];
        const queue = [START];
        while (queue.length) {
            const id = queue.shift()!;
            if (seen.has(id)) continue;
            seen.add(id);
            let out = next.get(id) ?? [];
            const sw = switches.find((t) => t.taskReferenceName === id);
            if (sw) {
                const value = branchesOf(sw)[picks.get(id) ?? mainBranch(sw)].value;
                // 空分支的出口与后续步骤直接相连，用轨道上的分支名区分
                out = out.filter((i) => tracks[i].label === value);
            }
            used.push(...out);
            queue.push(...out.map((i) => tracks[i].to));
        }
        const list = stations.filter((s) => seen.has(s.id));
        return { list, used };
    };

    const make = (picks: Choice[], id: string): MetroLine => {
        const { list, used } = walk(new Map(picks.map((p) => [p.task.taskReferenceName, p.branch])));
        const stops = list.filter((s) => s.outcome);
        return {
            id,
            conditions: picks.map((p) => ({ ref: p.task.taskReferenceName, subject: subjectOf(p.task), value: branchesOf(p.task)[p.branch].value })),
            stations: list.map((s) => s.id),
            tracks: used,
            outcome: stops.some((s) => s.outcome === 'failure') ? 'failure' : 'success',
            writes: list.filter((s) => s.writes).map((s) => s.id),
            waitsFor: list.filter((s) => s.kind === 'human').map((s) => s.id),
        };
    };

    const lines = [make([], 'main')];
    for (const t of switches) {
        const up = parents.get(t.taskReferenceName)!;
        branchesOf(t).forEach((b, i) => {
            if (i === mainBranch(t)) return;
            lines.push(make([...up, { task: t, branch: i }], `${t.taskReferenceName}=${b.value}`));
        });
    }
    // 上游选了默认走向时不必再写成条件
    for (const l of lines) {
        l.conditions = l.conditions.filter((c, i) => {
            const t = switches.find((s) => s.taskReferenceName === c.ref)!;
            return i === l.conditions.length - 1 || branchesOf(t)[mainBranch(t)].value !== c.value;
        }).filter((c) => byId.has(c.ref));
    }
    return lines;
}

/** 用一次执行记录点亮线路图：每站的状态，以及走过的轨道 */
export function overlayRun(map: MetroMap, tasks: readonly { referenceTaskName: string; status: string; iteration?: number }[], finished: boolean): { status: Record<string, string>; tracks: number[] } {
    const status: Record<string, string> = { [START]: 'COMPLETED' };
    for (const t of tasks) status[t.iteration ? t.referenceTaskName.replace(/__\d+$/, '') : t.referenceTaskName] = t.status;
    if (finished) status[END] = 'COMPLETED';
    // 合并点没有对应任务：只要有一条已走过的轨道通向它、且它之后还有站被走到，就算经过
    const reached = (id: string): boolean => id in status || (map.stations.find((s) => s.id === id)?.kind === 'merge' && map.tracks.some((t) => t.from === id && reached(t.to)));
    const ran = new Set(map.stations.filter((s) => reached(s.id)).map((s) => s.id));
    return { status, tracks: map.tracks.flatMap((t, i) => (ran.has(t.from) && ran.has(t.to) ? [i] : [])) };
}
