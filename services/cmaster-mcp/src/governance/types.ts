/**
 * 治理服务内部接口 /internal/mcp/* 的约定（设计 3.3）。
 *
 * 这是 MCP 服务与治理服务（Java）对齐的唯一来源：字段改动要同步治理服务团队，
 * 并更新 docs/v1.4.0-server-m1-plan.md「治理服务内部接口约定」。
 *
 * 治理服务不以 MCP 服务的判断为准：每个接口都要按请求头里的用户重新判断开放清单（设计 3.4.2 第 4 条）。
 */

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type ClientRegistration = 'registered' | 'cimd' | 'dcr';

/** MCP 服务从已校验的访问令牌里取出的调用上下文；只由 MCP 服务写入请求头 */
export interface CallerContext {
  userId: string;
  clientId: string;
  clientName?: string;
  registration: ClientRegistration;
  /** 共享客户端（团队数字人，设计 4.7） */
  shared: boolean;
  grantId: string;
  scopes: string[];
  tokenJti: string;
  requestId: string;
  /** W3C traceparent，串起两个服务的审计（设计 11.6） */
  traceparent?: string;
}

/** 平台自报、未经核实的信息（只在共享客户端时传），只写入 _cmaster.untrusted 与审计 */
export interface UntrustedInfo {
  requester?: string;
  conversationId?: string;
}

export interface CapabilitySideEffects {
  kind: 'read' | 'write' | 'delete';
  reversible: boolean;
  rollbackCapabilityId?: string;
  note?: string;
}

export interface CapabilitySummary {
  capabilityId: string;
  version: number;
  title: string;
  /** 一句话说明（给模型看，由 CMASTER 维护） */
  summary: string;
  domain?: string;
  riskLevel: RiskLevel;
  sideEffects?: CapabilitySideEffects;
}

export interface CapabilityDetail extends CapabilitySummary {
  /** 给模型看的完整说明 */
  description: string;
  /** 严格模式的 JSON Schema（additionalProperties: false） */
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** 审批方式：首批流程内置变更前置审批（设计 7.2） */
  approval: 'in_workflow' | 'none';
  /** 能否在计划之外直接查询的提示，例如「运行通常需要 5 分钟」 */
  notes?: string[];
}

export interface SearchCapabilitiesRequest {
  query?: string;
  domain?: string;
  cursor?: string;
  limit?: number;
}

export interface SearchCapabilitiesResponse {
  items: CapabilitySummary[];
  nextCursor?: string;
}

export interface CreatePlanRequest {
  capabilityId: string;
  /** 不传时用开放清单允许的当前版本 */
  version?: number;
  params: Record<string, unknown>;
}

export type PlanResponse =
  | {
      status: 'ready';
      planId: string;
      /** RFC 8785 规范化后的 SHA-256（设计 3.4.4（5）） */
      planDigest: string;
      capabilityId: string;
      version: number;
      riskLevel: RiskLevel;
      expiresAt: string;
      /** 给人和模型看的计划摘要，例如「在 TEST 重启 order-service 的 2 个实例」 */
      summary: string;
      approval: 'in_workflow' | 'none';
    }
  | {
      status: 'denied';
      reasonCode: GovernanceErrorCode;
      message: string;
      nextStep?: string;
    };

/**
 * 执行计划。治理服务的处理顺序：
 * 1. 先按（用户、客户端、幂等键）查已有运行，有则直接返回（replayed: true），即使计划已被消耗；
 *    同一幂等键用于另一个计划时返回 invalid_params；
 * 2. 再校验计划存在、属于当前用户与客户端、未过期、planDigest 一致、开放清单仍允许，否则 plan_stale / not_found；
 * 3. 创建运行上下文、写入 _cmaster、启动 Conductor 运行，原子完成。
 */
export interface ApplyPlanRequest {
  idempotencyKey: string;
  planDigest: string;
  untrusted?: UntrustedInfo;
}

/** CMASTER 运行状态（与 SDK 的状态映射一致：运行中 / 成功 / 失败 / 已超时 / 已终止 / 等待中） */
export type RunStatus = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'TERMINATED' | 'PAUSED' | 'PENDING';

export interface ApplyPlanResponse {
  runId: string;
  workflowId: string;
  status: RunStatus;
  startedAt: string;
  /** 同一幂等键重复提交时为 true，返回的是第一次的运行 */
  replayed: boolean;
}

export interface RunView {
  runId: string;
  workflowId: string;
  capabilityId: string;
  version: number;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  /** 停在流程内的审批步骤（设计 7.2） */
  waitingFor?: 'approval';
  /** 按能力的输出披露规则过滤、打码后的输出 */
  output?: Record<string, unknown>;
  /** 流程级失败原因，例如权限检查 TERMINATE 的原因，原样返回（设计 6.3） */
  failureReason?: string;
  /** 来自外部系统、未经核实的文本（工单内容、任务日志摘要等） */
  untrusted?: Record<string, unknown>;
}

export interface CancelRunResponse {
  runId: string;
  status: RunStatus;
}

export interface WorkflowExplanation {
  name: string;
  version: number;
  summary: string;
  steps: Array<{ ref: string; type: string; description: string }>;
}

export interface KillSwitchState {
  /** 单调递增的版本号，便于判断是否有变化 */
  version: number;
  global: { active: boolean; keepReadOnly: boolean };
  clientIds: string[];
  userIds: string[];
  capabilityIds: string[];
}

/** 设计第 8 节的错误码，加上 not_found、invalid_params */
export type GovernanceErrorCode =
  | 'forbidden'
  | 'plan_stale'
  | 'quota_exceeded'
  | 'budget_exhausted'
  | 'frozen'
  | 'channel_disabled'
  | 'not_found'
  | 'invalid_params';

export interface GovernanceErrorBody {
  code: GovernanceErrorCode;
  message: string;
  nextStep?: string;
}

/** 治理服务返回的业务错误（4xx） */
export class GovernanceError extends Error {
  readonly code: GovernanceErrorCode;
  readonly nextStep?: string;
  constructor(body: GovernanceErrorBody) {
    super(body.message);
    this.name = 'GovernanceError';
    this.code = body.code;
    this.nextStep = body.nextStep;
  }
}

/** 治理服务不可用（5xx、超时、网络错误、响应格式不对）：写操作一律拒绝（设计 3.2「失败时关闭」） */
export class GovernanceUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GovernanceUnavailableError';
  }
}

export interface GovernanceClient {
  searchCapabilities(ctx: CallerContext, req: SearchCapabilitiesRequest, signal?: AbortSignal): Promise<SearchCapabilitiesResponse>;
  getCapability(ctx: CallerContext, capabilityId: string, signal?: AbortSignal): Promise<CapabilityDetail>;
  createPlan(ctx: CallerContext, req: CreatePlanRequest, signal?: AbortSignal): Promise<PlanResponse>;
  applyPlan(ctx: CallerContext, planId: string, req: ApplyPlanRequest, signal?: AbortSignal): Promise<ApplyPlanResponse>;
  getRun(ctx: CallerContext, runId: string, signal?: AbortSignal): Promise<RunView>;
  cancelRun(ctx: CallerContext, runId: string, reason: string, signal?: AbortSignal): Promise<CancelRunResponse>;
  explainWorkflow(ctx: CallerContext, name: string, signal?: AbortSignal): Promise<WorkflowExplanation>;
  /** 服务级调用，不带用户上下文 */
  getKillSwitches(signal?: AbortSignal): Promise<KillSwitchState>;
  getAdminRoles(userId: string, signal?: AbortSignal): Promise<string[]>;
}
