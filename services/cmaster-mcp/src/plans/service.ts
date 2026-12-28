import { createHash, randomUUID } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';
import addFormatsImport from 'ajv-formats';
import { digestOf } from '../audit/canonical.js';
import {
  type CallerContext,
  type CapabilityDetail,
  type ConductorWorkflow,
  type GovernanceClient,
  type RiskLevel,
  type RunStatus,
  type UntrustedInfo,
  GovernanceError,
  GovernanceUnavailableError,
  TERMINAL_STATUSES,
  mayReportRequester,
} from '../governance/types.js';
import { ToolError } from '../mcp/errors.js';
import { isSystemClientId } from '../system/account.js';
import type { Logger } from '../log.js';
import type { CapabilitySnapshot, PlanRecord, PlanStore, RunKey, RunRecord } from './store.js';

const addFormats = addFormatsImport as unknown as (ajv: Ajv) => Ajv;

export const PLAN_TTL_MS = 30 * 60 * 1000;
const REPLAN = '用 plan_capability_run 重新生成计划后再执行。';
const RETRY_SAME_KEY = '用同一个 idempotencyKey 重试 apply_plan：如果已经启动，会返回那次运行，不会重复执行。';

export interface CreatePlanInput {
  capabilityId: string;
  version?: number;
  params: Record<string, unknown>;
}

export interface PlanReady {
  status: 'ready';
  planId: string;
  /** RFC 8785 规范化后的 SHA-256（设计 3.4.4（5）） */
  planDigest: string;
  capabilityId: string;
  version: number;
  riskLevel: RiskLevel;
  expiresAt: string;
  /** 给人和模型看的计划摘要 */
  summary: string;
  approval: 'in_workflow' | 'none';
}

export interface ApplyInput {
  planId: string;
  planDigest: string;
  idempotencyKey: string;
  untrusted?: UntrustedInfo;
}

export interface ApplyResult {
  runId: string;
  workflowId: string;
  capabilityId: string;
  status: RunStatus;
  startedAt: string;
  approval: 'in_workflow' | 'none';
  /** 同一幂等键重复提交时为 true，返回的是第一次的运行 */
  replayed: boolean;
}

export interface RunView {
  runId: string;
  workflowId: string;
  capabilityId: string;
  version: number;
  status: RunStatus;
  startedAt?: string;
  endedAt?: string;
  approval: 'in_workflow' | 'none';
  /** 只含能力 outputSchema 顶层声明的字段 */
  output?: Record<string, unknown>;
  /** 流程级失败原因（Conductor 的 reasonForIncompletion），例如权限检查结束的原因，原样返回（设计 6.3） */
  failureReason?: string;
  /** outputSchema 里标了 x-cmaster-untrusted 的字段：来自外部系统、未经核实 */
  untrusted?: Record<string, unknown>;
}

export interface PlanServiceOptions {
  governance: GovernanceClient;
  store: PlanStore;
  logger: Logger;
  /** 启动请求没有结果多久后允许用同一幂等键重新尝试；应大于治理服务超时 */
  staleStartMs: number;
  /** 执行前按能力检查急停（治理服务启动时也会检查） */
  isCapabilityFrozen?: (ctx: CallerContext, capabilityId: string) => boolean;
  now?: () => number;
}

/**
 * 计划与执行两步（设计 7.1），在 MCP 服务内实现：
 * - 计划：从治理服务取能力说明（同时完成开放清单判断），按 inputSchema 严格校验参数，绑定参数并给出摘要；
 * - 执行：核对计划（属于调用人与客户端、未过期、未执行、摘要一致），登记幂等键，再按 Conductor 原生形式经治理服务启动；
 *   治理服务按调用人重新判断开放清单并写入 _cmaster。
 * - 幂等：幂等键决定 Conductor 的 correlationId；启动结果不确定时，用 correlationId 向治理服务确认是否已经启动。
 */
export class PlanService {
  private readonly ajv: Ajv;
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly now: () => number;

  constructor(private readonly o: PlanServiceOptions) {
    this.now = o.now ?? Date.now;
    this.ajv = addFormats(new Ajv({ allErrors: true, strict: false, validateSchema: true }));
  }

  async createPlan(ctx: CallerContext, input: CreatePlanInput, signal?: AbortSignal): Promise<PlanReady> {
    let cap: CapabilityDetail;
    try {
      cap = await this.o.governance.getCapability(ctx, input.capabilityId, signal);
    } catch (err) {
      // 不透露调用方无权看到的能力是否存在（设计 5.1）
      if (err instanceof GovernanceError && err.code === 'not_found') {
        throw new ToolError('forbidden', `能力 ${input.capabilityId} 没有开放给你，或者不存在。`);
      }
      throw err;
    }
    if (cap.riskLevel === 'L3') throw new ToolError('forbidden', 'L3 能力在 v1.5.0 之前不经 MCP 开放。');
    if (input.version !== undefined && input.version !== cap.version) {
      throw new ToolError('invalid_params', `能力 ${cap.capabilityId} 当前开放的版本是 ${cap.version}，不是 ${input.version}。`, '不传 version，或用 describe_capability 查看当前版本。');
    }
    if (Object.hasOwn(input.params, '_cmaster')) {
      throw new ToolError('invalid_params', '参数里不能有 _cmaster：这是 CMASTER 写入调用人的保留字段。', '去掉 _cmaster 后重新生成计划。');
    }
    if (!hasInputSchema(cap.inputSchema)) {
      // 历史流程很多还没有入参定义：没有它就无法校验参数，不生成计划
      throw new ToolError(
        'unavailable',
        `能力 ${cap.capabilityId} 的流程还没有定义入参（inputSchema），暂时不能经 MCP 运行。`,
        '请流程维护者在流程设置的「入参」里补充参数的类型与取值范围，保存后即可使用。没有执行任何变更。',
      );
    }
    const problems = this.validate(cap, input.params);
    if (problems.length) {
      throw new ToolError('invalid_params', `参数不符合能力的输入定义：${problems.join('；')}`, '按 describe_capability 返回的 inputSchema 修改参数后重新生成计划。');
    }

    const snapshot = snapshotOf(cap);
    const createdAt = this.now();
    const planId = `plan_${randomUUID()}`;
    const planDigest = digestOf({
      capabilityId: snapshot.capabilityId,
      version: snapshot.capabilityVersion,
      workflowName: snapshot.workflowName,
      workflowVersion: snapshot.workflowVersion,
      params: input.params,
      riskLevel: snapshot.riskLevel,
      userId: ctx.userId,
      clientId: ctx.clientId,
    });
    const plan: PlanRecord = {
      ...snapshot,
      planId,
      userId: ctx.userId,
      buId: ctx.buId,
      structId: ctx.structId,
      clientId: ctx.clientId,
      grantId: ctx.grantId,
      params: structuredClone(input.params),
      planDigest,
      summary: `${cap.title}：${summarizeParams(input.params)}`,
      createdAt,
      expiresAt: createdAt + PLAN_TTL_MS,
    };
    await this.o.store.insertPlan(plan);
    return {
      status: 'ready',
      planId,
      planDigest,
      capabilityId: snapshot.capabilityId,
      version: snapshot.capabilityVersion,
      riskLevel: snapshot.riskLevel,
      expiresAt: new Date(plan.expiresAt).toISOString(),
      summary: plan.summary,
      approval: snapshot.approval,
    };
  }

  async apply(ctx: CallerContext, input: ApplyInput, signal?: AbortSignal): Promise<ApplyResult> {
    const key: RunKey = { userId: ctx.userId, clientId: ctx.clientId, idempotencyKey: input.idempotencyKey };
    // 先查幂等键：计划执行后即被消耗，重复提交仍要返回第一次的运行
    const existing = await this.o.store.findRun(key);
    if (existing) return this.resume(ctx, existing, input, signal);

    const plan = await this.o.store.findPlan(input.planId);
    if (!plan || plan.userId !== ctx.userId || plan.clientId !== ctx.clientId) {
      throw new ToolError('not_found', `计划 ${input.planId} 不存在。`, REPLAN);
    }
    if (plan.consumedAt !== undefined) throw new ToolError('plan_stale', `计划 ${input.planId} 已经执行过。`, REPLAN);
    if (input.planDigest !== plan.planDigest) throw new ToolError('plan_stale', '计划内容与生成时不一致。', REPLAN);
    if (this.now() > plan.expiresAt) throw new ToolError('plan_stale', '计划已超过 30 分钟，已失效。', REPLAN);
    if (this.o.isCapabilityFrozen?.(ctx, plan.capabilityId)) throw new ToolError('frozen', '这项能力已被管理员急停。');

    const now = this.now();
    const { planId: _p, userId: _u, buId: _b, structId: _s, clientId: _c, grantId: _g, params: _pa, planDigest: _d, summary: _su, createdAt: _ca, expiresAt: _e, consumedAt: _co, ...snapshot } = plan;
    const run: RunRecord = {
      ...snapshot,
      ...key,
      planId: plan.planId,
      correlationId: correlationIdOf(key),
      state: 'starting',
      attemptAt: now,
      createdAt: now,
    };
    const claim = await this.o.store.claimRun(run);
    if (claim === 'key_taken') {
      const raced = await this.o.store.findRun(key);
      if (raced) return this.resume(ctx, raced, input, signal);
    }
    if (claim !== 'claimed') throw new ToolError('plan_stale', `计划 ${input.planId} 已经执行过。`, REPLAN);
    return this.start(ctx, run, plan.params, input.untrusted, signal);
  }

  async getRun(ctx: CallerContext, runId: string, signal?: AbortSignal): Promise<RunView> {
    const run = await this.ownRun(ctx, runId);
    const wf = await this.o.governance.getWorkflow(ctx, runId, signal);
    return toView(run, wf);
  }

  async cancelRun(ctx: CallerContext, runId: string, reason: string, signal?: AbortSignal): Promise<{ runId: string; status: RunStatus }> {
    await this.ownRun(ctx, runId);
    const wf = await this.o.governance.getWorkflow(ctx, runId, signal);
    // 已结束的运行不报错，返回当前状态
    if (TERMINAL_STATUSES.has(wf.status)) return { runId, status: wf.status };
    await this.o.governance.terminateWorkflow(ctx, runId, `经 MCP 由调用人取消：${reason}`, signal);
    return { runId, status: 'TERMINATED' };
  }

  /** 只有经本服务启动、且由调用人自己启动的运行可以查看和取消；治理服务还会按 _cmaster 再判断一次 */
  private async ownRun(ctx: CallerContext, runId: string): Promise<RunRecord> {
    const run = await this.o.store.findRunByWorkflowId(runId);
    // 系统账号可能与某个人的登录名相同，两者的运行互不可见
    if (!run || run.userId !== ctx.userId || isSystemClientId(run.clientId) !== isSystemClientId(ctx.clientId)) throw new ToolError('not_found', `运行 ${runId} 不存在。`);
    return run;
  }

  private async start(ctx: CallerContext, run: RunRecord, params: Record<string, unknown>, untrusted: UntrustedInfo | undefined, signal?: AbortSignal): Promise<ApplyResult> {
    let workflowId: string;
    try {
      workflowId = await this.o.governance.startWorkflow(
        ctx,
        { name: run.workflowName, version: run.workflowVersion, input: params, correlationId: run.correlationId },
        { planId: run.planId, untrusted: mayReportRequester(ctx) ? untrusted : undefined },
        signal,
      );
    } catch (err) {
      if (err instanceof GovernanceError) {
        // 治理服务明确拒绝：没有启动。删掉运行登记，计划保持已消耗
        await this.o.store.abandonRun(run);
        if (err.code === 'forbidden') {
          throw new ToolError('plan_stale', '生成计划之后，这项能力的开放设置有变化，计划已作废。', '用 plan_capability_run 重新生成计划；如果仍被拒绝，说明能力已关闭。');
        }
        throw err;
      }
      if (err instanceof GovernanceUnavailableError) {
        this.o.logger.warn('start_outcome_unknown', { correlationId: run.correlationId, error: String(err) });
        throw new ToolError('unavailable', '无法确认运行是否已经启动（治理服务没有及时响应）。', RETRY_SAME_KEY);
      }
      throw err;
    }
    const startedAt = this.now();
    await this.o.store.markStarted(run, workflowId, startedAt);
    return { runId: workflowId, workflowId, capabilityId: run.capabilityId, status: 'RUNNING', startedAt: new Date(startedAt).toISOString(), approval: run.approval, replayed: false };
  }

  /** 同一幂等键再次提交 */
  private async resume(ctx: CallerContext, run: RunRecord, input: ApplyInput, signal?: AbortSignal): Promise<ApplyResult> {
    try {
      return await this.resumeInner(ctx, run, input, signal);
    } catch (err) {
      // 这里的「不可用」不能说「没有执行任何变更」：上一次可能已经启动
      if (err instanceof GovernanceUnavailableError) throw new ToolError('unavailable', '暂时无法确认这个幂等键的执行结果（治理服务没有及时响应）。', RETRY_SAME_KEY);
      throw err;
    }
  }

  private async resumeInner(ctx: CallerContext, run: RunRecord, input: ApplyInput, signal?: AbortSignal): Promise<ApplyResult> {
    if (run.planId !== input.planId) {
      throw new ToolError('invalid_params', '同一个幂等键已经用于另一个计划。', '换一个新的 idempotencyKey。');
    }
    if (run.state === 'started' && run.workflowId) return this.replayed(ctx, run, run.workflowId, signal);

    // 上一次启动结果不确定：先问 Conductor 有没有这个 correlationId 的运行
    const found = (await this.o.governance.findByCorrelationId(ctx, run.workflowName, run.correlationId, signal)).find(
      (w) => w.correlationId === undefined || w.correlationId === run.correlationId,
    );
    if (found) {
      await this.o.store.markStarted(run, found.workflowId, found.startTime ?? this.now());
      return this.replayed(ctx, { ...run, startedAt: found.startTime }, found.workflowId, signal, found);
    }
    const now = this.now();
    if (now - run.attemptAt < this.o.staleStartMs) {
      throw new ToolError('unavailable', '用这个幂等键的上一次执行还在处理中。', `${Math.ceil((this.o.staleStartMs - (now - run.attemptAt)) / 1000)} 秒后${RETRY_SAME_KEY}`);
    }
    // 上一次确认没有启动：只有一个请求能接手重试
    if (!(await this.o.store.retakeRun(run, run.attemptAt, now))) {
      throw new ToolError('unavailable', '用这个幂等键的执行正在由另一个请求处理。', `稍后${RETRY_SAME_KEY}`);
    }
    const plan = await this.o.store.findPlan(run.planId);
    if (!plan) throw new ToolError('plan_stale', '计划已被清理。', REPLAN);
    return this.start(ctx, { ...run, attemptAt: now }, plan.params, input.untrusted, signal);
  }

  private async replayed(ctx: CallerContext, run: RunRecord, workflowId: string, signal?: AbortSignal, known?: ConductorWorkflow): Promise<ApplyResult> {
    const wf = known ?? (await this.o.governance.getWorkflow(ctx, workflowId, signal));
    const startedAt = wf.startTime ?? run.startedAt ?? run.createdAt;
    return { runId: workflowId, workflowId, capabilityId: run.capabilityId, status: wf.status, startedAt: new Date(startedAt).toISOString(), approval: run.approval, replayed: true };
  }

  private validate(cap: CapabilityDetail, params: Record<string, unknown>): string[] {
    const cacheKey = `${cap.capabilityId}@${cap.version}:${digestOf(cap.inputSchema)}`;
    let validate = this.validators.get(cacheKey);
    if (!validate) {
      try {
        validate = this.ajv.compile(closedSchema(cap.inputSchema));
      } catch (err) {
        this.o.logger.error('input_schema_invalid', { capabilityId: cap.capabilityId, version: cap.version, error: String(err) });
        throw new ToolError('unavailable', `能力 ${cap.capabilityId} 的输入定义无效，暂时不能运行。`, '联系能力负责人修正 inputSchema。没有执行任何变更。');
      }
      if (this.validators.size >= 500) this.validators.delete(this.validators.keys().next().value!);
      this.validators.set(cacheKey, validate);
    }
    if (validate(params)) return [];
    return (validate.errors ?? []).slice(0, 10).map((e) => {
      const where = e.instancePath ? e.instancePath.slice(1).replaceAll('/', '.') : '参数';
      if (e.keyword === 'additionalProperties') return `不允许的字段 ${String((e.params as { additionalProperty?: string }).additionalProperty)}`;
      if (e.keyword === 'required') return `缺少 ${String((e.params as { missingProperty?: string }).missingProperty)}`;
      if (e.keyword === 'enum') return `${where} 只能是 ${((e.params as { allowedValues?: unknown[] }).allowedValues ?? []).join(' / ')}`;
      return `${where} ${e.message ?? '不符合要求'}`;
    });
  }
}

/** 有可用的入参定义：JSON Schema 对象，声明了 properties（参数可以为空对象，表示不接受参数） */
export function hasInputSchema(schema: unknown): schema is Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const props = (schema as { properties?: unknown }).properties;
  return !!props && typeof props === 'object' && !Array.isArray(props);
}

/**
 * 顶层参数集合默认封闭：没写 additionalProperties 时按 false 处理，只允许 properties 里声明过的参数名。
 * 流程定义（Conductor SchemaDef.data）不用改；SDK 生成的 inputSchema 不带这个 JSON Schema 关键字。
 * 防两类问题：参数名写错被静默忽略、Conductor 改用 inputTemplate 的默认值（例如 evn 写错，env 落回默认环境）；
 * 用没声明、没评审过的参数影响流程（Conductor 不检查任务引用的 ${workflow.input.x} 是否声明过）。
 * 作者明确写了 additionalProperties（true 或子 Schema）时尊重作者的写法。
 */
export function closedSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (Object.hasOwn(schema, 'additionalProperties')) return schema;
  return { ...schema, additionalProperties: false };
}

/** correlationId 只由（用户、客户端、幂等键）决定；不含明文，避免在 Conductor 里暴露幂等键 */
export function correlationIdOf(key: RunKey): string {
  const h = createHash('sha256').update(JSON.stringify([key.userId, key.clientId, key.idempotencyKey])).digest('hex');
  return `mcp-${h.slice(0, 40)}`;
}

function snapshotOf(cap: CapabilityDetail): CapabilitySnapshot {
  const props = (cap.outputSchema?.properties ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const keys = Object.keys(props);
  return {
    capabilityId: cap.capabilityId,
    capabilityVersion: cap.version,
    workflowName: cap.workflowName,
    workflowVersion: cap.workflowVersion,
    riskLevel: cap.riskLevel,
    approval: cap.approval,
    outputKeys: keys,
    untrustedOutputKeys: keys.filter((k) => props[k]?.['x-cmaster-untrusted'] === true),
  };
}

function toView(run: RunRecord, wf: ConductorWorkflow): RunView {
  const view: RunView = {
    runId: wf.workflowId,
    workflowId: wf.workflowId,
    capabilityId: run.capabilityId,
    version: run.capabilityVersion,
    status: wf.status,
    approval: run.approval,
  };
  const started = wf.startTime ?? run.startedAt;
  if (started) view.startedAt = new Date(started).toISOString();
  if (wf.endTime && TERMINAL_STATUSES.has(wf.status)) view.endedAt = new Date(wf.endTime).toISOString();
  if (wf.reasonForIncompletion) view.failureReason = wf.reasonForIncompletion;
  if (wf.output) {
    const output: Record<string, unknown> = {};
    const untrusted: Record<string, unknown> = {};
    for (const k of run.outputKeys) {
      if (!Object.hasOwn(wf.output, k)) continue;
      (run.untrustedOutputKeys.includes(k) ? untrusted : output)[k] = wf.output[k];
    }
    if (Object.keys(output).length) view.output = output;
    if (Object.keys(untrusted).length) view.untrusted = untrusted;
  }
  return view;
}

function summarizeParams(params: Record<string, unknown>): string {
  const text = Object.entries(params)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('，');
  return text.length > 500 ? `${text.slice(0, 500)}…` : text || '无参数';
}
