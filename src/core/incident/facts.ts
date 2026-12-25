import type { Diagnosis, Evidence, Execution, ExecutionTask, IncidentFacts } from './types';

export interface IncidentSource {
    /** 从最外层到最内层失败子流程的执行记录，至少一条 */
    chain: Execution[];
    /** 失败流程最近一次成功的运行 */
    baseline?: Execution | null;
    /** 失败任务的 worker 日志 */
    logs?: string[];
    /** 证据会进入模型、通知和存储，所以在提取时就脱敏。必传 */
    redact: <T>(value: T) => T;
}

const FAILED = new Set(['FAILED', 'FAILED_WITH_TERMINAL_ERROR', 'TIMED_OUT']);
const CONTROL = new Set(['SWITCH', 'DECISION', 'FORK', 'FORK_JOIN', 'FORK_JOIN_DYNAMIC', 'JOIN', 'EXCLUSIVE_JOIN', 'DO_WHILE', 'SET_VARIABLE', 'INLINE', 'LAMBDA', 'JSON_JQ_TRANSFORM', 'WAIT', 'HUMAN', 'NOOP', 'TERMINATE']);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…（共 ${s.length} 字）` : s);
const show = (v: unknown, n = 1200) => clip(typeof v === 'string' ? v : JSON.stringify(v) ?? 'undefined', n);
const seconds = (ms: number) => (ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`);
const duration = (t: ExecutionTask) => (t.startTime && t.endTime ? t.endTime - t.startTime : undefined);
/** 循环里的任务引用名带 __轮次 后缀 */
const baseRef = (t: ExecutionTask) => (t.iteration ? t.referenceTaskName.replace(/__\d+$/, '') : t.referenceTaskName);

/** 最后一次尝试仍然失败的任务。引擎会保留每次尝试，重试后成功的不算失败 */
function finalFailures(e: Execution): ExecutionTask[] {
    const last = new Map(e.tasks.map((t) => [t.referenceTaskName, t]));
    return [...last.values()].filter((t) => FAILED.has(t.status));
}

/** 人工终止、且没有任何步骤失败：不是故障，不需要诊断 */
export function isUserTermination(e: Execution): boolean {
    return e.status === 'TERMINATED' && !finalFailures(e).length;
}

/** 引起流程失败的任务。可选步骤失败后状态是 COMPLETED_WITH_ERRORS，不会在这里命中 */
export function findFailedTask(e: Execution): ExecutionTask | undefined {
    // 并行时先失败的那个让流程失败
    const [first] = finalFailures(e).sort((a, b) => (a.endTime ?? 0) - (b.endTime ?? 0));
    if (first) return first;
    return e.tasks.filter((t) => t.taskType === 'TERMINATE').at(-1) ?? e.tasks.filter((t) => t.status === 'CANCELED').at(-1);
}

interface NullRef { param: string; expr: string; upstream: string | null; field: string }

/** 对照定义里的表达式与实际入参，找出取到空值的引用 */
export function findNullRefs(task: ExecutionTask): NullRef[] {
    const out: NullRef[] = [];
    const walk = (def: unknown, actual: unknown, path: string) => {
        if (typeof def === 'string') {
            const m = /^\$\{([^{}]+)\}$/.exec(def.trim());
            if (!m || (actual !== null && actual !== undefined && actual !== '')) return;
            const parts = m[1].split('.');
            const fromWorkflow = parts[0] === 'workflow';
            out.push({ param: path, expr: def.trim(), upstream: fromWorkflow ? null : parts[0], field: parts.slice(2).join('.') });
        } else if (Array.isArray(def)) {
            def.forEach((d, i) => walk(d, Array.isArray(actual) ? actual[i] : undefined, `${path}[${i}]`));
        } else if (def && typeof def === 'object') {
            for (const [k, d] of Object.entries(def)) walk(d, actual && typeof actual === 'object' ? (actual as Record<string, unknown>)[k] : undefined, path ? `${path}.${k}` : k);
        }
    };
    walk(task.workflowTask?.inputParameters, task.inputData, '');
    return out;
}

/** 列出对象里实际存在的字段路径，帮助看出「字段换了位置」 */
function fieldPaths(v: unknown, prefix = '', depth = 0): string[] {
    if (!v || typeof v !== 'object' || Array.isArray(v) || depth > 4) return prefix ? [prefix] : [];
    const entries = Object.entries(v).filter(([k]) => !(depth === 1 && prefix === 'response' && k === 'headers'));
    return entries.length ? entries.flatMap(([k, x]) => fieldPaths(x, prefix ? `${prefix}.${k}` : k, depth + 1)) : prefix ? [prefix] : [];
}

function hash(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(16).padStart(8, '0');
}
/** 去掉每次运行都不同的部分，让同一类故障得到同一签名 */
const normalizeReason = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '#').replace(/https?:\/\/[^\s"')]+/g, 'URL').replace(/\d+/g, '#').slice(0, 300);

/** Conductor 会把原因层层包装，取出对人有用的部分 */
export function cleanReason(reason = ''): string {
    return reason
        .replace(/^Task [0-9a-f-]{36} failed with status: \w+ and reason: '/i, '')
        .replace(/^Failed to invoke HTTP task due to: /, '')
        .replace(/^java\.lang\.\w+: /, '')
        .trim();
}

const CATEGORY_RULES: [RegExp, Pick<Diagnosis, 'category' | 'nextAction' | 'suggestion'>, string][] = [
    [/\b40[13]\b|unauthori[sz]ed|forbidden|token ?expired|access ?denied|凭据|无权限/i, { category: 'auth', nextAction: 'contact_owner', suggestion: '检查调用凭据是否过期、账号是否有该操作的权限，更新后从失败步骤重试。' }, '调用凭据无效或缺少权限'],
    [/quota|limit ?exceeded|insufficient|out of stock|sold.?out|\b429\b|too many requests|库存不足|配额|限流/i, { category: 'quota', nextAction: 'fix_input', suggestion: '换用其他规格或可用区，或申请提升配额后重新运行。' }, '资源库存、配额或调用频率受限'],
    [/timed? ?out|timeout|deadline/i, { category: 'timeout', nextAction: 'contact_owner', suggestion: '先确认对方是否已经处理了这次请求，避免重复执行，再重试或调大超时时间。' }, '被调用方没有在限定时间内响应'],
    [/\b50\d\b|connection refused|service unavailable|bad gateway|connect error|unknownhost|无法连接/i, { category: 'dependency', nextAction: 'wait', suggestion: '联系被调用服务的负责人，确认恢复后从失败步骤重试。' }, '被调用的服务异常'],
    [/typeerror|referenceerror|syntaxerror|<eval>|scriptexception/i, { category: 'script', nextAction: 'fix_definition', suggestion: '修正脚本，对空值先判断再使用。' }, '脚本执行报错'],
    [/\b4\d\d\b|bad request|missing ?parameter|required/i, { category: 'data', nextAction: 'fix_input', suggestion: '核对请求参数，修正后重新运行。' }, '请求参数不被接受'],
];

function ruleDiagnose(failed: ExecutionTask | undefined, reason: string, nulls: NullRef[], optionalFailures: ExecutionTask[]): Diagnosis {
    const step = failed ? baseRef(failed) : '';
    const detail = clip(reason, 60);
    if (!failed) return { category: 'unknown', rootStep: step, rootCause: `没有找到失败的步骤：${detail || '无错误信息'}`, suggestion: '打开运行记录查看引擎日志。', nextAction: 'contact_owner' };
    if (failed.taskType === 'TERMINATE') {
        return { category: 'config', rootStep: step, rootCause: `流程按设计主动终止：${detail}`, suggestion: '这是流程里的检查不通过，不是系统故障。按终止原因调整输入后重新运行。', nextAction: 'fix_input' };
    }
    const hit = CATEGORY_RULES.find(([re]) => re.test(reason));
    const strong = hit && ['auth', 'quota', 'timeout', 'dependency'].includes(hit[1].category);
    // 明确的外部故障优先；其余情况下，取到空值的引用比报错文字更接近根因
    if (!strong && nulls.length) {
        const up = nulls.find((n) => n.upstream);
        if (up) {
            const broken = optionalFailures.find((t) => baseRef(t) === up.upstream);
            if (broken) {
                return { category: 'dependency', rootStep: up.upstream!, rootCause: `可选步骤 ${up.upstream} 先失败并被忽略，${step} 因此取不到 ${clip(up.field, 40)}`, suggestion: `先处理 ${up.upstream} 的失败；如果它经常失败，给 ${step} 增加取不到值时的分支。`, nextAction: 'contact_owner' };
            }
            return { category: 'data', rootStep: up.upstream!, rootCause: `${step} 引用的 ${up.upstream} 输出字段 ${clip(up.field, 40)} 为空`, suggestion: `对照 ${up.upstream} 的实际输出，修正 ${step} 中 ${clip(up.param, 40)} 的引用路径。`, nextAction: 'fix_definition' };
        }
        return { category: 'data', rootStep: step, rootCause: `启动时没有传入参数 ${nulls.map((n) => n.field).slice(0, 3).join('、')}`, suggestion: '补全入参后重新运行，并把该参数设为必填。', nextAction: 'fix_input' };
    }
    if (hit) return { ...hit[1], rootStep: step, rootCause: `${hit[2]}：${detail}` };
    return { category: 'unknown', rootStep: step, rootCause: `规则无法归类：${detail || '无错误信息'}`, suggestion: '查看失败步骤的输入输出与日志，确认后处理。', nextAction: 'contact_owner' };
}

function diffInputs(now: Record<string, unknown> = {}, before: Record<string, unknown> = {}): string[] {
    const lines: string[] = [];
    for (const k of new Set([...Object.keys(now), ...Object.keys(before)])) {
        if (k.startsWith('_') || JSON.stringify(now[k]) === JSON.stringify(before[k])) continue;
        lines.push(`入参 ${k}：上次成功 ${show(before[k], 120)}，这次 ${show(now[k], 120)}`);
    }
    return lines;
}

export function buildIncidentFacts(src: IncidentSource): IncidentFacts {
    const { redact } = src;
    const outer = src.chain[0];
    const exec = src.chain[src.chain.length - 1];
    const failed = findFailedTask(exec);
    const step = failed ? baseRef(failed) : '';
    const rawReason = failed?.reasonForIncompletion || exec.reasonForIncompletion || '';
    const reason = cleanReason(redact(rawReason));
    const nulls = failed ? findNullRefs(failed) : [];
    const before = exec.tasks.filter((t) => t !== failed && (!failed || (t.seq ?? 0) < (failed.seq ?? Infinity)));
    const optionalFailures = before.filter((t) => t.status === 'COMPLETED_WITH_ERRORS');

    const evidence: Evidence[] = [];
    const add = (title: string, text: string, at?: string) => {
        if (text) evidence.push({ id: `E${evidence.length + 1}`, title, text, ...(at ? { step: at } : {}) });
    };

    add('报错信息', failed
        ? `步骤 ${step}（${failed.taskType}）状态 ${failed.status}${duration(failed) !== undefined ? `，耗时 ${seconds(duration(failed)!)}` : ''}\n原因：${clip(reason, 1500)}`
        : `流程状态 ${exec.status}\n原因：${clip(reason, 1500)}`, step || undefined);

    if (nulls.length) {
        add('取到空值的引用', nulls.slice(0, 8).map((n) => {
            if (!n.upstream) return `${step} 的 ${n.param} 引用 ${n.expr}，但启动时没有传入 ${n.field}`;
            const up = exec.tasks.filter((t) => baseRef(t) === n.upstream).at(-1);
            return `${step} 的 ${n.param} 引用 ${n.expr}，实际为空。${up ? `${n.upstream} 状态 ${up.status}，实际输出字段：${fieldPaths(up.outputData).slice(0, 30).join('、') || '无'}` : `${n.upstream} 没有执行过`}`;
        }).join('\n'), step);
    }
    for (const t of optionalFailures.slice(0, 3)) {
        add('更早被忽略的失败', `可选步骤 ${baseRef(t)} 状态 ${t.status}，流程继续执行\n原因：${clip(cleanReason(redact(t.reasonForIncompletion ?? '')), 500)}`, baseRef(t));
    }
    if (failed?.inputData && failed.taskType !== 'TERMINATE') add('失败步骤的实际输入', show(redact(failed.inputData), 2000), step);

    const attempts = exec.tasks.filter((t) => t.referenceTaskName === failed?.referenceTaskName);
    if (attempts.length > 1) {
        const reasons = attempts.map((t) => cleanReason(redact(t.reasonForIncompletion ?? '')));
        const same = new Set(reasons.map(normalizeReason)).size === 1;
        add('重试记录', `共尝试 ${attempts.length} 次，${same ? '每次报错相同' : '报错不一致'}\n${attempts.map((t, i) => `第 ${i + 1} 次：${duration(t) !== undefined ? `${seconds(duration(t)!)}，` : ''}${same && i ? '同上' : clip(reasons[i], 200)}`).join('\n')}`, step);
    }

    if (src.baseline) {
        const b = src.baseline;
        const lines = diffInputs(redact(exec.input), redact(b.input));
        if (b.workflowVersion !== exec.workflowVersion) lines.push(`流程版本：上次成功 v${b.workflowVersion}，这次 v${exec.workflowVersion}`);
        for (const t of before.filter((x) => x.status === 'COMPLETED')) {
            const old = b.tasks.find((x) => x.referenceTaskName === t.referenceTaskName);
            if (!old) { lines.push(`步骤 ${baseRef(t)}：上次成功的运行没有走到`); continue; }
            const [p, q] = [fieldPaths(t.outputData), fieldPaths(old.outputData)];
            const [gone, added] = [q.filter((x) => !p.includes(x)), p.filter((x) => !q.includes(x))];
            if (gone.length || added.length) lines.push(`步骤 ${baseRef(t)} 的输出结构变了：${[gone.length ? `少了 ${gone.slice(0, 8).join('、')}` : '', added.length ? `多了 ${added.slice(0, 8).join('、')}` : ''].filter(Boolean).join('；')}`);
            const [d, od] = [duration(t), duration(old)];
            if (d !== undefined && od !== undefined && d > 3000 && d > od * 3) lines.push(`步骤 ${baseRef(t)} 变慢：上次 ${seconds(od)}，这次 ${seconds(d)}`);
        }
        add('与最近一次成功运行的差异', lines.slice(0, 15).join('\n') || '入参、版本和已执行步骤的输出结构都没有变化');
    }
    if (src.logs?.length) add('任务日志（末尾）', redact(src.logs.slice(-30)).join('\n').slice(-3000), step);

    // 内置控制与计算类任务没有外部副作用；GET 请求视为只读
    const doneWrites = [...new Set(before.filter((t) => t.status === 'COMPLETED' && !CONTROL.has(t.taskType)
        && String((t.inputData?.http_request as { method?: unknown } | undefined)?.method ?? 'POST').toUpperCase() !== 'GET').map(baseRef))];
    add('执行进度', [
        `已执行：${before.map((t) => `${baseRef(t)}（${t.status}）`).join(' → ') || '无'}`,
        doneWrites.length ? `其中可能有写操作：${doneWrites.join('、')}。重试或重跑前先确认是否会重复执行` : '失败前没有执行过写操作',
    ].join('\n'));

    const path = src.chain.map((e) => e.workflowName);
    return {
        workflowId: outer.workflowId,
        failedWorkflowId: exec.workflowId,
        path,
        workflowVersion: exec.workflowVersion,
        status: outer.status,
        failedStep: step,
        failedStepType: failed?.taskType ?? '',
        steps: [...new Set(exec.tasks.map(baseRef))],
        occurredAt: outer.endTime || exec.endTime || failed?.endTime || 0,
        evidence,
        doneWrites,
        signature: hash(`${path[path.length - 1]}|${step}|${normalizeReason(reason)}`),
        ruleDiagnosis: ruleDiagnose(failed, reason, nulls, optionalFailures),
    };
}
