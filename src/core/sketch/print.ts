import type { TaskDef, WorkflowDef, WorkflowInputParam } from '../../types/conductor';
import { AI_TASK_NAME } from '../aitask/conductor';
import { childLists, compileSketch, loopCondition, RAW_CONDITION } from './compile';
import { printTemplate, printValue, refKind, type ValueScope } from './values';

/** 键顺序无关的比较 */
export function sameJson(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = (o: object) => Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] !== undefined);
    const [x, y] = [keys(a), keys(b)];
    return x.length === y.length && x.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const UNITS: Record<string, string> = { second: '秒', seconds: '秒', minute: '分钟', minutes: '分钟', hour: '小时', hours: '小时', day: '天', days: '天' };
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 流程定义 → 速写文本，保证 `compileSketch(printSketch(def), def)` 得到同一份定义。
 * 做法：每个任务打印后立刻编译回来比较，对不上就写成「原样」，不会悄悄丢内容。
 */
export function printSketch(def: WorkflowDef): string {
    const scope: ValueScope = { kinds: new Map() };
    const all = (list: TaskDef[]) => list.forEach((t) => { scope.kinds.set(t.taskReferenceName, refKind(t.type, t.name)); childLists(t).forEach(all); });
    all(def.tasks ?? []);

    const params = (o: unknown, prefix = '') => (isRecord(o) ? Object.entries(o).map(([k, v]) => `${prefix}${k} = ${printValue(v, scope)}`) : []);
    const head = (verb: string, t: TaskDef, target = '') => [verb, t.description ?? t.name, `@${t.taskReferenceName}`, target].filter(Boolean).join(' ');

    /** 只打印任务自身，不含子步骤；返回 null 表示速写表达不了 */
    const own = (t: TaskDef): string[] | null => {
        const p = t.inputParameters ?? {};
        switch (t.type) {
            case 'HTTP': {
                const r = p.http_request;
                if (!isRecord(r) || typeof r.uri !== 'string') return null;
                return [head('调用', t, `${r.method ?? 'GET'} ${printTemplate(r.uri, scope)}`), ...params(r.headers, '头 '), ...params(r.body)];
            }
            case 'SIMPLE': {
                if (t.name !== AI_TASK_NAME) return [head('任务', t, `= ${t.name}`), ...params(p)];
                const each = (k: string, list: unknown) => (Array.isArray(list) ? list.map((x) => `${k} ${x}`) : []);
                return [
                    head('AI', t), ...(p.card ? [`卡片 ${p.card}`] : []), ...(p.goal ? [`目标 ${p.goal}`] : []), ...each('要点', p.rules), ...params(p.input, '材料 '),
                    ...(isRecord(p.output) ? Object.entries(p.output).map(([k, v]) => `得到 ${k} = ${v}`) : []), ...each('必须', p.must), ...each('转人工', p.reviewWhen), ...(p.cite ? ['引用原文'] : []),
                ];
            }
            case 'SUB_WORKFLOW': return [head('子流程', t, `= ${t.subWorkflowParam?.name}${t.subWorkflowParam?.version ? `@${t.subWorkflowParam.version}` : ''}`), ...params(p)];
            case 'HUMAN': return [head('人工', t), ...params(p)];
            case 'WAIT': {
                const m = /^(\d+) (\w+)$/.exec(String(p.duration ?? ''));
                return m && UNITS[m[2]] ? [`等待 ${m[1]} ${UNITS[m[2]]} @${t.taskReferenceName}`] : null;
            }
            case 'TERMINATE': return [`结束 ${p.terminationStatus === 'COMPLETED' ? '成功' : '失败'}${p.terminationReason !== undefined ? ` ${printValue(p.terminationReason, scope)}` : ''} @${t.taskReferenceName}`];
            case 'SWITCH': {
                if (t.evaluatorType === 'value-param' && t.expression && typeof p[t.expression] === 'string') {
                    const v = printValue(p[t.expression], scope);
                    if (!v.startsWith('"') && !v.includes('$')) return [`判断 ${v} @${t.taskReferenceName}`];
                }
                const m = /^\$\.left (>=|<=|!=|==|>|<) \$\.right \? '是' : '否'$/.exec(t.expression ?? '');
                if (m) return [`判断 ${printValue(p.left, scope)} ${m[1] === '==' ? '=' : m[1]} ${printValue(p.right, scope)} @${t.taskReferenceName}`];
                return [`判断 ${RAW_CONDITION} @${t.taskReferenceName}`];
            }
            case 'FORK_JOIN': return [head('并行', t)];
            case 'DO_WHILE': {
                const m = /< (\d+)\)/.exec(t.loopCondition ?? '');
                const simple = m && t.loopCondition === loopCondition(t.taskReferenceName, Number(m[1]));
                return [`循环 ${simple ? `${m[1]} 次` : RAW_CONDITION} @${t.taskReferenceName}`];
            }
            default: return null;
        }
    };

    const pad = (lines: string[]) => lines.map((l) => `  ${l}`);
    const caseKey = (k: string) => (k === '其余' || /^"|[:：]$|^\s|\s$|[\r\n]|^#/.test(k) || !k ? JSON.stringify(k) : k);

    const task = (t: TaskDef): string[] => {
        // 简单参数列出来可以直接改；长文本、对象和内部标记不列
        const simple = Object.entries(t.inputParameters ?? {}).filter(([k, v]) => /^[A-Za-z]\w*$/.test(k) && typeof v !== 'object' && !(typeof v === 'string' && /[\r\n]|.{120}/.test(v)));
        const raw = [`原样 ${(t.description ?? t.name ?? '').replace(/[\s@]+/g, ' ').trim()} @${t.taskReferenceName}`, ...pad(params(Object.fromEntries(simple)))];
        const mine = own(t);
        if (!mine || mine.some((l) => /[\r\n]/.test(l))) return raw;
        const body = t.type === 'SWITCH'
            ? [...Object.entries(t.decisionCases ?? {}).flatMap(([k, list]) => [`${caseKey(k)}:`, ...pad(steps(list))]), ...(t.defaultCase?.length ? ['其余:', ...pad(steps(t.defaultCase))] : [])]
            : t.type === 'FORK_JOIN' ? (t.forkTasks ?? []).flatMap((lane, i) => [`第 ${i + 1} 路:`, ...pad(steps(lane))])
                : t.type === 'DO_WHILE' ? steps(t.loopOver ?? []) : mine.slice(1);
        const lines = [mine[0], ...pad(body)];
        const back = compileSketch(lines.join('\n'), def, scope.kinds);
        return sameJson(back.def.tasks[0], t) ? lines : raw;
    };
    const steps = (list: TaskDef[]): string[] => list.flatMap((t, i) => {
        const prev = list[i - 1];
        const paired = t.type === 'JOIN' && (prev?.type === 'FORK_JOIN' || prev?.type === 'FORK_JOIN_DYNAMIC');
        return paired ? [] : task(t);
    });

    const names = (def.inputParameters as (string | WorkflowInputParam)[] | undefined)?.map((p) => (typeof p === 'string' ? p : p.name)) ?? [];
    return [
        `流程 ${(def.description ?? def.name).replace(/\s+/g, ' ')} @${def.name}`,
        ...(names.length ? [`输入 ${names.join(', ')}`] : []),
        '',
        ...steps(def.tasks ?? []),
    ].join('\n');
}
