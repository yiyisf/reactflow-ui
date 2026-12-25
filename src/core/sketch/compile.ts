import type { TaskDef, WorkflowDef, WorkflowInputParam } from '../../types/conductor';
import { AI_TASK_NAME } from '../aitask/conductor';
import { resolveTask } from '../aitask/engine';
import { BUILTIN_CARDS } from '../aitask/cards';
import type { AiTaskRequest } from '../aitask/types';
import { interpolate, parseValue, refKind, toExpression, type RefKind, type ValueScope } from './values';

export interface SketchIssue { line: number; level: 'error' | 'warning'; message: string }
export interface SketchResult {
    def: WorkflowDef;
    issues: SketchIssue[];
    /** 步骤引用名 → 所在行（从 1 开始） */
    lineOf: Record<string, number>;
}

export const VERBS = ['AI', '调用', '任务', '子流程', '人工', '等待', '判断', '并行', '循环', '结束', '原样'] as const;
export type Verb = (typeof VERBS)[number];
export const RAW_CONDITION = '原条件';

interface Line { no: number; indent: number; text: string; children: Line[] }

function toTree(text: string): Line[] {
    const root: Line = { no: 0, indent: -1, text: '', children: [] };
    const stack = [root];
    text.split(/\r?\n/).forEach((raw, i) => {
        const body = raw.trim();
        if (!body || body.startsWith('#')) return;
        const indent = raw.match(/^\s*/)![0].replace(/\t/g, '  ').replace(/\u3000/g, '  ').length;
        while (stack[stack.length - 1].indent >= indent) stack.pop();
        const node = { no: i + 1, indent, text: body, children: [] };
        stack[stack.length - 1].children.push(node);
        stack.push(node);
    });
    return root.children;
}

interface StepHead { verb: Verb; title: string; ref: string | null; target: string }

/** `动词 标题 @引用名 细节`；细节对「调用」是 `POST 地址`，对「任务」「子流程」是 `= 名称@版本` */
function parseHead(text: string): StepHead | null {
    const verb = VERBS.find((v) => text === v || text.startsWith(`${v} `));
    if (!verb) return null;
    let rest = text.slice(verb.length).trim();
    let target = '';
    const cut = verb === '调用' ? /(?:^|\s)((?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+\S+)$/.exec(rest)
        : verb === '任务' || verb === '子流程' ? /(?:^|\s)=\s*(\S+)$/.exec(rest) : null;
    if (cut) { target = cut[1].trim(); rest = rest.slice(0, cut.index).trim(); }
    const r = /(?:^|\s)@([A-Za-z0-9_]+)$/.exec(rest);
    return { verb, title: (r ? rest.slice(0, r.index) : rest).trim(), ref: r?.[1] ?? null, target };
}

const PREFIX: Record<Verb, string> = { AI: 'ai', 调用: 'http', 任务: 'task', 子流程: 'sub', 人工: 'human', 等待: 'wait', 判断: 'switch', 并行: 'fork', 循环: 'loop', 结束: 'end', 原样: 'raw' };
const UNITS: Record<string, string> = { 秒: 'seconds', 分钟: 'minutes', 小时: 'hours', 天: 'days' };
const TYPES: Partial<Record<Verb, TaskDef['type'][]>> = { 调用: ['HTTP'], AI: ['SIMPLE'], 任务: ['SIMPLE'], 子流程: ['SUB_WORKFLOW'], 人工: ['HUMAN'], 等待: ['WAIT'], 判断: ['SWITCH'], 并行: ['FORK_JOIN'], 循环: ['DO_WHILE'], 结束: ['TERMINATE'] };

/** 现有定义里的任务与并行组配对的 JOIN，编译时以它们为底，速写不管理的配置不会丢 */
function indexBase(def: WorkflowDef | null | undefined) {
    const tasks = new Map<string, TaskDef>();
    const joins = new Map<string, TaskDef>();
    const walk = (list: TaskDef[] = []) => list.forEach((t, i) => {
        tasks.set(t.taskReferenceName, t);
        const next = list[i + 1];
        if ((t.type === 'FORK_JOIN' || t.type === 'FORK_JOIN_DYNAMIC') && next?.type === 'JOIN') joins.set(t.taskReferenceName, next);
        childLists(t).forEach(walk);
    });
    walk(def?.tasks);
    return { tasks, joins };
}
export const childLists = (t: TaskDef): TaskDef[][] => [...Object.values(t.decisionCases ?? {}), t.defaultCase ?? [], ...(t.forkTasks ?? []), t.loopOver ?? []];
const inputNames = (def?: WorkflowDef | null) => (def?.inputParameters as (string | WorkflowInputParam)[] | undefined)?.map((p) => (typeof p === 'string' ? p : p.name)) ?? [];

export const loopCondition = (ref: string, times: number) => `if ($.${ref}['iteration'] < ${times}) { true; } else { false; }`;
const lastRef = (list: TaskDef[]) => list[list.length - 1]?.taskReferenceName;

const COMPARE = /^(.+?)\s*(>=|<=|!=|=|>|<)\s*(.+)$/;

/** 带引号的分支名按 JSON 字符串解析；写了一半时返回 null */
function branchKey(raw: string): string | null {
    if (!raw.startsWith('"')) return raw;
    try {
        const v: unknown = JSON.parse(raw);
        return typeof v === 'string' ? v : null;
    } catch {
        return null;
    }
}

class Compiler {
    readonly issues: SketchIssue[] = [];
    /** 没有原型：引用名可以是 constructor 这类词 */
    readonly lineOf: Record<string, number> = Object.create(null);
    private readonly base: ReturnType<typeof indexBase>;
    private readonly kinds = new Map<string, RefKind>();
    private readonly refs = new Map<Line, string>();
    private readonly heads = new Map<Line, StepHead>();
    private line = 0;

    constructor(baseDef?: WorkflowDef | null, external?: ReadonlyMap<string, RefKind>) {
        this.base = indexBase(baseDef);
        external?.forEach((k, ref) => this.kinds.set(ref, k));
    }

    issue(level: SketchIssue['level'], message: string, line = this.line) { this.issues.push({ line, level, message }); }

    private scope: ValueScope = {
        kinds: this.kinds,
        onUse: (ref) => { if ((this.lineOf[ref] ?? 0) >= this.line) this.issue('warning', `引用了「${ref}」，但它在这一步之后才执行，取到的会是空值`); },
        onUnknown: (text) => this.issue('error', `「{${text}}」不是已有的步骤或输入。引用输入写 {输入.名称}，引用步骤写 {引用名.字段}`),
    };
    private value(raw: string) { return parseValue(raw, this.scope); }

    /** 先登记全部步骤，后面才能判断一个词是引用还是普通文本 */
    register(nodes: Line[], container: 'steps' | 'branches' | 'lanes' = 'steps') {
        for (const n of nodes) {
            const head = parseHead(n.text);
            if (container !== 'steps' && /[:：]$/.test(n.text)) { this.register(n.children); continue; }
            if (!head) continue;
            this.heads.set(n, head);
            let ref = head.ref;
            if (ref && this.lineOf[ref]) { this.issue('error', `引用名 @${ref} 已在第 ${this.lineOf[ref]} 行用过，换一个名字`, n.no); ref = null; }
            for (let i = 1; !ref; i++) if (!this.lineOf[`${PREFIX[head.verb]}_${i}`] && !this.base.tasks.has(`${PREFIX[head.verb]}_${i}`)) ref = `${PREFIX[head.verb]}_${i}`;
            this.lineOf[ref] = n.no;
            this.refs.set(n, ref);
            const old = this.base.tasks.get(ref);
            this.kinds.set(ref, head.verb === '调用' ? 'http' : head.verb === 'AI' ? 'ai' : head.verb === '原样' ? refKind(old?.type, old?.name) : 'other');
            if (head.verb === '判断') this.register(n.children, 'branches');
            else if (head.verb === '并行') this.register(n.children, 'lanes');
            else if (head.verb === '循环') this.register(n.children);
        }
    }

    list(nodes: Line[]): TaskDef[] {
        const out: TaskDef[] = [];
        for (const n of nodes) {
            this.line = n.no;
            const head = this.heads.get(n);
            if (!head) { this.issue('error', `看不懂「${n.text.slice(0, 30)}」。步骤要以这些动词开头：${VERBS.slice(0, 10).join('、')}`); continue; }
            const ref = this.refs.get(n)!;
            const task = this.step(n, head, ref);
            if (!task) continue;
            out.push(task);
            if (task.type === 'FORK_JOIN' || task.type === 'FORK_JOIN_DYNAMIC') out.push(this.join(task));
        }
        return out;
    }

    private join(fork: TaskDef): TaskDef {
        const old = this.base.joins.get(fork.taskReferenceName);
        if (fork.type === 'FORK_JOIN_DYNAMIC') return old ? structuredClone(old) : { name: `${fork.taskReferenceName}_join`, taskReferenceName: `${fork.taskReferenceName}_join`, type: 'JOIN' };
        const ends = (fork.forkTasks ?? []).map(lastRef).filter((r): r is string => !!r);
        const before = (this.base.tasks.get(fork.taskReferenceName)?.forkTasks ?? []).map(lastRef);
        // 各路末尾没变：保留原 joinOn（原设计可能只等其中几路）
        const joinOn = old?.joinOn && JSON.stringify(before) === JSON.stringify(ends) ? old.joinOn : ends;
        return { ...(old ? structuredClone(old) : { name: `${fork.taskReferenceName}_join`, taskReferenceName: `${fork.taskReferenceName}_join`, type: 'JOIN' as const }), joinOn };
    }

    private params(nodes: Line[]): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const c of nodes) {
            this.line = c.no;
            const m = /^([^\s=]+)\s*=\s*(.*)$/.exec(c.text);
            if (!m) this.issue('error', `参数要写成「名称 = 值」，实际是「${c.text.slice(0, 30)}」`);
            else out[m[1]] = this.value(m[2]);
            if (c.children.length) this.issue('error', '参数下面不能再缩进内容；对象写成 JSON，例如 body = {"a": 1}', c.children[0].no);
        }
        return out;
    }

    private step(n: Line, h: StepHead, ref: string): TaskDef | null {
        const old = this.base.tasks.get(ref);
        if (h.verb === '原样') {
            if (!old) { this.issue('error', `「原样」只能用于现有流程里已有的步骤，没有找到 @${ref}`); return null; }
            // 只覆盖写出来的参数；其余配置（脚本、特殊字段等）保持原定义
            const raw = structuredClone(old);
            if (n.children.length) raw.inputParameters = { ...raw.inputParameters, ...this.params(n.children) };
            return raw;
        }
        const type = TYPES[h.verb]![0];
        const compatible = old && old.type === type && (h.verb !== 'AI' || old.name === AI_TASK_NAME) ? structuredClone(old) : undefined;
        const title = h.title;
        const task: TaskDef = { ...(compatible ?? { name: ref }), taskReferenceName: ref, type };
        // 标题没改就不动 name / description，避免凭空多出描述
        if (!compatible) { if (title) task.description = title; } else if (title && title !== (compatible.description ?? compatible.name)) task.description = title;
        const input = (v: Record<string, unknown>) => { if (Object.keys(v).length || compatible?.inputParameters || !compatible) task.inputParameters = v; };

        switch (h.verb) {
            case '调用': {
                const m = /^(\S+)\s+(\S+)$/.exec(h.target);
                if (!m) { this.issue('error', '缺少请求地址，写法：调用 查询库存 GET https://…'); return null; }
                const headers = n.children.filter((c) => c.text.startsWith('头 ')).map((c) => ({ ...c, text: c.text.slice(2).trim() }));
                const body = this.params(n.children.filter((c) => !c.text.startsWith('头 ')));
                const { body: _b, headers: _h, ...keep } = compatible?.inputParameters?.http_request ?? {};
                const h2 = this.params(headers);
                input({
                    ...compatible?.inputParameters,
                    http_request: { ...keep, method: m[1], uri: interpolate(m[2], this.scope), ...(Object.keys(h2).length ? { headers: h2 } : {}), ...(Object.keys(body).length ? { body } : {}) },
                });
                return task;
            }
            case 'AI': return this.ai(n, h, task);
            case '任务': {
                if (!h.target && !compatible) { this.issue('error', '缺少 worker 任务名，写法：任务 扣减库存 = deduct_stock'); return null; }
                if (h.target) task.name = h.target;
                input(this.params(n.children));
                return task;
            }
            case '子流程': {
                const m = /^([^@]+)(?:@(\d+))?$/.exec(h.target);
                if (!m) { this.issue('error', '缺少子流程名，写法：子流程 开通主机 = create_vm@2'); return null; }
                const { version: _v, ...keep } = compatible?.subWorkflowParam ?? { name: '' };
                task.subWorkflowParam = { ...keep, name: m[1], ...(m[2] ? { version: Number(m[2]) } : {}) };
                input(this.params(n.children));
                return task;
            }
            case '人工': input(this.params(n.children)); return task;
            case '等待': {
                const m = /^(\d+)\s*(秒|分钟|小时|天)$/.exec(title);
                if (!m) { this.issue('error', '写明等多久，例如：等待 5 分钟'); return null; }
                if (!compatible) task.description = `等待 ${title}`; else if (compatible.description) task.description = compatible.description;
                else delete task.description;
                input({ ...compatible?.inputParameters, duration: `${m[1]} ${UNITS[m[2]]}` });
                if (n.children.length) this.issue('error', '「等待」下面不能有内容', n.children[0].no);
                return task;
            }
            case '循环': {
                const m = /^(\d+)\s*次$/.exec(title);
                if (!m && !(title === RAW_CONDITION && compatible)) { this.issue('error', '写明最多执行几次，例如：循环 3 次'); return null; }
                if (compatible?.description === undefined) delete task.description; else task.description = compatible.description;
                if (m) task.loopCondition = loopCondition(ref, Number(m[1]));
                task.loopOver = this.list(n.children);
                if (!task.loopOver.length) this.issue('error', '循环里至少要有一个步骤', n.no);
                return task;
            }
            case '并行': {
                task.forkTasks = n.children.map((c) => {
                    if (/[:：]$/.test(c.text)) return this.list(c.children);
                    return this.list([c]);
                }).filter((lane) => lane.length > 0);
                if (task.forkTasks.length < 2) this.issue('warning', '并行下面少于两路，没有并行效果', n.no);
                return task;
            }
            case '判断': return this.decide(n, h, task, compatible);
            case '结束': {
                const m = /^(成功|失败)(?:[:：\s]\s*(.*))?$/.exec(title || '成功');
                if (!m) { this.issue('error', '写明结束状态，例如：结束 失败 余额不足'); return null; }
                if (compatible?.description === undefined) delete task.description; else task.description = compatible.description;
                const { terminationReason: _r, ...keep } = compatible?.inputParameters ?? {};
                input({ ...keep, terminationStatus: m[1] === '成功' ? 'COMPLETED' : 'FAILED', ...(m[2] ? { terminationReason: this.value(m[2]) } : {}) });
                return task;
            }
        }
    }

    private decide(n: Line, h: StepHead, task: TaskDef, old?: TaskDef): TaskDef | null {
        if (old?.description === undefined) delete task.description; else task.description = old.description;
        const cases: Record<string, TaskDef[]> = {};
        let fallback: TaskDef[] = [];
        const subject = h.title;
        const line = this.line;
        const single = toExpression(subject, this.scope);
        const cmp = single ? null : COMPARE.exec(subject);
        if (subject === RAW_CONDITION && old) {
            // 保留原有的脚本条件，只改分支里的内容
        } else if (single) {
            task.evaluatorType = 'value-param';
            task.expression = old?.evaluatorType === 'value-param' && old.expression ? old.expression : 'value';
            task.inputParameters = { ...(old?.evaluatorType === 'value-param' ? old.inputParameters : {}), [task.expression]: single };
        } else if (cmp && toExpression(cmp[1], this.scope)) {
            const right = this.value(cmp[3]);
            task.evaluatorType = 'javascript';
            task.inputParameters = { left: toExpression(cmp[1], this.scope), right };
            const op = cmp[2] === '=' ? '==' : cmp[2];
            task.expression = `$.left ${op} $.right ? '是' : '否'`;
        } else {
            this.issue('error', '写明按什么判断，例如：判断 triage.category，或：判断 输入.amount > 1000', line);
            return null;
        }
        for (const c of n.children) {
            this.line = c.no;
            const m = /^(.+?)[:：]$/.exec(c.text);
            if (!m) { this.issue('error', '分支要写成「值:」，再把步骤缩进写在下面；其他情况用「其余:」'); continue; }
            const key = branchKey(m[1]);
            if (key === null) { this.issue('error', `分支「${m[1]}」的引号没有写完整，写成 "值": 或直接写 值:`); continue; }
            if (cmp && subject !== RAW_CONDITION && !['是', '否'].includes(key)) this.issue('error', '比较条件的分支只能是「是:」和「否:」');
            if (key === '其余') fallback = this.list(c.children);
            else if (Object.prototype.hasOwnProperty.call(cases, key)) this.issue('error', `分支「${key}」重复`);
            else cases[key] = this.list(c.children);
        }
        if (!n.children.length) this.issue('error', '判断下面至少要有一个分支', line);
        task.decisionCases = cases;
        if (fallback.length || !old || old.defaultCase) task.defaultCase = fallback; else delete task.defaultCase;
        return task;
    }

    private ai(n: Line, h: StepHead, task: TaskDef): TaskDef | null {
        const req: Record<string, any> = {};
        const old = task.inputParameters ?? {};
        for (const k of ['budget', 'fallback']) if (old[k] !== undefined) req[k] = old[k];
        for (const c of n.children) {
            this.line = c.no;
            const m = /^(目标|要点|材料|得到|必须|转人工|卡片|引用原文)(?:\s+(.*))?$/.exec(c.text);
            const kv = m?.[2] ? /^([^\s=]+)\s*=\s*(.*)$/.exec(m[2]) : null;
            if (!m) this.issue('error', 'AI 步骤下面可以写：目标、要点、材料、得到、必须、转人工、卡片、引用原文');
            else if (m[1] === '引用原文') req.cite = true;
            else if (!m[2]) this.issue('error', `「${m[1]}」后面缺少内容`);
            else if (m[1] === '目标') req.goal = m[2];
            else if (m[1] === '卡片') req.card = m[2];
            else if (m[1] === '要点') (req.rules ??= []).push(m[2]);
            else if (m[1] === '必须') (req.must ??= []).push(m[2]);
            else if (m[1] === '转人工') (req.reviewWhen ??= []).push(m[2]);
            else if (!kv) this.issue('error', `「${m[1]}」要写成「${m[1]} 名称 = ${m[1] === '材料' ? '输入.ticket' : '网络|存储|其他'}」`);
            else if (m[1] === '材料') (req.input ??= {})[kv[1]] = this.value(kv[2]);
            else (req.output ??= {})[kv[1]] = kv[2].trim();
        }
        this.line = n.no;
        if (!req.goal && !req.card && h.title) req.goal = h.title;
        // 借用运行时的声明检查，写错在这里就能看到。材料在运行时才有值，用占位代替
        if (req.card && !BUILTIN_CARDS.some((b) => b.id === String(req.card).split('@')[0])) {
            this.issue('warning', `「${req.card}」不是内置任务卡，请确认服务的 CARDS_FILE 里有它；内置的有 ${BUILTIN_CARDS.map((b) => b.id).join('、')}`);
        } else try {
            resolveTask({ ...req, input: Object.fromEntries(Object.keys(req.input ?? {}).map((k) => [k, '示例'])), fallback: undefined } as AiTaskRequest, BUILTIN_CARDS);
        } catch (e) {
            this.issue('error', e instanceof Error ? e.message.replace('goal：', '目标：').replace('output：', '得到：').replace('input：', '材料：') : String(e));
        }
        task.name = AI_TASK_NAME;
        task.inputParameters = req;
        return task;
    }
}

/**
 * 速写文本 → 流程定义。有问题的行会列在 issues 里，其余部分照常编译，便于边写边看。
 * 传入 base（现有定义）时，按引用名保留速写不管理的配置，如重试策略、超时、可选标记。
 * external：文本之外已存在的步骤，只在核对单个任务时使用。
 */
export function compileSketch(text: string, base?: WorkflowDef | null, external?: ReadonlyMap<string, RefKind>): SketchResult {
    const c = new Compiler(base, external);
    const nodes = toTree(text);
    const def: WorkflowDef = base ? { ...structuredClone(base), tasks: [] } : { name: 'new_workflow', version: 1, schemaVersion: 2, tasks: [] };
    const steps: Line[] = [];
    for (const n of nodes) {
        const wf = /^流程\s+(.*?)(?:\s*@(\S+))?$/.exec(n.text);
        const inputs = /^输入\s+(.+)$/.exec(n.text);
        if (wf) {
            if (wf[2]) def.name = wf[2];
            if (wf[1] && !(base && wf[1] === (base.description ?? base.name))) def.description = wf[1];
        } else if (inputs) {
            const names = inputs[1].split(/[,，、\s]+/).filter(Boolean);
            if (!base || JSON.stringify(names) !== JSON.stringify(inputNames(base))) def.inputParameters = names;
        } else steps.push(n);
    }
    c.register(steps);
    def.tasks = c.list(steps);
    if (!steps.length) c.issue('warning', '还没有步骤。试着写一行：调用 查询主机 GET https://…', 1);
    return { def, issues: c.issues.sort((a, b) => a.line - b.line), lineOf: c.lineOf };
}
