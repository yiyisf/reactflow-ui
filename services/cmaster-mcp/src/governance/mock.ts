import { randomUUID } from 'node:crypto';
import { digestOf } from '../audit/canonical.js';
import {
  type ApplyPlanRequest,
  type ApplyPlanResponse,
  type CallerContext,
  type CancelRunResponse,
  type CapabilityDetail,
  type CreatePlanRequest,
  type GovernanceClient,
  type KillSwitchState,
  type PlanResponse,
  type RunView,
  type SearchCapabilitiesRequest,
  type SearchCapabilitiesResponse,
  type UntrustedInfo,
  type WorkflowExplanation,
  GovernanceError,
  GovernanceUnavailableError,
} from './types.js';

/**
 * 治理服务的内存模拟实现：开发、测试与演示用。
 *
 * 模拟的规则与设计一致：开放清单按用户与客户端过滤；共享客户端只能用允许共享的能力；
 * 能力可以排除 DCR 客户端；L3 不开放；计划 30 分钟失效；apply 按幂等键返回同一运行；
 * 带内置审批的能力启动后停在「等待审批」。
 */

export interface MockCapability extends CapabilityDetail {
  workflowName: string;
  allowShared: boolean;
  clientTypes: Array<'registered' | 'cimd' | 'dcr'>;
  /** 开放给哪些用户；不填表示所有用户（模拟「按组织开放」） */
  users?: string[];
  exposed: boolean;
}

interface MockPlan {
  planId: string;
  planDigest: string;
  capabilityId: string;
  version: number;
  userId: string;
  clientId: string;
  params: Record<string, unknown>;
  expiresAt: number;
  openListVersion: number;
}

interface MockRun extends RunView {
  userId: string;
  planId: string;
  untrusted?: Record<string, unknown>;
  cmaster: Record<string, unknown>;
}

export interface MockGovernanceOptions {
  capabilities?: MockCapability[];
  adminUsers?: string[];
  now?: () => number;
}

export const DEFAULT_MOCK_CAPABILITIES: MockCapability[] = [
  {
    capabilityId: 'app-ops.restart-service',
    version: 3,
    title: '重启应用服务实例',
    summary: '按应用与环境滚动重启服务实例；流程内有变更前置审批。',
    domain: 'app-ops',
    riskLevel: 'L2',
    sideEffects: { kind: 'write', reversible: true, note: '滚动重启，不丢数据' },
    description:
      '滚动重启指定应用在指定环境的服务实例。环境是否允许由流程配置决定；生产环境需要变更前置审批，审批在流程内完成。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appId', 'env'],
      properties: {
        appId: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,62}$', description: '应用 ID' },
        env: { type: 'string', enum: ['TEST', 'PROD'], description: '环境' },
        batchSize: { type: 'integer', minimum: 1, maximum: 10, default: 1, description: '每批重启的实例数' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { restarted: { type: 'integer' }, changeTicket: { type: 'string' } },
    },
    approval: 'in_workflow',
    workflowName: 'app_ops_restart_service',
    allowShared: true,
    clientTypes: ['registered', 'cimd', 'dcr'],
    exposed: true,
  },
  {
    capabilityId: 'app-ops.scale-out',
    version: 2,
    title: '应用扩容',
    summary: '为应用增加实例数；流程内有变更前置审批。',
    domain: 'app-ops',
    riskLevel: 'L2',
    sideEffects: { kind: 'write', reversible: true, rollbackCapabilityId: 'app-ops.scale-in' },
    description: '按应用与环境把实例数增加到目标值，上限由流程控制。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appId', 'env', 'replicas'],
      properties: {
        appId: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,62}$' },
        env: { type: 'string', enum: ['TEST', 'PROD'] },
        replicas: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
    approval: 'in_workflow',
    workflowName: 'app_ops_scale_out',
    allowShared: false,
    clientTypes: ['registered', 'cimd'],
    exposed: true,
  },
  {
    capabilityId: 'app-ops.query-instances',
    version: 1,
    title: '查询应用实例',
    summary: '只读：列出应用在某个环境的实例与健康状态。',
    domain: 'app-ops',
    riskLevel: 'L0',
    sideEffects: { kind: 'read', reversible: true },
    description: '列出应用在指定环境的实例、版本与健康状态。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appId', 'env'],
      properties: {
        appId: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,62}$' },
        env: { type: 'string', enum: ['TEST', 'PROD'] },
      },
    },
    approval: 'none',
    workflowName: 'app_ops_query_instances',
    allowShared: true,
    clientTypes: ['registered', 'cimd', 'dcr'],
    exposed: true,
  },
];

const PLAN_TTL_MS = 30 * 60 * 1000;

export class MockGovernanceClient implements GovernanceClient {
  readonly capabilities: Map<string, MockCapability>;
  readonly plans = new Map<string, MockPlan>();
  readonly runs = new Map<string, MockRun>();
  private readonly idempotency = new Map<string, string>();
  private readonly adminUsers: Set<string>;
  private readonly now: () => number;
  openListVersion = 1;
  killSwitches: KillSwitchState = {
    version: 1,
    global: { active: false, keepReadOnly: true },
    clientIds: [],
    userIds: [],
    capabilityIds: [],
  };
  /** 故障注入：为 true 时所有接口抛「不可用」 */
  unavailable = false;
  /** 记录收到的调用上下文，测试用来断言请求头内容 */
  readonly calls: Array<{ op: string; ctx?: CallerContext }> = [];

  constructor(options: MockGovernanceOptions = {}) {
    this.capabilities = new Map((options.capabilities ?? DEFAULT_MOCK_CAPABILITIES).map((c) => [c.capabilityId, structuredClone(c)]));
    this.adminUsers = new Set(options.adminUsers ?? ['admin']);
    this.now = options.now ?? Date.now;
  }

  /** 修改开放清单（模拟管理员关闭某项能力），之后已生成的计划执行时返回 plan_stale */
  setExposed(capabilityId: string, exposed: boolean) {
    const cap = this.capabilities.get(capabilityId);
    if (!cap) throw new Error(`unknown capability ${capabilityId}`);
    cap.exposed = exposed;
    this.openListVersion += 1;
  }

  async searchCapabilities(ctx: CallerContext, req: SearchCapabilitiesRequest): Promise<SearchCapabilitiesResponse> {
    this.enter('searchCapabilities', ctx);
    const q = req.query?.trim().toLowerCase();
    const visible = [...this.capabilities.values()].filter((c) => this.isOpenTo(c, ctx));
    const matched = visible.filter(
      (c) =>
        (!req.domain || c.domain === req.domain) &&
        (!q || c.title.toLowerCase().includes(q) || c.summary.toLowerCase().includes(q) || c.capabilityId.includes(q)),
    );
    const limit = Math.min(Math.max(req.limit ?? 20, 1), 50);
    const start = req.cursor ? Number.parseInt(req.cursor, 10) || 0 : 0;
    const page = matched.slice(start, start + limit);
    return {
      items: page.map(({ capabilityId, version, title, summary, domain, riskLevel, sideEffects }) => ({
        capabilityId,
        version,
        title,
        summary,
        domain,
        riskLevel,
        sideEffects,
      })),
      nextCursor: start + limit < matched.length ? String(start + limit) : undefined,
    };
  }

  async getCapability(ctx: CallerContext, capabilityId: string): Promise<CapabilityDetail> {
    this.enter('getCapability', ctx);
    const cap = this.visibleCapability(ctx, capabilityId);
    const { workflowName: _w, allowShared: _s, clientTypes: _t, users: _u, exposed: _e, ...detail } = cap;
    return structuredClone(detail);
  }

  async createPlan(ctx: CallerContext, req: CreatePlanRequest): Promise<PlanResponse> {
    this.enter('createPlan', ctx);
    const cap = this.capabilities.get(req.capabilityId);
    if (!cap || !this.isOpenTo(cap, ctx)) {
      // 不透露调用方无权看到的能力是否存在（设计 5.1）
      return {
        status: 'denied',
        reasonCode: 'forbidden',
        message: `能力 ${req.capabilityId} 没有开放给你，或者不存在。`,
        nextStep: '用 search_capabilities 查看你可以使用的能力；需要开通时联系能力负责人。',
      };
    }
    if (cap.riskLevel === 'L3') {
      return { status: 'denied', reasonCode: 'forbidden', message: 'L3 能力在 v1.5.0 之前不经 MCP 开放。' };
    }
    if (req.version !== undefined && req.version !== cap.version) {
      throw new GovernanceError({
        code: 'invalid_params',
        message: `能力 ${cap.capabilityId} 当前开放的版本是 ${cap.version}，不是 ${req.version}。`,
        nextStep: '不传 version，或用 describe_capability 查看当前版本。',
      });
    }
    const problems = validateParams(cap.inputSchema, req.params);
    if (problems.length) {
      throw new GovernanceError({ code: 'invalid_params', message: `参数不符合能力的输入定义：${problems.join('；')}`, nextStep: '按 describe_capability 返回的 inputSchema 修改参数后重新生成计划。' });
    }
    const planId = `plan_${randomUUID()}`;
    const expiresAt = this.now() + PLAN_TTL_MS;
    const planDigest = digestOf({
      capabilityId: cap.capabilityId,
      version: cap.version,
      params: req.params,
      riskLevel: cap.riskLevel,
      openListVersion: this.openListVersion,
      userId: ctx.userId,
      clientId: ctx.clientId,
    });
    this.plans.set(planId, {
      planId,
      planDigest,
      capabilityId: cap.capabilityId,
      version: cap.version,
      userId: ctx.userId,
      clientId: ctx.clientId,
      params: structuredClone(req.params),
      expiresAt,
      openListVersion: this.openListVersion,
    });
    return {
      status: 'ready',
      planId,
      planDigest,
      capabilityId: cap.capabilityId,
      version: cap.version,
      riskLevel: cap.riskLevel,
      expiresAt: new Date(expiresAt).toISOString(),
      summary: `${cap.title}：${summarizeParams(req.params)}`,
      approval: cap.approval,
    };
  }

  async applyPlan(ctx: CallerContext, planId: string, req: ApplyPlanRequest): Promise<ApplyPlanResponse> {
    this.enter('applyPlan', ctx);
    // 先查幂等键：计划执行后即被消耗，重复提交仍要返回第一次的运行
    const idemKey = `${ctx.userId}|${ctx.clientId}|${req.idempotencyKey}`;
    const existing = this.idempotency.get(idemKey);
    if (existing) {
      const run = this.runs.get(existing)!;
      if (run.planId !== planId) {
        throw new GovernanceError({ code: 'invalid_params', message: '同一个幂等键已经用于另一个计划。', nextStep: '换一个新的 idempotencyKey。' });
      }
      return { runId: run.runId, workflowId: run.workflowId, status: run.status, startedAt: run.startedAt, replayed: true };
    }
    const plan = this.plans.get(planId);
    if (!plan || plan.userId !== ctx.userId || plan.clientId !== ctx.clientId) {
      throw new GovernanceError({ code: 'not_found', message: `计划 ${planId} 不存在或已执行。`, nextStep: '用 plan_capability_run 重新生成计划。' });
    }
    if (req.planDigest !== plan.planDigest) {
      throw new GovernanceError({ code: 'plan_stale', message: '计划内容与生成时不一致。', nextStep: '用 plan_capability_run 重新生成计划。' });
    }
    if (this.now() > plan.expiresAt) {
      throw new GovernanceError({ code: 'plan_stale', message: '计划已超过 30 分钟，已失效。', nextStep: '用 plan_capability_run 重新生成计划。' });
    }
    const cap = this.capabilities.get(plan.capabilityId);
    if (!cap || !this.isOpenTo(cap, ctx)) {
      throw new GovernanceError({ code: 'plan_stale', message: '生成计划之后，这项能力的开放设置有变化，计划已作废。', nextStep: '用 plan_capability_run 重新生成计划；如果仍被拒绝，说明能力已关闭。' });
    }
    if (this.killSwitches.capabilityIds.includes(cap.capabilityId)) {
      throw new GovernanceError({ code: 'frozen', message: `能力 ${cap.capabilityId} 已被急停。`, nextStep: '等管理员解除急停后再试。' });
    }
    const runId = `run_${randomUUID()}`;
    const startedAt = new Date(this.now()).toISOString();
    const untrusted = ctx.shared ? cleanUntrusted(req.untrusted) : undefined;
    const run: MockRun = {
      runId,
      workflowId: `wf_${randomUUID()}`,
      capabilityId: cap.capabilityId,
      version: cap.version,
      status: cap.approval === 'in_workflow' ? 'PAUSED' : 'RUNNING',
      waitingFor: cap.approval === 'in_workflow' ? 'approval' : undefined,
      startedAt,
      userId: ctx.userId,
      planId,
      // 模拟治理服务写入 _cmaster（设计 6.2）：调用人只来自请求头，入参里的同名字段丢弃
      cmaster: {
        v: 1,
        caller: { userId: ctx.userId },
        via: { channel: 'mcp', clientId: ctx.clientId, clientName: ctx.clientName, grantId: ctx.grantId, shared: ctx.shared },
        untrusted: { requester: untrusted?.requester ?? null, conversationId: untrusted?.conversationId ?? null },
        requestId: ctx.requestId,
        planId,
        startedAt,
      },
    };
    this.runs.set(runId, run);
    this.idempotency.set(idemKey, runId);
    this.plans.delete(planId);
    return { runId, workflowId: run.workflowId, status: run.status, startedAt, replayed: false };
  }

  async getRun(ctx: CallerContext, runId: string): Promise<RunView> {
    this.enter('getRun', ctx);
    const run = this.runs.get(runId);
    if (!run || run.userId !== ctx.userId) {
      throw new GovernanceError({ code: 'not_found', message: `运行 ${runId} 不存在。` });
    }
    const { userId: _u, planId: _p, cmaster: _c, ...view } = run;
    return structuredClone(view);
  }

  async cancelRun(ctx: CallerContext, runId: string): Promise<CancelRunResponse> {
    this.enter('cancelRun', ctx);
    const run = this.runs.get(runId);
    if (!run || run.userId !== ctx.userId) {
      throw new GovernanceError({ code: 'not_found', message: `运行 ${runId} 不存在。` });
    }
    if (run.status === 'RUNNING' || run.status === 'PAUSED' || run.status === 'PENDING') {
      run.status = 'TERMINATED';
      run.waitingFor = undefined;
      run.endedAt = new Date(this.now()).toISOString();
      run.failureReason = '由调用人通过 MCP 取消';
    }
    return { runId, status: run.status };
  }

  async explainWorkflow(ctx: CallerContext, name: string): Promise<WorkflowExplanation> {
    this.enter('explainWorkflow', ctx);
    const cap = [...this.capabilities.values()].find((c) => c.workflowName === name && this.isOpenTo(c, ctx));
    if (!cap) throw new GovernanceError({ code: 'not_found', message: `流程 ${name} 不存在，或没有开放给你。` });
    return {
      name,
      version: cap.version,
      summary: cap.description,
      steps: [
        { ref: 'check_permission', type: 'HTTP', description: '读取 _cmaster.caller，检查调用人对该应用的操作权限；不通过时以明确原因结束' },
        ...(cap.approval === 'in_workflow' ? [{ ref: 'change_approval', type: 'HUMAN', description: '变更前置审批（在专用审批系统中完成）' }] : []),
        { ref: 'execute', type: 'SUB_WORKFLOW', description: cap.summary },
      ],
    };
  }

  async getKillSwitches(): Promise<KillSwitchState> {
    this.enter('getKillSwitches');
    return structuredClone(this.killSwitches);
  }

  async getAdminRoles(userId: string): Promise<string[]> {
    this.enter('getAdminRoles');
    return this.adminUsers.has(userId) ? ['cmaster_admin'] : [];
  }

  private enter(op: string, ctx?: CallerContext) {
    this.calls.push({ op, ctx });
    if (this.unavailable) throw new GovernanceUnavailableError('模拟：治理服务不可用');
  }

  private isOpenTo(cap: MockCapability, ctx: CallerContext): boolean {
    if (!cap.exposed) return false;
    if (cap.users && !cap.users.includes(ctx.userId)) return false;
    if (ctx.shared && !cap.allowShared) return false;
    if (!cap.clientTypes.includes(ctx.registration)) return false;
    return true;
  }

  private visibleCapability(ctx: CallerContext, id: string): MockCapability {
    const cap = this.capabilities.get(id);
    if (!cap || !this.isOpenTo(cap, ctx)) {
      throw new GovernanceError({
        code: 'not_found',
        message: `能力 ${id} 没有开放给你，或者不存在。`,
        nextStep: '用 search_capabilities 查看你可以使用的能力。',
      });
    }
    return cap;
  }
}

function cleanUntrusted(u?: UntrustedInfo): UntrustedInfo | undefined {
  if (!u) return undefined;
  return {
    requester: typeof u.requester === 'string' ? u.requester.slice(0, 200) : undefined,
    conversationId: typeof u.conversationId === 'string' ? u.conversationId.slice(0, 200) : undefined,
  };
}

function summarizeParams(params: Record<string, unknown>): string {
  return Object.entries(params)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('，');
}

/** 模拟治理服务的严格 Schema 校验：只覆盖模拟能力用到的关键字 */
function validateParams(schema: Record<string, unknown>, params: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (schema.required ?? []) as string[];
  for (const key of required) if (!(key in params)) problems.push(`缺少 ${key}`);
  for (const [key, value] of Object.entries(params)) {
    const p = props[key];
    if (!p) {
      problems.push(`不允许的字段 ${key}`);
      continue;
    }
    if (p.type === 'string') {
      if (typeof value !== 'string') problems.push(`${key} 应为字符串`);
      else {
        if (Array.isArray(p.enum) && !p.enum.includes(value)) problems.push(`${key} 只能是 ${(p.enum as string[]).join(' / ')}`);
        if (typeof p.pattern === 'string' && !new RegExp(p.pattern).test(value)) problems.push(`${key} 格式不对`);
      }
    } else if (p.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) problems.push(`${key} 应为整数`);
      else {
        if (typeof p.minimum === 'number' && value < p.minimum) problems.push(`${key} 不能小于 ${p.minimum}`);
        if (typeof p.maximum === 'number' && value > p.maximum) problems.push(`${key} 不能大于 ${p.maximum}`);
      }
    }
  }
  return problems;
}
