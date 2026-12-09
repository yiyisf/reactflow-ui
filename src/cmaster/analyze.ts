import type { TaskDef, WorkflowDef } from '../types/conductor';
import { CMASTER_RESERVED_INPUT } from './types';

/**
 * `_cmaster` 用法的静态分析结果。
 * 供校验规则（保留字段、子流程未传）、「登记为 AI 能力」的条件自查（设计 6.3）与沙箱注入使用。
 */
export interface CmasterUsage {
    /** 有任务引用了 `${workflow.input._cmaster…}` */
    readsCmaster: boolean;
    /** 有任务读取了操作用户（`_cmaster.caller…`，或把整个 `_cmaster` 交给子流程以外的任务） */
    readsCaller: boolean;
    /** 流程把 `_cmaster` 声明成了输入参数（inputParameters、inputTemplate 或 inputSchema） */
    declaresReservedInput: boolean;
    /** 没有把 `_cmaster` 传下去的 `SUB_WORKFLOW` 任务引用名 */
    subWorkflowsMissingCmaster: string[];
    /** 在条件判断里用到了 `_cmaster.untrusted` 的任务引用名（平台自报的信息不能用于判断） */
    untrustedInConditions: string[];
}

/** `${workflow.input._cmaster}` 或 `${workflow.input._cmaster.xxx}` 里的路径，例如 `_cmaster.caller.userId` */
const REF_RE = /\$\{\s*workflow\.input\.(_cmaster(?:\.[A-Za-z0-9_]+)*)\s*\}/g;

function refsIn(value: unknown): string[] {
    let text: string;
    try {
        text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    } catch {
        return [];
    }
    const out: string[] = [];
    for (const m of text.matchAll(REF_RE)) out.push(m[1]);
    return out;
}

/** 任务自身的字段（不含嵌套的子任务列表），用于查找引用 */
function ownFields(task: TaskDef): Record<string, unknown> {
    const { decisionCases: _d, defaultCase: _dc, forkTasks: _f, loopOver: _l, ...rest } = task;
    return rest as Record<string, unknown>;
}

const CONDITION_TYPES = new Set(['SWITCH', 'DECISION', 'DO_WHILE']);

function walk(tasks: TaskDef[] | undefined, visit: (t: TaskDef) => void): void {
    for (const t of tasks ?? []) {
        if (!t || typeof t !== 'object') continue;
        visit(t);
        if (t.decisionCases && typeof t.decisionCases === 'object') {
            for (const branch of Object.values(t.decisionCases)) if (Array.isArray(branch)) walk(branch, visit);
        }
        if (Array.isArray(t.defaultCase)) walk(t.defaultCase, visit);
        if (Array.isArray(t.forkTasks)) for (const b of t.forkTasks) if (Array.isArray(b)) walk(b, visit);
        if (Array.isArray(t.loopOver)) walk(t.loopOver, visit);
    }
}

function declaresReserved(def: Pick<WorkflowDef, 'inputParameters' | 'inputTemplate' | 'inputSchema'>): boolean {
    const params = (def.inputParameters as unknown) ?? [];
    if (Array.isArray(params)) {
        for (const p of params) {
            const name = typeof p === 'string' ? p : (p as { name?: unknown })?.name;
            if (name === CMASTER_RESERVED_INPUT) return true;
        }
    }
    const tpl = def.inputTemplate as Record<string, unknown> | undefined;
    if (tpl && typeof tpl === 'object' && Object.prototype.hasOwnProperty.call(tpl, CMASTER_RESERVED_INPUT)) return true;
    const props = (def.inputSchema as { data?: { properties?: Record<string, unknown> } } | undefined)?.data?.properties;
    if (props && typeof props === 'object' && Object.prototype.hasOwnProperty.call(props, CMASTER_RESERVED_INPUT)) return true;
    return false;
}

/** 子流程任务是否把 `_cmaster` 传了下去：inputParameters 里有 `_cmaster`，且值引用了 `workflow.input._cmaster` */
function passesCmaster(task: TaskDef): boolean {
    const v = task.inputParameters?.[CMASTER_RESERVED_INPUT];
    return refsIn(v).some((p) => p === CMASTER_RESERVED_INPUT);
}

export function analyzeCmasterUsage(
    def: Pick<WorkflowDef, 'tasks' | 'inputParameters' | 'inputTemplate' | 'inputSchema'> | null | undefined,
): CmasterUsage {
    const usage: CmasterUsage = {
        readsCmaster: false,
        readsCaller: false,
        declaresReservedInput: false,
        subWorkflowsMissingCmaster: [],
        untrustedInConditions: [],
    };
    if (!def) return usage;
    usage.declaresReservedInput = declaresReserved(def);

    walk(def.tasks, (task) => {
        const isSub = task.type === 'SUB_WORKFLOW';
        const fields = ownFields(task);
        const refs = refsIn(fields);
        if (refs.length > 0) usage.readsCmaster = true;

        for (const r of refs) {
            if (r.startsWith(`${CMASTER_RESERVED_INPUT}.caller`)) usage.readsCaller = true;
            // 把整个 _cmaster 交给普通任务（如 INLINE 脚本里再读 caller）也算读取操作用户
            if (r === CMASTER_RESERVED_INPUT && !isSub) usage.readsCaller = true;
        }

        if (isSub && !passesCmaster(task)) usage.subWorkflowsMissingCmaster.push(task.taskReferenceName);

        if (CONDITION_TYPES.has(task.type) && refs.some((r) => r.startsWith(`${CMASTER_RESERVED_INPUT}.untrusted`))) {
            usage.untrustedInConditions.push(task.taskReferenceName);
        }
    });
    return usage;
}
