import { randomUUID } from 'node:crypto';
import {
  type CallerContext,
  type CapabilityDetail,
  type ConductorWorkflow,
  type GovernanceClient,
  type KillSwitchState,
  type SearchCapabilitiesRequest,
  type SearchCapabilitiesResponse,
  type StartExtra,
  type StartWorkflowRequest,
  type UntrustedInfo,
  GovernanceError,
  GovernanceUnavailableError,
  TERMINAL_STATUSES,
  mayReportRequester,
} from './types.js';

/**
 * 治理服务的内存模拟实现：开发、测试与演示用。
 *
 * 模拟的规则与设计一致：开放清单按用户与客户端过滤；共享客户端只能用允许共享的能力；
 * 能力可以排除 DCR 客户端；L3 不开放。运行按 Conductor 原生形式启动，治理服务写入 _cmaster；
 * 只有发起人能查看与终止自己的运行。
 */

export interface MockCapability extends CapabilityDetail {
  allowShared: boolean;
  clientTypes: Array<'registered' | 'cimd' | 'dcr'>;
  /** 开放给哪些系统账号；默认不开放给任何系统（设计 4.9） */
  systemAccounts?: string[];
  /** 开放给哪些用户；不填表示所有用户（模拟「按组织开放」） */
  users?: string[];
  exposed: boolean;
}

export interface MockWorkflow extends ConductorWorkflow {
  workflowName: string;
  workflowVersion: number;
  correlationId: string;
  input: Record<string, unknown>;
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
      properties: {
        restarted: { type: 'integer' },
        changeTicket: { type: 'string' },
        ticketComment: { type: 'string', 'x-cmaster-untrusted': true, description: '变更单上的备注（外部系统文本）' },
      },
    },
    approval: 'in_workflow',
    workflowName: 'app_ops_restart_service',
    workflowVersion: 1,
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
    workflowVersion: 1,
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
    workflowVersion: 1,
    allowShared: true,
    clientTypes: ['registered', 'cimd', 'dcr'],
    exposed: true,
  },
];

export class MockGovernanceClient implements GovernanceClient {
  readonly capabilities: Map<string, MockCapability>;
  readonly workflows = new Map<string, MockWorkflow>();
  private readonly adminUsers: Set<string>;
  private readonly now: () => number;
  killSwitches: KillSwitchState = {
    version: 1,
    global: { active: false, keepReadOnly: true },
    clientIds: [],
    userIds: [],
    capabilityIds: [],
  };
  /** 故障注入：为 true 时所有接口抛「不可用」 */
  unavailable = false;
  /** 故障注入：下一次启动实际成功，但响应丢失（MCP 服务看到的是「不可用」） */
  loseNextStartResponse = false;
  /** 记录收到的调用，测试用来断言请求内容 */
  readonly calls: Array<{ op: string; ctx?: CallerContext; untrusted?: UntrustedInfo; request?: StartWorkflowRequest }> = [];

  constructor(options: MockGovernanceOptions = {}) {
    this.capabilities = new Map((options.capabilities ?? DEFAULT_MOCK_CAPABILITIES).map((c) => [c.capabilityId, structuredClone(c)]));
    this.adminUsers = new Set(options.adminUsers ?? ['admin']);
    this.now = options.now ?? Date.now;
  }

  /** 修改开放清单（模拟管理员关闭某项能力），之后已生成的计划启动时被拒绝 */
  setExposed(capabilityId: string, exposed: boolean) {
    const cap = this.capabilities.get(capabilityId);
    if (!cap) throw new Error(`unknown capability ${capabilityId}`);
    cap.exposed = exposed;
  }

  /** 模拟流程推进（测试用） */
  finish(workflowId: string, status: ConductorWorkflow['status'], output?: Record<string, unknown>, reason?: string) {
    const wf = this.workflows.get(workflowId);
    if (!wf) throw new Error(`unknown workflow ${workflowId}`);
    Object.assign(wf, { status, output, reasonForIncompletion: reason, endTime: this.now() });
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
    const cap = this.capabilities.get(capabilityId);
    if (!cap || !this.isOpenTo(cap, ctx)) {
      throw new GovernanceError({
        code: 'not_found',
        message: `能力 ${capabilityId} 没有开放给你，或者不存在。`,
        nextStep: '用 search_capabilities 查看你可以使用的能力。',
      });
    }
    const { allowShared: _s, clientTypes: _t, users: _u, systemAccounts: _a, exposed: _e, ...detail } = cap;
    return structuredClone(detail);
  }

  /** POST /api/workflow：按调用人重新判断开放清单与急停，丢弃入参里的 _cmaster，写入 _cmaster 后启动 */
  async startWorkflow(ctx: CallerContext, req: StartWorkflowRequest, extra: StartExtra): Promise<string> {
    const untrusted = extra.untrusted;
    this.enter('startWorkflow', ctx, { untrusted, request: structuredClone(req) });
    const cap = [...this.capabilities.values()].find((c) => c.workflowName === req.name && c.workflowVersion === req.version);
    if (!cap || !this.isOpenTo(cap, ctx)) {
      throw new GovernanceError({ code: 'forbidden', message: `流程 ${req.name} v${req.version} 没有经 MCP 开放给你。` });
    }
    if (this.killSwitches.capabilityIds.includes(cap.capabilityId)) {
      throw new GovernanceError({ code: 'frozen', message: `能力 ${cap.capabilityId} 已被急停。`, nextStep: '等管理员解除急停后再试。' });
    }
    if (Object.hasOwn(req.input, '_cmaster')) {
      throw new GovernanceError({ code: 'invalid_params', message: '入参不能包含 _cmaster。' });
    }
    const workflowId = randomUUID();
    const startTime = this.now();
    const u = mayReportRequester(ctx) ? cleanUntrusted(untrusted) : undefined;
    this.workflows.set(workflowId, {
      workflowId,
      workflowName: req.name,
      workflowVersion: req.version,
      correlationId: req.correlationId,
      status: 'RUNNING',
      startTime,
      // 模拟治理服务写入 _cmaster（设计 6.2）：调用人只来自 X-User-Info 与请求头
      input: {
        ...structuredClone(req.input),
        _cmaster: {
          v: 1,
          caller: { type: callerType(ctx), userId: ctx.userId, buId: ctx.buId, structId: ctx.structId },
          via: { channel: 'mcp', clientId: ctx.clientId, clientName: ctx.clientName, grantId: ctx.grantId, shared: ctx.shared },
          untrusted: { requester: u?.requester ?? null, conversationId: u?.conversationId ?? null },
          requestId: ctx.requestId,
          planId: extra.planId,
          startedAt: new Date(startTime).toISOString(),
        },
      },
    });
    if (this.loseNextStartResponse) {
      this.loseNextStartResponse = false;
      throw new GovernanceUnavailableError('模拟：启动后响应丢失');
    }
    return workflowId;
  }

  async getWorkflow(ctx: CallerContext, workflowId: string): Promise<ConductorWorkflow> {
    this.enter('getWorkflow', ctx);
    const { input: _i, ...view } = this.ownWorkflow(ctx, workflowId);
    return structuredClone(view);
  }

  async findByCorrelationId(ctx: CallerContext, workflowName: string, correlationId: string): Promise<ConductorWorkflow[]> {
    this.enter('findByCorrelationId', ctx);
    return [...this.workflows.values()]
      .filter((w) => w.workflowName === workflowName && w.correlationId === correlationId && isCaller(w, ctx))
      .map(({ input: _i, ...view }) => structuredClone(view));
  }

  async terminateWorkflow(ctx: CallerContext, workflowId: string, reason: string): Promise<void> {
    this.enter('terminateWorkflow', ctx);
    const wf = this.ownWorkflow(ctx, workflowId);
    if (TERMINAL_STATUSES.has(wf.status)) return;
    Object.assign(wf, { status: 'TERMINATED', endTime: this.now(), reasonForIncompletion: reason });
  }

  async getKillSwitches(): Promise<KillSwitchState> {
    this.enter('getKillSwitches');
    return structuredClone(this.killSwitches);
  }

  async getAdminRoles(userId: string): Promise<string[]> {
    this.enter('getAdminRoles');
    return this.adminUsers.has(userId) ? ['cmaster_admin'] : [];
  }

  private enter(op: string, ctx?: CallerContext, extra: { untrusted?: UntrustedInfo; request?: StartWorkflowRequest } = {}) {
    this.calls.push({ op, ctx, ...extra });
    if (this.unavailable) throw new GovernanceUnavailableError('模拟：治理服务不可用');
  }

  private ownWorkflow(ctx: CallerContext, workflowId: string): MockWorkflow {
    const wf = this.workflows.get(workflowId);
    // 只有发起人能查看与终止（按 _cmaster.caller 判断）
    if (!wf || !isCaller(wf, ctx)) throw new GovernanceError({ code: 'not_found', message: `运行 ${workflowId} 不存在。` });
    return wf;
  }

  private isOpenTo(cap: MockCapability, ctx: CallerContext): boolean {
    if (!cap.exposed) return false;
    // 系统账号没有组织信息，只看这项能力是否点名开放给它
    if (ctx.registration === 'system') return cap.systemAccounts?.includes(ctx.userId) ?? false;
    if (cap.users && !cap.users.includes(ctx.userId)) return false;
    if (ctx.shared && !cap.allowShared) return false;
    if (!cap.clientTypes.includes(ctx.registration)) return false;
    return true;
  }
}

const callerType = (ctx: CallerContext) => (ctx.registration === 'system' ? 'system' : 'user');

/** 发起人判断：类型与账号都一致（系统账号可能与某个人的登录名相同） */
function isCaller(wf: MockWorkflow, ctx: CallerContext): boolean {
  const caller = (wf.input._cmaster as { caller?: { type?: string; userId?: string } } | undefined)?.caller;
  return caller?.userId === ctx.userId && caller.type === callerType(ctx);
}

function cleanUntrusted(u?: UntrustedInfo): UntrustedInfo | undefined {
  if (!u) return undefined;
  return {
    requester: typeof u.requester === 'string' ? u.requester.slice(0, 200) : undefined,
    conversationId: typeof u.conversationId === 'string' ? u.conversationId.slice(0, 200) : undefined,
  };
}
