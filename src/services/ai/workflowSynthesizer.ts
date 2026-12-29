/**
 * Workflow Synthesizer & Deep Semantic Verifier
 *
 * Implements the 4-phase progressive workflow generation strategy:
 *   Phase 1 (blueprint):  init_workflow_blueprint   — Define workflow metadata, input/output contracts, timeout & resilience policy
 *   Phase 2 (topology):   scaffold_workflow_topology — Design overall task orchestration topology & control flow (SWITCH/FORK_JOIN/DO_WHILE)
 *   Phase 3 (configure):  configure_workflow_tasks   — Enrich individual tasks with detailed parameters, HTTP/SubWorkflow configs & data-flow wiring
 *   Phase 4 (verify):     commit_workflow_proposal   — Holistic semantic, control-flow, and data-flow verification before committing proposal
 */

import { validateWorkflow } from '../../utils/validator';
import { getConductorTarget, isEvaluatorSupported } from '../../utils/conductorTarget';
import type { WorkflowDef, TaskDef } from '../../types/conductor';
import type { ValidationItem } from '../../types/workflow';

export type SynthesisPhase = 'idle' | 'blueprint' | 'topology' | 'configure' | 'verify' | 'completed';

export interface BlueprintArgs {
    name: string;
    description?: string;
    version?: number;
    ownerEmail?: string;
    timeoutPolicy?: 'TIME_OUT_WF' | 'ALERT_ONLY';
    timeoutSeconds?: number;
    failureWorkflow?: string;
    inputParameters?: string[];
    outputParameters?: Record<string, any>;
}

export interface TopologyArgs {
    tasks: TaskDef[];
}

export interface TaskConfigurationItem {
    /** Target taskReferenceName */
    ref: string;
    name?: string;
    description?: string;
    inputParameters?: Record<string, any>;
    httpRequest?: Record<string, any>;
    subWorkflowParam?: {
        name: string;
        version?: number;
        taskToDomain?: Record<string, string>;
    };
    timeoutSeconds?: number;
    retryCount?: number;
    retryLogic?: 'FIXED' | 'EXPONENTIAL_BACKOFF' | 'LINEAR_BACKOFF';
    retryDelaySeconds?: number;
    optional?: boolean;
    caseValueParam?: string;
    caseExpression?: string;
    loopCondition?: string;
    joinOn?: string[];
    dynamicForkTasksParam?: string;
    dynamicForkTasksInputParamName?: string;
}

export interface ConfigureTasksArgs {
    configurations: TaskConfigurationItem[];
    outputParameters?: Record<string, any>;
    inputParameters?: string[];
}

export interface VerificationSummary {
    isValid: boolean;
    totalTasks: number;
    configuredTasks: number;
    dataFlowLinks: number;
    autoFixed: string[];
    errors: ValidationItem[];
    warnings: ValidationItem[];
}

// ─── Recursive Task Helpers ──────────────────────────────────────────────────

/**
 * Collects all tasks in execution order (pre-order traversal of top-level and nested tasks).
 */
export function collectAllTasksInOrder(tasks: TaskDef[] = []): TaskDef[] {
    const result: TaskDef[] = [];
    const walk = (list: TaskDef[]) => {
        for (const t of list) {
            if (!t) continue;
            result.push(t);
            if (t.decisionCases && typeof t.decisionCases === 'object') {
                for (const branch of Object.values(t.decisionCases)) {
                    if (Array.isArray(branch)) walk(branch);
                }
            }
            if (Array.isArray(t.defaultCase)) {
                walk(t.defaultCase);
            }
            if (Array.isArray(t.forkTasks)) {
                for (const branch of t.forkTasks) {
                    if (Array.isArray(branch)) walk(branch);
                }
            }
            if (Array.isArray(t.loopOver)) {
                walk(t.loopOver);
            }
        }
    };
    walk(tasks);
    return result;
}

/**
 * 规范化选项（均为可选，保持本模块为纯函数：数据由调用方注入，不读取任何 store）。
 */
export interface NormalizeOptions {
    /**
     * 查询工作流库中某个名称的当前最新版本。提供后，新建的 SUB_WORKFLOW 若没有
     * `subWorkflowParam.version`，会固定为库当前版本；已有版本号一律不改。
     */
    resolveLatestVersion?: (name: string) => number | undefined;
    /**
     * 画布上已存在的任务引用名。这些任务不会被自动补版本——
     * 未固定版本的旧步骤保持原语义，避免 AI 改动其它内容时顺带改变它们。
     */
    existingRefs?: ReadonlySet<string>;
}

/**
 * SUB_WORKFLOW 引用规范化（normalizeTaskDef 与 pinSubWorkflowVersions 共用）：
 * - `workflowName` / `inputParameters.workflowName` 写法规范化为 `subWorkflowParam.name`
 * - 新建且未记录版本的子流程固定为流程库当前版本；已有版本号、画布上已存在的任务一律不改
 */
function normalizeSubWorkflowRef(task: TaskDef, autoFixed: string[], options: NormalizeOptions): TaskDef {
    const t: any = { ...task };
    const resolve = options.resolveLatestVersion;
    // 画布上已有的步骤不自动补版本（版本号一旦记录就不被自动改变，未记录的也不被悄悄固定）
    const isNewTask = !options.existingRefs?.has(t.taskReferenceName);
    if (!t.subWorkflowParam?.name) {
        const fallbackName = t.workflowName || t.inputParameters?.workflowName || t.inputParameters?.subWorkflowName;
        if (fallbackName) {
            let version = t.subWorkflowParam?.version;
            if (version === undefined) {
                const latest = isNewTask ? resolve?.(fallbackName) : undefined;
                if (latest !== undefined) {
                    version = latest;
                    autoFixed.push(`将子工作流任务「${t.taskReferenceName}」固定为流程库当前版本 v${latest}`);
                } else {
                    version = t.version ?? 1;
                    if (resolve && isNewTask) {
                        autoFixed.push(`子工作流「${fallbackName}」不在流程库目录中，版本未能固定（暂用 v${version}），请确认该版本是否存在`);
                    }
                }
            }
            t.subWorkflowParam = {
                name: fallbackName,
                version,
                ...(t.subWorkflowParam ?? {}),
            };
            autoFixed.push(`将子工作流任务「${t.taskReferenceName}」的流程名规范化至 subWorkflowParam.name`);
        }
    } else if (resolve && isNewTask && t.subWorkflowParam.version === undefined) {
        const latest = resolve(t.subWorkflowParam.name);
        if (latest !== undefined) {
            t.subWorkflowParam = { ...t.subWorkflowParam, version: latest };
            autoFixed.push(`将子工作流任务「${t.taskReferenceName}」固定为流程库当前版本 v${latest}`);
        } else {
            autoFixed.push(`子工作流「${t.subWorkflowParam.name}」不在流程库目录中，版本未能固定，请确认其是否存在`);
        }
    }
    return t;
}

/**
 * Normalizes a single task's structure to prevent common LLM schema mismatches:
 * - Ensures `name` and `taskReferenceName` and `type` exist
 * - Normalizes `HTTP` task `httpRequest` / `inputParameters.uri` into `inputParameters.http_request`
 * - Normalizes `SUB_WORKFLOW` `workflowName` into `subWorkflowParam.name`
 * - Normalizes `TERMINATE` `terminationStatus` into `inputParameters.terminationStatus`
 */
export function normalizeTaskDef(task: TaskDef, autoFixed: string[] = [], options: NormalizeOptions = {}): TaskDef {
    const t: any = { ...task };
    const ref = t.taskReferenceName || t.name || 'unnamed_task';
    if (!t.taskReferenceName) {
        t.taskReferenceName = String(ref).replace(/[^a-zA-Z0-9_]/g, '_');
        autoFixed.push(`为任务「${t.name || ref}」自动生成引用名 ${t.taskReferenceName}`);
    }
    if (!t.name) {
        t.name = t.taskReferenceName;
    }
    if (!t.type) {
        t.type = 'SIMPLE';
    }

    // Normalize HTTP task config: LLMs often place `httpRequest` at top-level or `uri`/`method` directly in `inputParameters`
    if (t.type === 'HTTP') {
        const inputParams = { ...(t.inputParameters ?? {}) };
        if (!inputParams.http_request) {
            if (t.httpRequest && typeof t.httpRequest === 'object') {
                inputParams.http_request = {
                    method: 'GET',
                    ...t.httpRequest,
                };
                autoFixed.push(`将 HTTP 任务「${t.taskReferenceName}」的 httpRequest 规范化至 inputParameters.http_request`);
            } else if (inputParams.uri || inputParams.url) {
                const { uri, url, method, headers, body, ...rest } = inputParams;
                inputParams.http_request = {
                    uri: uri || url,
                    method: method || 'GET',
                    ...(headers ? { headers } : {}),
                    ...(body !== undefined ? { body } : {}),
                };
                for (const k of ['uri', 'url', 'method', 'headers', 'body']) {
                    delete rest[k];
                }
                Object.assign(inputParams, rest);
                autoFixed.push(`将 HTTP 任务「${t.taskReferenceName}」的请求参数规范化至 inputParameters.http_request`);
            }
        } else if (!inputParams.http_request.method) {
            inputParams.http_request = {
                ...inputParams.http_request,
                method: 'GET',
            };
        }
        t.inputParameters = inputParams;
    }

    // E26：EVENT 必须有 sink（Conductor 注册时校验）；模型常把它写进 inputParameters 或漏掉
    if (t.type === 'EVENT' && !t.sink) {
        const fromInput = t.inputParameters?.sink;
        t.sink = typeof fromInput === 'string' && fromInput.trim() ? fromInput : 'conductor';
        if (fromInput !== undefined) {
            t.inputParameters = { ...t.inputParameters };
            delete t.inputParameters.sink;
        }
        autoFixed.push(`为事件任务「${t.taskReferenceName}」设置 sink：${t.sink}`);
    }

    // E29：目标引擎没有注册 graaljs（OSS 3.21）时迁移为 javascript（两者都按 JS 执行脚本）
    const migrateGraal = (where: string) => autoFixed.push(`把「${t.taskReferenceName}」的${where}从 graaljs 改为 javascript（${getConductorTarget().label} 没有注册 graaljs）`);
    if (t.type === 'INLINE' && t.inputParameters?.evaluatorType === 'graaljs' && !isEvaluatorSupported('graaljs') && isEvaluatorSupported('javascript')) {
        t.inputParameters = { ...t.inputParameters, evaluatorType: 'javascript' };
        migrateGraal('脚本引擎');
    }
    if (t.type === 'SWITCH' && t.evaluatorType === 'graaljs' && !isEvaluatorSupported('graaljs') && isEvaluatorSupported('javascript')) {
        t.evaluatorType = 'javascript';
        migrateGraal('评估模式');
    }

    // E26：INLINE 只读 inputParameters.expression；scriptExpression 是 LAMBDA 的字段
    if (t.type === 'INLINE' && t.inputParameters && !t.inputParameters.expression && t.inputParameters.scriptExpression) {
        const { scriptExpression, ...rest } = t.inputParameters;
        t.inputParameters = { ...rest, expression: scriptExpression };
        autoFixed.push(`把脚本任务「${t.taskReferenceName}」的 scriptExpression 移到 expression`);
    }

    // Normalize SUB_WORKFLOW task config
    if (t.type === 'SUB_WORKFLOW') {
        Object.assign(t, normalizeSubWorkflowRef(t, autoFixed, options));
    }

    // Normalize TERMINATE task config
    if (t.type === 'TERMINATE') {
        const inputParams = { ...(t.inputParameters ?? {}) };
        if (!inputParams.terminationStatus) {
            inputParams.terminationStatus = t.terminationStatus || 'COMPLETED';
            t.inputParameters = inputParams;
        }
    }

    // Normalize SWITCH / DECISION task config
    if (t.type === 'SWITCH' || t.type === 'DECISION') {
        if (!t.decisionCases || typeof t.decisionCases !== 'object') {
            t.decisionCases = { default_branch: [] };
        }
        const newCases: Record<string, TaskDef[]> = {};
        for (const [k, branch] of Object.entries(t.decisionCases)) {
            newCases[k] = Array.isArray(branch) ? branch.map(b => normalizeTaskDef(b, autoFixed, options)) : [];
        }
        t.decisionCases = newCases;
        if (Array.isArray(t.defaultCase)) {
            t.defaultCase = t.defaultCase.map((b: TaskDef) => normalizeTaskDef(b, autoFixed, options));
        }
        if (!t.caseValueParam && !t.caseExpression && !t.expression) {
            const paramKey = t.inputParameters ? Object.keys(t.inputParameters)[0] : undefined;
            t.caseValueParam = paramKey || 'switchCaseValue';
            if (!t.inputParameters || Object.keys(t.inputParameters).length === 0) {
                t.inputParameters = { [t.caseValueParam]: `\${workflow.input.${t.caseValueParam}}` };
            }
        }
        // E25：Conductor 的 SWITCH 只读 evaluatorType + expression；把 DECISION 写法迁移过去，否则保存会被拒
        if (t.type === 'SWITCH') {
            if (!t.expression) {
                if (t.caseExpression) {
                    t.evaluatorType = t.evaluatorType && t.evaluatorType !== 'value-param' ? t.evaluatorType : 'javascript';
                    t.expression = t.caseExpression;
                } else if (t.caseValueParam) {
                    t.evaluatorType = 'value-param';
                    t.expression = t.caseValueParam;
                }
                if (t.expression) autoFixed.push(`把条件分支「${t.taskReferenceName}」的判断依据写入 evaluatorType + expression（Conductor 的 SWITCH 不读 caseValueParam / caseExpression）`);
            }
            if (!t.evaluatorType) t.evaluatorType = 'value-param';
            delete t.caseValueParam;
            delete t.caseExpression;
        }
    }

    // Normalize FORK_JOIN branches recursively
    if (t.type === 'FORK_JOIN' && Array.isArray(t.forkTasks)) {
        t.forkTasks = t.forkTasks.map((branch: TaskDef[]) =>
            Array.isArray(branch) ? branch.map(b => normalizeTaskDef(b, autoFixed, options)) : []
        );
    }

    // Normalize DO_WHILE loopOver recursively
    if (t.type === 'DO_WHILE' && Array.isArray(t.loopOver)) {
        t.loopOver = t.loopOver.map((b: TaskDef) => normalizeTaskDef(b, autoFixed, options));
        if (!t.loopCondition) {
            t.loopCondition = `if ($.${t.taskReferenceName}['iteration'] < 3) { true; } else { false; }`;
            autoFixed.push(`为循环任务「${t.taskReferenceName}」补充默认退出条件 loopCondition`);
        }
    }

    return t as TaskDef;
}

/**
 * Normalizes a task list, ensuring every FORK_JOIN has a paired JOIN with complete `joinOn` references.
 */
function normalizeTaskList(tasks: TaskDef[], autoFixed: string[], options: NormalizeOptions = {}): TaskDef[] {
    const normalized: TaskDef[] = [];

    for (let i = 0; i < tasks.length; i++) {
        const current = normalizeTaskDef(tasks[i], autoFixed, options);

        // Recursively normalize nested branch lists so nested FORK_JOINs also get paired
        if (current.decisionCases) {
            const updatedCases: Record<string, TaskDef[]> = {};
            for (const [k, branch] of Object.entries(current.decisionCases)) {
                updatedCases[k] = normalizeTaskList(branch, autoFixed, options);
            }
            current.decisionCases = updatedCases;
        }
        if (current.defaultCase) {
            current.defaultCase = normalizeTaskList(current.defaultCase, autoFixed, options);
        }
        if (current.forkTasks) {
            current.forkTasks = current.forkTasks.map(branch => normalizeTaskList(branch, autoFixed, options));
        }
        if (current.loopOver) {
            current.loopOver = normalizeTaskList(current.loopOver, autoFixed, options);
        }

        normalized.push(current);

        // Ensure FORK_JOIN is followed by a JOIN task with accurate joinOn
        if (current.type === 'FORK_JOIN' && Array.isArray(current.forkTasks)) {
            const expectedJoinRefs = current.forkTasks
                .filter(branch => Array.isArray(branch) && branch.length > 0)
                .map(branch => branch[branch.length - 1].taskReferenceName);

            const nextTask = tasks[i + 1];
            if (nextTask && (nextTask.type === 'JOIN' || nextTask.type === 'EXCLUSIVE_JOIN')) {
                const existingJoinOn = Array.isArray(nextTask.joinOn) ? nextTask.joinOn : [];
                if (existingJoinOn.length === 0 && expectedJoinRefs.length > 0) {
                    tasks[i + 1] = { ...nextTask, joinOn: expectedJoinRefs };
                    autoFixed.push(`为汇合节点「${nextTask.taskReferenceName}」自动补全 joinOn: [${expectedJoinRefs.join(', ')}]`);
                }
            } else if (expectedJoinRefs.length > 0) {
                const joinRef = `${current.taskReferenceName}_join`;
                normalized.push({
                    name: joinRef,
                    taskReferenceName: joinRef,
                    type: 'JOIN',
                    joinOn: expectedJoinRefs,
                } as TaskDef);
                autoFixed.push(`为并行节点「${current.taskReferenceName}」自动补充配对的 JOIN 节点「${joinRef}」`);
            }
        }
    }

    return normalized;
}

/**
 * Extracts all `${...}` expressions from an arbitrary JSON value.
 */
export function extractExpressions(value: any): string[] {
    const found: string[] = [];
    const re = /\$\{([^}]+)\}/g;

    const visit = (val: any) => {
        if (typeof val === 'string') {
            let match: RegExpExecArray | null;
            re.lastIndex = 0;
            while ((match = re.exec(val)) !== null) {
                found.push(match[1].trim());
            }
        } else if (Array.isArray(val)) {
            val.forEach(visit);
        } else if (val && typeof val === 'object') {
            Object.values(val).forEach(visit);
        }
    };

    visit(value);
    return found;
}

/**
 * Normalizes an entire WorkflowDef:
 * - Ensures `version: 1`, `schemaVersion: 2`, `timeoutPolicy`
 * - Normalizes all tasks and FORK_JOIN <-> JOIN pairings
 * - Auto-collects `${workflow.input.xxx}` into `workflow.inputParameters` if missing
 */
export function normalizeWorkflowDef(def: WorkflowDef, options: NormalizeOptions = {}): { workflow: WorkflowDef; autoFixed: string[] } {
    const autoFixed: string[] = [];
    const tasks = normalizeTaskList(def.tasks ?? [], autoFixed, options);

    // Collect referenced workflow.input.* parameters across all tasks & outputParameters
    const rawInputs = Array.isArray(def.inputParameters) ? def.inputParameters : [];
    const existingInputs = new Set<string>(
        rawInputs.map(p => (typeof p === 'string' ? p : p.name)).filter(Boolean),
    );
    // v1.4.0：`_cmaster` 由治理服务写入，不能声明为输入参数（X1）；AI 误加时直接去掉并说明
    if (existingInputs.delete('_cmaster')) {
        autoFixed.push('去掉了输入参数 _cmaster：操作用户由治理服务在启动时写入，流程直接读取 ${workflow.input._cmaster.caller.userId}');
    }
    const allTasks = collectAllTasksInOrder(tasks);
    for (const t of allTasks) {
        const exprs = extractExpressions(t.inputParameters);
        for (const expr of exprs) {
            if (expr.startsWith('workflow.input.')) {
                const topKey = expr.slice('workflow.input.'.length).split('.')[0];
                if (topKey && topKey !== '_cmaster' && !existingInputs.has(topKey)) {
                    existingInputs.add(topKey);
                }
            }
        }
    }

    const workflow: WorkflowDef = {
        ...def,
        name: def.name || 'untitled_workflow',
        version: def.version ?? 1,
        schemaVersion: def.schemaVersion ?? 2,
        timeoutPolicy: def.timeoutPolicy ?? 'ALERT_ONLY',
        tasks,
        inputParameters: Array.from(existingInputs),
    };

    return { workflow, autoFixed };
}

/**
 * 只做 SUB_WORKFLOW 引用的轻量规范化（供 replace_workflow / patch_workflow 使用，
 * 这两条路径不经过完整的 normalizeWorkflowDef）：
 * - `workflowName` 写法规范化为 `subWorkflowParam.name`（否则 Conductor 拒收）
 * - 为新建的、未记录版本的子工作流任务填入流程库当前版本。已有版本号、画布上已存在的任务一律不改。
 */
export function pinSubWorkflowVersions(
    def: WorkflowDef,
    options: NormalizeOptions,
): { workflow: WorkflowDef; autoFixed: string[] } {
    const autoFixed: string[] = [];

    const walk = (tasks: TaskDef[]): TaskDef[] =>
        tasks.map(task => {
            let t: TaskDef = task;
            if (t.type === 'SUB_WORKFLOW') {
                t = normalizeSubWorkflowRef(t, autoFixed, options);
            }
            if (t.decisionCases) {
                const cases: Record<string, TaskDef[]> = {};
                for (const [k, branch] of Object.entries(t.decisionCases)) cases[k] = walk(branch);
                t = { ...t, decisionCases: cases };
            }
            if (t.defaultCase) t = { ...t, defaultCase: walk(t.defaultCase) };
            if (t.forkTasks) t = { ...t, forkTasks: t.forkTasks.map(walk) };
            if (t.loopOver) t = { ...t, loopOver: walk(t.loopOver) };
            return t;
        });

    return { workflow: { ...def, tasks: walk(def.tasks ?? []) }, autoFixed };
}

// ─── Progressive Phase Executors ─────────────────────────────────────────────

/**
 * Phase 1: Initializes the workflow blueprint (metadata + input/output contract).
 */
export function applyBlueprint(currentDraft: WorkflowDef | null, args: BlueprintArgs): WorkflowDef {
    return {
        name: args.name || currentDraft?.name || 'new_workflow',
        description: args.description ?? currentDraft?.description ?? '',
        version: args.version ?? currentDraft?.version ?? 1,
        schemaVersion: 2,
        ownerEmail: args.ownerEmail ?? currentDraft?.ownerEmail,
        timeoutPolicy: args.timeoutPolicy ?? currentDraft?.timeoutPolicy ?? 'ALERT_ONLY',
        timeoutSeconds: args.timeoutSeconds ?? currentDraft?.timeoutSeconds ?? 3600,
        failureWorkflow: args.failureWorkflow ?? currentDraft?.failureWorkflow,
        inputParameters: args.inputParameters ?? currentDraft?.inputParameters ?? [],
        outputParameters: args.outputParameters ?? currentDraft?.outputParameters ?? {},
        tasks: currentDraft?.tasks ?? [],
    };
}

/**
 * Phase 2: Scaffolds the task orchestration topology on top of the blueprint.
 */
export function applyTopologyScaffold(currentDraft: WorkflowDef | null, args: TopologyArgs, options: NormalizeOptions = {}): {
    workflow: WorkflowDef;
    autoFixed: string[];
} {
    const base: WorkflowDef = currentDraft ?? {
        name: 'new_workflow',
        version: 1,
        schemaVersion: 2,
        tasks: [],
    };
    return normalizeWorkflowDef({
        ...base,
        tasks: args.tasks ?? [],
    }, options);
}

/**
 * Phase 3: Enriches individual tasks in the working draft with detailed configurations.
 */
export function applyTaskConfigurations(
    currentDraft: WorkflowDef,
    args: ConfigureTasksArgs,
    options: NormalizeOptions = {},
): {
    workflow: WorkflowDef;
    configuredRefs: string[];
    missingRefs: string[];
    autoFixed: string[];
} {
    const configMap = new Map<string, TaskConfigurationItem>();
    for (const item of args.configurations ?? []) {
        const targetRef = item?.ref || (item as any)?.taskReferenceName;
        if (targetRef) configMap.set(targetRef, { ...item, ref: targetRef });
    }

    const configuredRefs: string[] = [];
    const autoFixed: string[] = [];

    const enrichRecursive = (tasks: TaskDef[]): TaskDef[] => {
        return tasks.map(task => {
            let updated: TaskDef = { ...task };
            const cfg = configMap.get(task.taskReferenceName);

            if (cfg) {
                configuredRefs.push(task.taskReferenceName);
                if (cfg.name !== undefined) updated.name = cfg.name;
                if (cfg.description !== undefined) updated.description = cfg.description;
                if (cfg.inputParameters !== undefined) {
                    updated.inputParameters = {
                        ...(updated.inputParameters ?? {}),
                        ...cfg.inputParameters,
                    };
                }
                if (cfg.httpRequest !== undefined) {
                    (updated as any).httpRequest = cfg.httpRequest;
                }
                if (cfg.subWorkflowParam !== undefined) {
                    updated.subWorkflowParam = {
                        ...(updated.subWorkflowParam ?? { name: '' }),
                        ...cfg.subWorkflowParam,
                    };
                }
                if (cfg.timeoutSeconds !== undefined) updated.timeoutSeconds = cfg.timeoutSeconds;
                if (cfg.retryCount !== undefined) updated.retryCount = cfg.retryCount;
                if (cfg.retryLogic !== undefined) updated.retryLogic = cfg.retryLogic;
                if (cfg.retryDelaySeconds !== undefined) updated.retryDelaySeconds = cfg.retryDelaySeconds;
                if (cfg.optional !== undefined) updated.optional = cfg.optional;
                if (cfg.caseValueParam !== undefined) updated.caseValueParam = cfg.caseValueParam;
                if (cfg.caseExpression !== undefined) updated.caseExpression = cfg.caseExpression;
                if (cfg.loopCondition !== undefined) updated.loopCondition = cfg.loopCondition;
                if (cfg.joinOn !== undefined) updated.joinOn = cfg.joinOn;
                if (cfg.dynamicForkTasksParam !== undefined) updated.dynamicForkTasksParam = cfg.dynamicForkTasksParam;
                if (cfg.dynamicForkTasksInputParamName !== undefined) {
                    updated.dynamicForkTasksInputParamName = cfg.dynamicForkTasksInputParamName;
                }
                updated = normalizeTaskDef(updated, autoFixed, options);
            }

            if (updated.decisionCases) {
                const newCases: Record<string, TaskDef[]> = {};
                for (const [k, branch] of Object.entries(updated.decisionCases)) {
                    newCases[k] = enrichRecursive(branch);
                }
                updated.decisionCases = newCases;
            }
            if (updated.defaultCase) {
                updated.defaultCase = enrichRecursive(updated.defaultCase);
            }
            if (updated.forkTasks) {
                updated.forkTasks = updated.forkTasks.map(branch => enrichRecursive(branch));
            }
            if (updated.loopOver) {
                updated.loopOver = enrichRecursive(updated.loopOver);
            }

            return updated;
        });
    };

    const enrichedTasks = enrichRecursive(currentDraft.tasks ?? []);
    const missingRefs = Array.from(configMap.keys()).filter(r => !configuredRefs.includes(r));

    const currentInputNames = (currentDraft.inputParameters ?? []).map(p =>
        typeof p === 'string' ? p : p.name,
    );
    const mergedDraft: WorkflowDef = {
        ...currentDraft,
        tasks: enrichedTasks,
        ...(args.outputParameters
            ? { outputParameters: { ...(currentDraft.outputParameters ?? {}), ...args.outputParameters } }
            : {}),
        ...(args.inputParameters
            ? { inputParameters: Array.from(new Set([...currentInputNames, ...args.inputParameters])) }
            : {}),
    };

    const normalized = normalizeWorkflowDef(mergedDraft);
    return {
        workflow: normalized.workflow,
        configuredRefs,
        missingRefs,
        autoFixed: [...autoFixed, ...normalized.autoFixed],
    };
}

// ─── Phase 4: Deep Semantic & Data-Flow Verification ─────────────────────────

/**
 * Performs comprehensive verification of a workflow definition:
 * 1. Built-in structural & task-type rules (`validateWorkflow`)
 * 2. Data-flow reference integrity (`${taskRef.output.*}` must reference an existing upstream task)
 * 3. Control-flow completeness (FORK_JOIN <-> JOIN joinOn validity, non-empty branches)
 * 4. Task configuration completeness metrics
 */
export function verifyWorkflowSemantics(
    def: WorkflowDef,
    autoFixedPrior: string[] = [],
    options?: { ruleEngine?: import('./ruleEngine').RuleEngine },
): VerificationSummary {
    const baseValidation = validateWorkflow(def, { ruleEngine: options?.ruleEngine });
    const errors: ValidationItem[] = [...baseValidation.errors];
    const warnings: ValidationItem[] = [...baseValidation.warnings];

    const allTasks = collectAllTasksInOrder(def.tasks ?? []);
    const allRefs = new Set(allTasks.map(t => t.taskReferenceName));
    const seenUpstreamRefs = new Set<string>();

    let configuredTasks = 0;
    let dataFlowLinks = 0;

    for (const task of allTasks) {
        const ref = task.taskReferenceName;

        // Check if task has meaningful configuration
        const hasInput = task.inputParameters && Object.keys(task.inputParameters).length > 0;
        const isControl =
            task.type === 'JOIN' ||
            task.type === 'EXCLUSIVE_JOIN' ||
            task.type === 'FORK_JOIN' ||
            task.type === 'SWITCH' ||
            task.type === 'DECISION' ||
            task.type === 'DO_WHILE' ||
            task.type === 'SUB_WORKFLOW';
        if (hasInput || isControl || task.timeoutSeconds || task.retryCount !== undefined) {
            configuredTasks++;
        }

        // Check data-flow expressions in inputParameters
        const exprs = extractExpressions(task.inputParameters);
        for (const expr of exprs) {
            dataFlowLinks++;
            if (expr.startsWith('workflow.input.') || expr.startsWith('workflow.')) {
                continue;
            }
            const refPart = expr.split('.')[0];
            if (!refPart) continue;

            if (!allRefs.has(refPart)) {
                errors.push({
                    type: 'TASK',
                    ref,
                    message: `任务「${ref}」的参数引用了不存在的任务 "${refPart}"（表达式: \${${expr}}）`,
                });
            } else if (refPart === ref) {
                errors.push({
                    type: 'TASK',
                    ref,
                    message: `任务「${ref}」的参数不能自引用自身输出（表达式: \${${expr}}）`,
                });
            } else if (!seenUpstreamRefs.has(refPart)) {
                errors.push({
                    type: 'TASK',
                    ref,
                    message: `任务「${ref}」引用了下游尚未执行的任务 "${refPart}"（表达式: \${${expr}}）`,
                });
            }
        }

        // Check JOIN joinOn references
        if ((task.type === 'JOIN' || task.type === 'EXCLUSIVE_JOIN') && Array.isArray(task.joinOn)) {
            if (task.joinOn.length === 0) {
                warnings.push({
                    type: 'TASK',
                    ref,
                    message: `汇合节点「${ref}」未配置 joinOn 等待列表`,
                });
            }
            for (const joinRef of task.joinOn) {
                if (!allRefs.has(joinRef)) {
                    errors.push({
                        type: 'TASK',
                        ref,
                        message: `汇合节点「${ref}」的 joinOn 引用了不存在的任务 "${joinRef}"`,
                    });
                }
            }
        }

        seenUpstreamRefs.add(ref);
    }

    // A20：JOIN 等待了某条分支里的任务、却没等这条分支的末尾任务时，JOIN 会在分支跑完之前继续
    const checkForkJoinTails = (tasks: TaskDef[] | undefined) => {
        const list = tasks ?? [];
        list.forEach((t, i) => {
            if (!t) return;
            const next = list[i + 1];
            if (t.type === 'FORK_JOIN' && next && next.type === 'JOIN' && Array.isArray(next.joinOn)) {
                const waited = new Set(next.joinOn);
                (t.forkTasks ?? []).forEach((branch, idx) => {
                    if (!Array.isArray(branch) || branch.length === 0) return;
                    const last = branch[branch.length - 1]?.taskReferenceName;
                    const waitsOnBranch = branch.some(b => waited.has(b?.taskReferenceName));
                    if (waitsOnBranch && last && !waited.has(last)) {
                        warnings.push({
                            type: 'TASK',
                            ref: next.taskReferenceName,
                            message: `汇合节点「${next.taskReferenceName}」等待了第 ${idx + 1} 条分支里的任务，但没有等待它的末尾任务「${last}」：JOIN 会在这条分支跑完之前继续。要等整条分支，把 joinOn 里该分支的项改成「${last}」`,
                        });
                    }
                });
            }
            if (t.decisionCases) Object.values(t.decisionCases).forEach(b => checkForkJoinTails(b));
            if (t.defaultCase) checkForkJoinTails(t.defaultCase);
            if (t.forkTasks) t.forkTasks.forEach(b => checkForkJoinTails(b));
            if (t.loopOver) checkForkJoinTails(t.loopOver);
        });
    };
    checkForkJoinTails(def.tasks);

    // Check workflow-level outputParameters references
    if (def.outputParameters) {
        const outExprs = extractExpressions(def.outputParameters);
        for (const expr of outExprs) {
            dataFlowLinks++;
            if (expr.startsWith('workflow.')) continue;
            const refPart = expr.split('.')[0];
            if (refPart && !allRefs.has(refPart)) {
                errors.push({
                    type: 'GLOBAL',
                    ref: 'GLOBAL',
                    message: `工作流 outputParameters 引用了不存在的任务 "${refPart}"（表达式: \${${expr}}）`,
                });
            }
        }
    }

    return {
        isValid: errors.length === 0,
        totalTasks: allTasks.length,
        configuredTasks,
        dataFlowLinks,
        autoFixed: autoFixedPrior,
        errors,
        warnings,
    };
}
