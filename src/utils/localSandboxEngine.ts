import type {
  WorkflowDef,
  TaskDef as WorkflowTask,
  WorkflowInstance,
  TaskInstance as TaskExecution,
  WorkflowInputParam,
} from '../types/conductor';
import { parseWorkflowInputParams } from '../types/conductor';
import { JqError, runJq } from './sandbox/jq';
import { checkConductorScript, type ScriptKind } from './scriptSyntax';
import { getConductorTarget, isEvaluatorSupported, unsupportedEvaluatorMessage } from './conductorTarget';
import {
  createWorkerScriptEvaluator,
  notExecutedEvaluator,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  type ScriptEvaluator,
  type ScriptResult,
} from './sandbox/scriptRunner';
import { analyzeCmasterUsage } from '../cmaster/analyze';
import { CMASTER_CONTEXT_VERSION, CMASTER_RESERVED_INPUT, type CmasterCaller, type CmasterContext } from '../cmaster/types';

/**
 * In-browser sandbox for Conductor workflows.
 *
 * Tasks that need no outside system run for real with Conductor semantics: INLINE / LAMBDA (JavaScript), JSON_JQ_TRANSFORM
 * (jq subset), SWITCH / DECISION (value-param and javascript), DO_WHILE (loop condition evaluated after each iteration),
 * FORK_JOIN, FORK_JOIN_DYNAMIC, JOIN, SET_VARIABLE, TERMINATE, WAIT. Tasks that call outside systems (HTTP, SIMPLE, HUMAN,
 * EVENT, KAFKA_PUBLISH, SUB_WORKFLOW, START_WORKFLOW, DYNAMIC …) return mock data, which the user can override per task.
 * Every task execution says which one happened in `sandboxExecution`.
 *
 * Scripts run in an isolated Web Worker, so script evaluation is asynchronous: use `executeLocalSandboxDryRunAsync`.
 * The synchronous `executeLocalSandboxDryRun` is kept for existing hosts; it does not run scripts and marks the affected
 * tasks as not executed instead of inventing a result.
 */

export interface TaskMockOverride {
  __isMockOverride?: boolean;
  /** Override execution status (e.g. simulate FAILED or TIMED_OUT) */
  status?: 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'COMPLETED_WITH_ERRORS';
  /** Override simulated execution duration in ms */
  durationMs?: number;
  /** For SWITCH / DECISION tasks: force routing to a specific case key (or '__default__') */
  forceCase?: string;
  /** Custom outputData JSON for this task */
  outputData?: Record<string, any>;
  /** Custom error message when status is FAILED / TIMED_OUT */
  reasonForIncompletion?: string;
}

export interface SandboxDryRunOptions {
  /** Mock workflow input JSON */
  workflowInput?: Record<string, any>;
  /** Custom task output or behavior overrides keyed by taskReferenceName */
  taskMocks?: Record<string, Record<string, any> | TaskMockOverride>;
  /**
   * Safety limit for DO_WHILE iterations. The loop condition decides when a loop ends; when it is still true at this
   * limit the loop stops and is marked COMPLETED_WITH_ERRORS. Default 20 (async API). The synchronous API cannot evaluate
   * loop conditions, so there it is the number of iterations run (default 2, as before).
   */
  maxLoopIterations?: number;
  /**
   * v1.4.0：模拟的操作用户。流程读取了 `_cmaster` 时，沙箱像治理服务一样写入 `_cmaster`（标 `simulated: true`）；
   * 不传时用「沙箱模拟用户」，传 null 表示不注入。模拟输入里手填的 `_cmaster` 一律被替换，与生产行为一致。
   */
  cmaster?: SandboxCmasterOptions | null;
}

/** 沙箱里模拟的操作用户 */
export interface SandboxCmasterOptions {
  caller: CmasterCaller;
  /** 模拟团队数字人（共享客户端）调用 */
  shared?: boolean;
  /** 模拟经 MCP 调用时的客户端名称；不填时按「在 IDE 中运行」模拟 */
  clientName?: string;
  /** 平台自报的请求人（只在模拟团队数字人时有意义） */
  untrustedRequester?: string;
}

/** 没有配置模拟操作用户时使用 */
export const DEFAULT_SANDBOX_CALLER: CmasterCaller = { userId: 'sandbox-user', userName: '沙箱模拟用户' };

/** 构造沙箱注入的 `_cmaster` */
export function buildSandboxCmaster(opts: SandboxCmasterOptions | undefined): CmasterContext {
  const caller = opts?.caller && opts.caller.userId && opts.caller.userName ? opts.caller : DEFAULT_SANDBOX_CALLER;
  const viaMcp = !!(opts?.clientName || opts?.shared);
  return {
    v: CMASTER_CONTEXT_VERSION,
    caller: { ...caller },
    via: {
      channel: viaMcp ? 'mcp' : 'ide',
      ...(opts?.clientName ? { clientName: opts.clientName } : {}),
      ...(opts?.shared ? { shared: true } : {}),
    },
    untrusted: { requester: opts?.shared && opts.untrustedRequester ? opts.untrustedRequester : null, conversationId: null },
    requestId: 'sandbox',
    startedAt: new Date().toISOString(),
    simulated: true,
  };
}

export interface SandboxAsyncOptions extends SandboxDryRunOptions {
  /** Time budget per script in ms (default 2000). A script that runs longer is stopped and its task fails. */
  scriptTimeoutMs?: number;
  /** Custom script evaluator (tests, or hosts with their own isolation). Defaults to an isolated Web Worker. */
  scriptEvaluator?: ScriptEvaluator;
}

type Flow = 'COMPLETED' | 'FAILED' | 'TERMINATED';
interface ScriptRequest {
  expression: string;
  input: Record<string, unknown>;
}
type Gen<T> = Generator<ScriptRequest, T, ScriptResult>;

interface SandboxRuntimeContext {
  workflowInput: Record<string, any>;
  variables: Record<string, any>;
  taskOutputs: Record<string, Record<string, any>>;
  taskInputs: Record<string, Record<string, any>>;
  taskMocks: Record<string, Record<string, any> | TaskMockOverride>;
  tasks: TaskExecution[];
  currentTimeMs: number;
  maxLoopIterations: number;
  /** false in the synchronous API: loop conditions are not evaluated there */
  canRunScripts: boolean;
  seqCounter: number;
  /** refs spawned by the most recent FORK_JOIN_DYNAMIC, consumed by its JOIN */
  lastDynamicSpawn: string[] | null;
  /** set by a TERMINATE task: the workflow ends with this status, reason and output (Conductor semantics) */
  termination: { status: 'COMPLETED' | 'FAILED' | 'TERMINATED'; reason: string; output: Record<string, any> } | null;
}

function getNormalizedMock(
  raw: Record<string, any> | TaskMockOverride | undefined
): TaskMockOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  if (
    raw.__isMockOverride ||
    'outputData' in raw ||
    'forceCase' in raw ||
    'durationMs' in raw ||
    ('status' in raw &&
      (raw.status === 'COMPLETED' ||
        raw.status === 'FAILED' ||
        raw.status === 'TIMED_OUT' ||
        raw.status === 'COMPLETED_WITH_ERRORS') &&
      Object.keys(raw).every((k) =>
        ['__isMockOverride', 'status', 'durationMs', 'forceCase', 'outputData', 'reasonForIncompletion'].includes(k)
      ))
  ) {
    return raw as TaskMockOverride;
  }
  return {
    __isMockOverride: true,
    outputData: raw as Record<string, any>,
  };
}

/** Split a reference path into keys: `a.b[0]['c d'].e` → ['a','b',0,'c d','e']. */
function splitPath(path: string): (string | number)[] {
  const keys: (string | number)[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]|\['([^']*)'\]|\["([^"]*)"\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path)) !== null) {
    if (m[1] !== undefined) keys.push(/^\d+$/.test(m[1]) ? Number(m[1]) : m[1]);
    else if (m[2] !== undefined) keys.push(Number(m[2]));
    else keys.push(m[3] ?? m[4] ?? '');
  }
  return keys;
}

/** Resolve a nested path like "user.items[0].id" on an object */
function getByPath(obj: any, path: string): any {
  if (obj === null || obj === undefined || !path) return undefined;
  let cur = obj;
  for (const key of splitPath(path)) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key as keyof typeof cur];
  }
  return cur;
}

/**
 * Resolve Conductor `${...}` expressions against current sandbox context.
 * References that cannot be resolved stay as written and are added to `misses` when given.
 */
export function resolveExpressionValue(val: any, ctx: SandboxRuntimeContext, misses?: string[]): any {
  if (typeof val === 'string') {
    // Exact single expression: "${workflow.input.orderId}" -> preserve non-string types
    const exactMatch = val.match(/^\$\{([^}]+)\}$/);
    if (exactMatch) {
      const resolved = evaluateSingleRef(exactMatch[1].trim(), ctx);
      if (resolved === undefined) misses?.push(exactMatch[1].trim());
      return resolved !== undefined ? resolved : val;
    }

    // Embedded expressions within string: "Bearer ${auth_ref.output.token}"
    return val.replace(/\$\{([^}]+)\}/g, (_full, expr) => {
      const resolved = evaluateSingleRef(expr.trim(), ctx);
      if (resolved === undefined) {
        misses?.push(expr.trim());
        return _full;
      }
      return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    });
  }

  if (Array.isArray(val)) {
    return val.map((item) => resolveExpressionValue(item, ctx, misses));
  }

  if (val && typeof val === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = resolveExpressionValue(v, ctx, misses);
    }
    return out;
  }

  return val;
}

function evaluateSingleRef(ref: string, ctx: SandboxRuntimeContext): any {
  if (ref === 'workflow.input') return ctx.workflowInput;
  if (ref.startsWith('workflow.input.') || ref.startsWith('workflow.input[')) {
    return getByPath(ctx.workflowInput, ref.slice('workflow.input'.length).replace(/^\./, ''));
  }
  if (ref === 'workflow.variables') return ctx.variables;
  if (ref.startsWith('workflow.variables.') || ref.startsWith('workflow.variables[')) {
    return getByPath(ctx.variables, ref.slice('workflow.variables'.length).replace(/^\./, ''));
  }
  if (ref === 'workflow.workflowId') return 'sandbox-dryrun-wf-001';
  if (ref === 'workflow.correlationId') return 'corr-sandbox-9921';

  // Task reference: "<taskRef>.output[.path]" or "<taskRef>.input[.path]"
  const m = /^([A-Za-z0-9_\-]+)\.(output|input)(.*)$/.exec(ref);
  if (m) {
    const [, taskRef, kind, rest] = m;
    const data = kind === 'output' ? ctx.taskOutputs[taskRef] : ctx.taskInputs[taskRef];
    if (!data) return undefined;
    if (!rest) return data;
    if (rest.startsWith('.') || rest.startsWith('[')) return getByPath(data, rest.replace(/^\./, ''));
  }

  return undefined;
}

/**
 * Default output shown for a task as a starting point for a custom mock (also what mocked tasks return).
 */
export function generateDefaultTaskOutputPreview(
  task: WorkflowTask,
  resolvedInput: Record<string, any> = {},
  iteration?: number
): Record<string, any> {
  switch (task.type) {
    case 'HTTP': {
      const httpReq = resolvedInput.http_request || task.httpRequest || resolvedInput;
      return {
        response: {
          statusCode: 200,
          headers: { 'content-type': 'application/json', 'x-sandbox': 'true' },
          body: {
            code: 0,
            status: 'SUCCESS',
            message: `Simulated HTTP ${httpReq?.method || 'GET'} response for ${task.name}`,
            requestEcho: httpReq?.uri || '/api/v1/resource',
            data: {
              id: `res_${task.taskReferenceName}_${iteration || 1}`,
              verified: true,
              score: 95,
              items: [{ id: 1, name: 'item-alpha' }, { id: 2, name: 'item-beta' }],
            },
          },
        },
      };
    }

    case 'JSON_JQ_TRANSFORM':
      return { result: {}, resultList: [{}] };

    case 'SET_VARIABLE': {
      return {
        variables: { ...(Object.keys(resolvedInput).length ? resolvedInput : task.inputParameters || {}) },
      };
    }

    case 'INLINE':
    case 'LAMBDA':
      return { result: null };

    case 'EVENT':
      return {
        event_produced: `conductor:event:${task.sink || task.name}`,
        payload: resolvedInput,
      };

    case 'WAIT':
      return {
        waited: true,
        duration: resolvedInput.duration || '1s',
      };

    case 'TERMINATE':
      return {
        terminationStatus: resolvedInput.terminationStatus || 'COMPLETED',
        terminationReason: resolvedInput.terminationReason || 'Terminated in sandbox dry-run',
        output: resolvedInput.workflowOutput || {},
      };

    default: {
      return {
        code: 0,
        status: 'OK',
        result: `Simulated output from ${task.name}`,
        processedAt: new Date().toISOString(),
        iteration: iteration ?? 1,
        inputEcho: resolvedInput,
        data: {
          id: `${task.taskReferenceName}_out_${iteration || 1}`,
          approved: true,
          amount: resolvedInput.amount ?? 100,
        },
      };
    }
  }
}

const truthy = (v: unknown) => v !== null && v !== undefined && v !== false && v !== 0 && v !== '';

/** Ask the driver to run a script; the generator receives the result. */
/**
 * 执行脚本前先按目标 Conductor 引擎检查语法（E30）：服务端会拒绝或运行失败的脚本（如 ES5.1 下的
 * const / 箭头函数），沙箱同样判为失败，不再用浏览器的现代 JS 跑通后显示「成功」。
 */
function* runScript(expression: string, input: Record<string, unknown>, kind: ScriptKind): Gen<ScriptResult> {
  const check = checkConductorScript(expression, kind);
  if (!check.ok) return { ok: false, error: check.message };
  return yield { expression, input };
}

/** Shared bookkeeping for one task execution. */
function beginTask(task: WorkflowTask, ctx: SandboxRuntimeContext, iteration?: number) {
  ctx.seqCounter += 1;
  const seq = ctx.seqCounter;
  const scheduledTime = ctx.currentTimeMs;
  const startTime = scheduledTime + 8 + (seq % 5) * 4;
  ctx.currentTimeMs = startTime;
  const misses: string[] = [];
  const resolvedInput = resolveExpressionValue(task.inputParameters || {}, ctx, misses);
  const execRefName = iteration && iteration > 1 ? `${task.taskReferenceName}__${iteration}` : task.taskReferenceName;
  const warnings = [...new Set(misses)].map((r) => `引用 \${${r}} 没有取到值（上游未执行或路径不存在）`);
  ctx.taskInputs[task.taskReferenceName] = resolvedInput;
  return { seq, scheduledTime, startTime, resolvedInput, execRefName, warnings };
}

function record(
  ctx: SandboxRuntimeContext,
  task: WorkflowTask,
  base: ReturnType<typeof beginTask>,
  fields: Partial<TaskExecution> & Pick<TaskExecution, 'status'>,
  iteration?: number,
): TaskExecution {
  const exec: TaskExecution = {
    taskId: `sandbox-task-${base.seq}`,
    taskType: task.type,
    taskDefName: task.name,
    referenceTaskName: base.execRefName,
    scheduledTime: base.scheduledTime,
    startTime: base.startTime,
    endTime: ctx.currentTimeMs,
    seq: base.seq,
    pollCount: 1,
    retryCount: 0,
    iteration,
    inputData: base.resolvedInput,
    workflowTask: task,
    ...fields,
  };
  if (base.warnings.length) exec.sandboxWarnings = [...(exec.sandboxWarnings ?? []), ...base.warnings];
  ctx.tasks.push(exec);
  if (exec.outputData) ctx.taskOutputs[task.taskReferenceName] = exec.outputData;
  return exec;
}

const FAILED_STATUSES = new Set(['FAILED', 'FAILED_WITH_TERMINAL_ERROR', 'TIMED_OUT']);

const OPTIONAL_CONTINUE_STATUSES = new Set(['FAILED', 'TIMED_OUT']);

function* executeTaskList(tasks: WorkflowTask[], ctx: SandboxRuntimeContext, iteration?: number): Gen<Flow> {
  for (const task of tasks) {
    const before = ctx.tasks.length;
    const status = yield* executeSingleTask(task, ctx, iteration);
    if (status === 'FAILED' && task.optional) {
      // S11: an optional task that fails or times out is COMPLETED_WITH_ERRORS and the workflow continues (Conductor)
      const own = ctx.tasks.slice(before).find((t) => t.workflowTask === task && OPTIONAL_CONTINUE_STATUSES.has(t.status));
      if (own) {
        own.status = 'COMPLETED_WITH_ERRORS';
        own.sandboxWarnings = [...(own.sandboxWarnings ?? []), '可选任务（optional）失败，按 Conductor 记为带错完成，流程继续'];
        continue;
      }
    }
    if (status === 'FAILED' || status === 'TERMINATED') return status;
  }
  return 'COMPLETED';
}

/** Choose the branch of a SWITCH / DECISION the way Conductor does: exact case key, otherwise defaultCase. */
function* chooseCase(task: WorkflowTask, input: Record<string, any>, warnings: string[]): Gen<{ value: unknown; error?: string }> {
  const isDecision = task.type === 'DECISION';
  const evaluator = isDecision ? (task.caseExpression ? 'javascript' : 'value-param') : task.evaluatorType || 'value-param';
  if (evaluator === 'value-param') {
    const param = isDecision ? task.caseValueParam : task.expression || task.caseValueParam;
    if (!param) {
      warnings.push('没有配置判断参数，走默认分支');
      return { value: undefined };
    }
    if (!(param in input)) warnings.push(`入参里没有 "${param}"，走默认分支`);
    return { value: input[param] };
  }
  // E29：求值器必须在目标引擎上注册（OSS 3.21 没有 graaljs）
  if (!isDecision && !isEvaluatorSupported(evaluator)) {
    return { value: undefined, error: unsupportedEvaluatorMessage(evaluator) };
  }
  if (evaluator === 'javascript') {
    const src = isDecision ? task.caseExpression : task.expression;
    if (!src) {
      warnings.push('没有配置判断表达式，走默认分支');
      return { value: undefined };
    }
    const r = yield* runScript(src, input, isDecision ? 'decision' : 'switch');
    if (r.ok) return { value: r.value };
    if (r.notExecuted) {
      warnings.push(`条件脚本未执行，走默认分支：${r.error}`);
      return { value: undefined };
    }
    return { value: undefined, error: `条件脚本执行失败：${r.error}` };
  }
  return { value: undefined, error: `沙箱不执行 ${evaluator} 条件（服务端可以执行），请在配置台强制指定分支` };
}

function* executeSingleTask(task: WorkflowTask, ctx: SandboxRuntimeContext, iteration?: number): Gen<Flow> {
  const base = beginTask(task, ctx, iteration);
  const { resolvedInput } = base;
  const mock = getNormalizedMock(ctx.taskMocks[task.taskReferenceName]);
  const advance = (ms: number) => {
    ctx.currentTimeMs += typeof mock?.durationMs === 'number' && mock.durationMs >= 0 ? mock.durationMs : ms;
  };

  // ── branching ──
  if (task.type === 'SWITCH' || task.type === 'DECISION') {
    const warnings: string[] = [];
    let chosen: string;
    let value: unknown;
    if (mock?.forceCase) {
      chosen = mock.forceCase;
      warnings.push(`按配置台强制走分支 ${chosen === '__default__' ? '默认' : chosen}`);
    } else {
      const res = yield* chooseCase(task, resolvedInput, warnings);
      if (res.error) {
        advance(12);
        record(ctx, task, base, {
          status: 'FAILED',
          reasonForIncompletion: res.error,
          outputData: {},
          sandboxExecution: 'executed',
          sandboxWarnings: warnings,
        }, iteration);
        return 'FAILED';
      }
      value = res.value;
      const key = value === undefined || value === null ? '' : String(value);
      chosen = task.decisionCases && key in task.decisionCases ? key : '__default__';
    }
    advance(12);
    const branch = chosen === '__default__' ? task.defaultCase || [] : task.decisionCases?.[chosen] || task.defaultCase || [];
    record(ctx, task, base, {
      status: 'COMPLETED',
      inputData: { ...resolvedInput, case: chosen === '__default__' ? 'defaultCase' : chosen },
      outputData: mock?.outputData ?? {
        evaluationResult: [value === undefined ? null : String(value)],
        selectedCase: chosen === '__default__' ? 'defaultCase' : chosen,
      },
      sandboxExecution: mock?.forceCase ? 'mocked' : 'executed',
      sandboxWarnings: warnings,
    }, iteration);
    return yield* executeTaskList(branch, ctx, iteration);
  }

  // ── parallel ──
  if (task.type === 'FORK_JOIN') {
    advance(10);
    const forkTasks = task.forkTasks || [];
    record(ctx, task, base, { status: 'COMPLETED', outputData: {}, sandboxExecution: 'executed' }, iteration);
    return yield* runBranches(forkTasks, ctx, iteration);
  }

  if (task.type === 'FORK_JOIN_DYNAMIC') {
    advance(10);
    const warnings: string[] = [];
    const spawned = buildDynamicForkTasks(task, resolvedInput, warnings);
    ctx.lastDynamicSpawn = spawned.map((t) => t.taskReferenceName);
    record(ctx, task, base, {
      status: 'COMPLETED',
      outputData: {},
      sandboxExecution: 'executed',
      sandboxWarnings: warnings,
    }, iteration);
    return yield* runBranches(spawned.map((t) => [t]), ctx, iteration);
  }

  if (task.type === 'JOIN' || task.type === 'EXCLUSIVE_JOIN') {
    let joinOn = task.joinOn || [];
    if (!joinOn.length && ctx.lastDynamicSpawn) {
      joinOn = ctx.lastDynamicSpawn;
      ctx.lastDynamicSpawn = null;
    }
    const joined: Record<string, any> = {};
    for (const ref of joinOn) if (ctx.taskOutputs[ref]) joined[ref] = ctx.taskOutputs[ref];
    advance(15);
    record(ctx, task, base, { status: 'COMPLETED', inputData: { joinOn }, outputData: joined, sandboxExecution: 'executed' }, iteration);
    return 'COMPLETED';
  }

  // ── loop ──
  if (task.type === 'DO_WHILE') {
    return yield* executeLoop(task, ctx, base, iteration);
  }

  // ── tasks that run for real ──
  // S16: a mock that only changes the duration (or says COMPLETED without custom output) keeps the real execution
  const executable = ['INLINE', 'LAMBDA', 'JSON_JQ_TRANSFORM', 'SET_VARIABLE', 'TERMINATE', 'WAIT', 'NOOP'];
  if (executable.includes(task.type) && (!mock || isTimingOnlyMock(mock))) {
    return yield* executeLocalTask(task, ctx, base, iteration, mock?.durationMs);
  }

  // ── tasks that need an outside system: mocked (or user mock on any task) ──
  const defaultDurationMs =
    task.type === 'HTTP' ? 145 + (base.seq % 4) * 35 : task.type === 'SIMPLE' ? 85 + (base.seq % 5) * 30 : 28 + (base.seq % 3) * 12;
  advance(defaultDurationMs);
  let outputData: Record<string, any>;
  if (mock?.outputData) {
    outputData = structuredClone(mock.outputData);
  } else {
    outputData = generateDefaultTaskOutputPreview(task, resolvedInput, iteration);
    if (outputData.processedAt) outputData.processedAt = new Date(ctx.currentTimeMs).toISOString();
  }
  if (task.type === 'SET_VARIABLE') Object.assign(ctx.variables, mock?.outputData ?? resolvedInput);
  const status: TaskExecution['status'] = mock?.status || 'COMPLETED';
  const failed = FAILED_STATUSES.has(status);
  const taskDefName =
    task.type === 'DYNAMIC' && task.dynamicTaskNameParam && typeof resolvedInput[task.dynamicTaskNameParam] === 'string'
      ? resolvedInput[task.dynamicTaskNameParam]
      : task.name;
  record(ctx, task, base, {
    status,
    taskDefName,
    workerId: 'browser-local-sandbox-worker',
    outputData,
    reasonForIncompletion: failed ? mock?.reasonForIncompletion || `沙箱人工模拟任务异常 (${status})` : undefined,
    sandboxExecution: 'mocked',
  }, iteration);
  return failed ? 'FAILED' : 'COMPLETED';
}

function* runBranches(branches: WorkflowTask[][], ctx: SandboxRuntimeContext, iteration?: number): Gen<Flow> {
  // Branches start at the same time; the fork ends with the slowest one.
  const start = ctx.currentTimeMs;
  let end = start;
  let result: Flow = 'COMPLETED';
  for (const branch of branches) {
    ctx.currentTimeMs = start;
    const res = yield* executeTaskList(branch, ctx, iteration);
    end = Math.max(end, ctx.currentTimeMs);
    if (res !== 'COMPLETED' && result === 'COMPLETED') result = res;
  }
  ctx.currentTimeMs = end;
  return result;
}

/** Tasks for a FORK_JOIN_DYNAMIC, from `dynamicForkTasksParam` + `dynamicForkTasksInputParamName`, or forkTaskName/forkTaskInputs. */
function buildDynamicForkTasks(task: WorkflowTask, input: Record<string, any>, warnings: string[]): WorkflowTask[] {
  const tasksParam = task.dynamicForkTasksParam;
  if (tasksParam) {
    const list = input[tasksParam];
    if (!Array.isArray(list)) {
      warnings.push(`入参 "${tasksParam}" 不是任务数组，没有生成并行任务`);
      return [];
    }
    const inputsParam = task.dynamicForkTasksInputParamName;
    const inputs = (inputsParam && input[inputsParam]) || {};
    return list
      .filter((t): t is WorkflowTask => !!t && typeof t === 'object' && typeof t.taskReferenceName === 'string')
      .map((t) => ({ ...t, type: t.type || 'SIMPLE', inputParameters: inputs[t.taskReferenceName] ?? t.inputParameters ?? {} }));
  }
  const forkInputs = input.forkTaskInputs;
  const forkName = input.forkTaskName ?? input.forkTaskWorkflow;
  if (Array.isArray(forkInputs) && forkName) {
    const type = input.forkTaskType || (input.forkTaskWorkflow ? 'SUB_WORKFLOW' : 'SIMPLE');
    return forkInputs.map((inp, i) => ({
      name: String(forkName),
      taskReferenceName: `${task.taskReferenceName}_${i}`,
      type,
      inputParameters: inp && typeof inp === 'object' ? inp : { input: inp },
    }));
  }
  warnings.push('没有找到动态任务列表（dynamicForkTasksParam 或 forkTaskName + forkTaskInputs），没有生成并行任务');
  return [];
}

function* executeLoop(
  task: WorkflowTask,
  ctx: SandboxRuntimeContext,
  base: ReturnType<typeof beginTask>,
  outerIteration?: number,
): Gen<Flow> {
  const loopOver = task.loopOver || [];
  const limit = Math.max(1, ctx.maxLoopIterations);
  const warnings: string[] = [];
  const summary: Record<string, any> = {};
  const exec = record(ctx, task, base, {
    status: 'IN_PROGRESS',
    inputData: { ...base.resolvedInput, loopCondition: task.loopCondition },
    outputData: { iteration: 0 },
    sandboxExecution: 'executed',
  }, outerIteration);
  exec.sandboxWarnings = warnings;
  let status: TaskExecution['status'] = 'COMPLETED';
  let flow: Flow = 'COMPLETED';
  let iter = 0;

  for (;;) {
    iter += 1;
    const before = ctx.tasks.length;
    const res = yield* executeTaskList(loopOver, ctx, iter);
    // S15: every task that ran in this iteration, including ones nested in SWITCH / FORK / inner loops (Conductor
    // exposes them all to the loop condition); tasks on branches not taken this iteration are left out
    const ranThisIteration = new Set(
      ctx.tasks.slice(before).map((t) => t.workflowTask?.taskReferenceName).filter((r): r is string => !!r && r !== task.taskReferenceName),
    );
    const iterationOutputs: Record<string, any> = Object.fromEntries(
      [...ranThisIteration].filter((r) => ctx.taskOutputs[r]).map((r) => [r, ctx.taskOutputs[r]]),
    );
    summary[String(iter)] = iterationOutputs;
    exec.outputData = { iteration: iter, ...summary };
    ctx.taskOutputs[task.taskReferenceName] = exec.outputData;
    if (res !== 'COMPLETED') {
      status = res === 'FAILED' ? 'FAILED' : 'COMPLETED';
      flow = res;
      break;
    }

    if (!task.loopCondition) {
      warnings.push('没有配置循环条件，只运行一轮');
      break;
    }
    if (!ctx.canRunScripts) {
      if (iter === 1) warnings.push(`循环条件未执行（同步接口不执行脚本），按上限运行 ${limit} 轮`);
      if (iter >= limit) break;
      continue;
    }
    // Conductor binds the loop's own output (with `iteration`), each child's output and the loop's inputs to `$`.
    const scope: Record<string, unknown> = { ...base.resolvedInput, ...iterationOutputs, [task.taskReferenceName]: exec.outputData };
    const cond = yield* runScript(task.loopCondition, scope, 'loopCondition');
    if (!cond.ok) {
      if (cond.notExecuted) {
        warnings.push(`循环条件未执行：${cond.error}`);
        break;
      }
      status = 'FAILED';
      flow = 'FAILED';
      exec.reasonForIncompletion = `循环条件执行失败：${cond.error}`;
      break;
    }
    if (!truthy(cond.value)) break;
    if (iter >= limit) {
      status = 'COMPLETED_WITH_ERRORS';
      exec.reasonForIncompletion = `达到沙箱循环上限 ${limit} 轮时条件仍为真，已停止（真实运行会继续循环）`;
      break;
    }
  }

  ctx.currentTimeMs += 10;
  exec.status = status;
  exec.endTime = ctx.currentTimeMs;
  exec.iteration = iter;
  return flow;
}

/** A mock that only sets the duration, or COMPLETED without custom output: the task can still run for real (S16). */
function isTimingOnlyMock(mock: TaskMockOverride): boolean {
  return !mock.outputData && !mock.forceCase && (!mock.status || mock.status === 'COMPLETED');
}

function* executeLocalTask(
  task: WorkflowTask,
  ctx: SandboxRuntimeContext,
  base: ReturnType<typeof beginTask>,
  iteration?: number,
  durationOverrideMs?: number,
): Gen<Flow> {
  const input = base.resolvedInput;
  const hasOverride = typeof durationOverrideMs === 'number' && durationOverrideMs >= 0;
  const timingWarnings = hasOverride ? [`按配置台把耗时设为 ${durationOverrideMs} ms，任务仍真实执行`] : [];
  const spend = (ms: number) => {
    ctx.currentTimeMs += hasOverride ? durationOverrideMs! : ms;
  };
  const fail = (reason: string, outputData: Record<string, any> = { error: reason }, duration = 6): Flow => {
    spend(duration);
    record(ctx, task, base, {
      status: 'FAILED',
      reasonForIncompletion: reason,
      outputData,
      sandboxExecution: 'executed',
      ...(timingWarnings.length ? { sandboxWarnings: timingWarnings } : {}),
    }, iteration);
    return 'FAILED';
  };
  const done = (outputData: Record<string, any>, duration: number, extra: Partial<TaskExecution> = {}): Flow => {
    spend(duration);
    const warnings = [...timingWarnings, ...(extra.sandboxWarnings ?? [])];
    record(ctx, task, base, {
      status: 'COMPLETED',
      outputData,
      sandboxExecution: 'executed',
      ...extra,
      ...(warnings.length ? { sandboxWarnings: warnings } : {}),
    }, iteration);
    return 'COMPLETED';
  };

  switch (task.type) {
    case 'INLINE':
    case 'LAMBDA': {
      const isLambda = task.type === 'LAMBDA';
      const expression = isLambda ? input.scriptExpression : input.expression;
      // E34：Conductor 只从 inputParameters 读 evaluatorType，没有就终止流程
      const evaluator = isLambda ? 'javascript' : input.evaluatorType;
      if (typeof expression !== 'string' || !expression.trim()) return fail('没有配置脚本（inputParameters.expression）');
      if (!evaluator) return fail('INLINE 任务没有在 inputParameters 中指定 evaluatorType，Conductor 运行时会终止流程');
      if (!isLambda && !isEvaluatorSupported(evaluator)) return fail(unsupportedEvaluatorMessage(evaluator));
      if (evaluator === 'value-param') return done({ result: input[expression] ?? null }, 4);
      if (evaluator !== 'javascript') {
        ctx.currentTimeMs += 1;
        record(ctx, task, base, {
          status: 'SKIPPED',
          reasonForIncompletion: `沙箱不执行 ${evaluator} 脚本（${getConductorTarget().label} 可以执行），可在配置台为该任务设置模拟输出`,
          outputData: {},
          sandboxExecution: 'not_executed',
        }, iteration);
        return 'COMPLETED';
      }
      const r = yield* runScript(expression, input, isLambda ? 'lambda' : 'inline');
      if (r.ok) return done({ result: r.value }, 6);
      if (r.notExecuted) {
        ctx.currentTimeMs += 1;
        record(ctx, task, base, {
          status: 'SKIPPED',
          reasonForIncompletion: r.error,
          outputData: {},
          sandboxExecution: 'not_executed',
        }, iteration);
        return 'COMPLETED';
      }
      return fail(`脚本执行失败：${r.error}`);
    }
    case 'JSON_JQ_TRANSFORM': {
      const query = input.queryExpression;
      if (typeof query !== 'string' || !query.trim()) return fail('没有配置 jq 表达式（inputParameters.queryExpression）');
      try {
        const results = runJq(query, input);
        return done({ result: results.length ? results[0] : null, resultList: results }, 5);
      } catch (e) {
        const msg = e instanceof JqError ? e.message : String(e);
        return fail(`jq 执行失败：${msg}`);
      }
    }
    case 'SET_VARIABLE':
      Object.assign(ctx.variables, input);
      return done({ variables: { ...input } }, 3);
    case 'WAIT':
      return done({}, 4, { sandboxWarnings: ['沙箱不实际等待，WAIT 立即完成'] });
    case 'NOOP':
      return done({}, 1);
    case 'TERMINATE': {
      // S12: the TERMINATE task itself completes; the workflow ends with terminationStatus and output = workflowOutput
      const raw = String(input.terminationStatus || 'COMPLETED').toUpperCase();
      if (raw !== 'COMPLETED' && raw !== 'FAILED' && raw !== 'TERMINATED') {
        return fail(`terminationStatus 只能是 COMPLETED、FAILED 或 TERMINATED，当前是 ${input.terminationStatus}`);
      }
      const terminationStatus = raw as 'COMPLETED' | 'FAILED' | 'TERMINATED';
      const output = input.workflowOutput && typeof input.workflowOutput === 'object' ? input.workflowOutput : {};
      const out = {
        terminationStatus,
        terminationReason: input.terminationReason || '',
        output,
      };
      ctx.termination = { status: terminationStatus, reason: input.terminationReason || '', output };
      done(out, 4);
      return 'TERMINATED';
    }
  }
  return fail(`沙箱无法执行 ${task.type}`);
}

/** Typed placeholder for a declared input that has neither an example nor a default value. */
function sampleForType(param: WorkflowInputParam): unknown {
  switch (param.type) {
    case 'number': return 1;
    case 'boolean': return true;
    case 'object': return {};
    case 'array': return [];
    default: return `sample_${param.name}`;
  }
}

/**
 * Build mock workflow input: declared input parameters plus every `${workflow.input.<field>}` the tasks reference.
 * S13: declared parameters take their type, example and default from `inputSchema` / `inputTemplate`
 * (`parseWorkflowInputParams`), so a number parameter gets a number, not a `sample_x` string.
 */
export function buildDefaultWorkflowMockInput(workflowDef: WorkflowDef): Record<string, any> {
  const input: Record<string, any> = {};

  for (const param of parseWorkflowInputParams(workflowDef.inputParameters as any[] | undefined, workflowDef)) {
    if (!param.name || param.name in input) continue;
    const value = param.example ?? param.defaultValue;
    input[param.name] = value !== undefined && value !== '' ? structuredClone(value) : sampleForType(param);
  }

  // Auto-discover ${workflow.input.<field>} expressions across all tasks in the workflow
  try {
    const rawJson = JSON.stringify(workflowDef.tasks || []);
    const regex = /\$\{\s*workflow\.input\.([a-zA-Z0-9_]+)/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(rawJson)) !== null) {
      const field = match[1];
      // `_cmaster` 由沙箱按「模拟操作用户」单独注入，不生成占位值
      if (field && field !== CMASTER_RESERVED_INPUT && !(field in input)) {
        input[field] = `mock_${field}`;
      }
    }
  } catch {
    // ignore serialization errors
  }

  return input;
}

function createContext(workflowDef: WorkflowDef, options: SandboxDryRunOptions, canRunScripts: boolean) {
  const baseStartTime = Date.now() - 2000;
  // S13: like Conductor at start, inputTemplate fills inputs the caller did not give; variables start from the definition
  const workflowInput: Record<string, unknown> = {
    ...structuredClone(workflowDef.inputTemplate ?? {}),
    ...(options.workflowInput || buildDefaultWorkflowMockInput(workflowDef)),
  };
  // v1.4.0：`_cmaster` 只能由治理服务（沙箱里是模拟）写入，手填的值一律替换
  delete workflowInput[CMASTER_RESERVED_INPUT];
  if (options.cmaster !== null && analyzeCmasterUsage(workflowDef).readsCmaster) {
    workflowInput[CMASTER_RESERVED_INPUT] = buildSandboxCmaster(options.cmaster);
  }
  const ctx: SandboxRuntimeContext = {
    workflowInput,
    variables: structuredClone(workflowDef.variables ?? {}),
    taskOutputs: {},
    taskInputs: {},
    taskMocks: options.taskMocks || {},
    tasks: [],
    currentTimeMs: baseStartTime,
    maxLoopIterations: options.maxLoopIterations ?? (canRunScripts ? 20 : 2),
    canRunScripts,
    seqCounter: 0,
    lastDynamicSpawn: null,
    termination: null,
  };
  return { ctx, baseStartTime };
}

function buildInstance(
  workflowDef: WorkflowDef,
  ctx: SandboxRuntimeContext,
  baseStartTime: number,
  finalResult: Flow,
): WorkflowInstance {
  const workflowOutput: Record<string, any> = {};
  if (ctx.termination) {
    Object.assign(workflowOutput, ctx.termination.output);
  } else if (workflowDef.outputParameters && Object.keys(workflowDef.outputParameters).length > 0) {
    Object.assign(workflowOutput, resolveExpressionValue(workflowDef.outputParameters, ctx));
  } else {
    const lastTask = ctx.tasks[ctx.tasks.length - 1];
    if (lastTask?.outputData) Object.assign(workflowOutput, lastTask.outputData);
  }
  const failed = ctx.tasks.find((t) => FAILED_STATUSES.has(t.status));
  const status: WorkflowInstance['status'] = ctx.termination
    ? ctx.termination.status
    : finalResult === 'FAILED' ? 'FAILED' : 'COMPLETED';
  const reasonForIncompletion = ctx.termination
    ? (ctx.termination.status === 'COMPLETED' ? undefined : ctx.termination.reason || `TERMINATE 以 ${ctx.termination.status} 结束流程`)
    : finalResult === 'FAILED' ? failed?.reasonForIncompletion : undefined;
  return {
    workflowId: `sandbox-dryrun-${Date.now().toString(36)}`,
    workflowName: workflowDef.name || 'sandbox_workflow',
    workflowVersion: workflowDef.version || 1,
    // TERMINATE decides the status (COMPLETED / FAILED / TERMINATED); otherwise the last flow result does
    status,
    startTime: baseStartTime,
    endTime: ctx.currentTimeMs,
    createTime: baseStartTime,
    updateTime: ctx.currentTimeMs,
    input: ctx.workflowInput,
    output: workflowOutput,
    variables: ctx.variables,
    tasks: ctx.tasks,
    reasonForIncompletion,
    workflowDefinition: structuredClone(workflowDef),
    isSandbox: true,
  };
}

/**
 * Run a WorkflowDef in the browser and return a complete WorkflowInstance.
 * Scripts (INLINE, javascript SWITCH / DECISION, DO_WHILE conditions) run in an isolated Web Worker.
 */
export async function executeLocalSandboxDryRunAsync(
  workflowDef: WorkflowDef,
  options: SandboxAsyncOptions = {},
): Promise<WorkflowInstance> {
  const { ctx, baseStartTime } = createContext(workflowDef, options, true);
  const owned = options.scriptEvaluator ? null : createWorkerScriptEvaluator({ timeoutMs: options.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS });
  const evaluate = options.scriptEvaluator ?? owned!.evaluate;
  try {
    const gen = executeTaskList(workflowDef.tasks || [], ctx);
    let step = gen.next();
    while (!step.done) {
      const r = await evaluate(step.value.expression, step.value.input);
      step = gen.next(r);
    }
    return buildInstance(workflowDef, ctx, baseStartTime, step.value);
  } finally {
    owned?.dispose();
  }
}

/**
 * Synchronous variant kept for existing hosts. It does not run scripts: INLINE tasks are SKIPPED with
 * `sandboxExecution: 'not_executed'`, javascript conditions take the default branch with a warning, and DO_WHILE runs
 * `maxLoopIterations` iterations (default 2). Prefer `executeLocalSandboxDryRunAsync`.
 */
export function executeLocalSandboxDryRun(
  workflowDef: WorkflowDef,
  options: SandboxDryRunOptions = {}
): WorkflowInstance {
  const { ctx, baseStartTime } = createContext(workflowDef, options, false);
  const gen = executeTaskList(workflowDef.tasks || [], ctx);
  let step = gen.next();
  while (!step.done) step = gen.next(notExecutedEvaluator(step.value.expression));
  return buildInstance(workflowDef, ctx, baseStartTime, step.value);
}
