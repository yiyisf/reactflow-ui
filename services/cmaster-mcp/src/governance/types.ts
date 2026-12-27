/**
 * MCP 服务与治理服务（Java）的接口约定。
 *
 * 治理服务只负责流程规范治理与权限判断：
 * - 能力检索与说明：/internal/mcp/capabilities/*（按开放清单过滤）；
 * - 运行：沿用 Conductor OSS 的路径与报文（/api/workflow…），治理服务在同样的路径上做权限判断、写入 _cmaster 后转给 Conductor；
 * - 急停状态、管理员角色。
 * 计划、幂等与运行记录在 MCP 服务内（src/plans/），治理服务不需要知道。
 *
 * 字段改动要同步治理服务团队，并更新 docs/design/v1.4.0-治理服务配合改造.md。
 * 治理服务不以 MCP 服务的判断为准：每个接口都要按 X-User-Info 里的用户重新判断开放清单（设计 3.4.2 第 4 条）。
 */

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';
/** 走 OAuth 授权的客户端的注册方式 */
export type OAuthRegistration = 'registered' | 'cimd' | 'dcr';
/** system：业务系统的 OpenAPI 账号，经网关 AK/SK 认证（设计 4.9） */
export type ClientRegistration = OAuthRegistration | 'system';
/** 组织标识：按认证服务返回的原样传给治理服务（字符串或数字） */
export type OrgId = string | number;

/** MCP 服务从已校验的访问令牌里取出的调用上下文；只由 MCP 服务写入请求头 */
export interface CallerContext {
  /** 登录名（X-User-Info.loginName），也是访问令牌的 sub */
  userId: string;
  /** 所属事业部（X-User-Info.buId），登录时由认证服务给出；系统账号为空字符串 */
  buId: OrgId;
  /** 所属组织（X-User-Info.structId），治理服务据此判断权限；系统账号为空字符串，治理服务按账号判断 */
  structId: OrgId;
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

/** 平台自报、未经核实的信息（只在共享客户端与系统账号时传），只写入 _cmaster.untrusted 与审计 */
export interface UntrustedInfo {
  requester?: string;
  conversationId?: string;
}

/** 能否携带平台自报的请求人：拿不到或不核实真实用户的两类调用方 */
export const mayReportRequester = (ctx: Pick<CallerContext, 'shared' | 'registration'>) => ctx.shared || ctx.registration === 'system';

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
  /** 给模型的补充说明，例如「运行通常需要 5 分钟」 */
  notes?: string[];
  /** 能力对应的 Conductor 流程名与版本（启动运行时用） */
  workflowName: string;
  workflowVersion: number;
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

/** Conductor 运行状态 */
export type RunStatus = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'TERMINATED' | 'PAUSED';

export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'TERMINATED']);

/** Conductor 的 StartWorkflowRequest（只用到的字段）；input 里不含 _cmaster，由治理服务写入 */
export interface StartWorkflowRequest {
  name: string;
  version: number;
  input: Record<string, unknown>;
  /** MCP 用它做幂等：同一调用人、客户端、幂等键得到同一个值 */
  correlationId: string;
}

export interface StartExtra {
  planId: string;
  untrusted?: UntrustedInfo;
}

/** Conductor 的 Workflow（只用到的字段，includeTasks=false） */
export interface ConductorWorkflow {
  workflowId: string;
  workflowName?: string;
  workflowVersion?: number;
  correlationId?: string;
  status: RunStatus;
  /** 毫秒 */
  startTime?: number;
  endTime?: number;
  output?: Record<string, unknown>;
  reasonForIncompletion?: string;
}

export interface KillSwitchState {
  /** 单调递增的版本号，便于判断是否有变化 */
  version: number;
  global: { active: boolean; keepReadOnly: boolean };
  clientIds: string[];
  userIds: string[];
  capabilityIds: string[];
}

/** 治理服务的业务错误码（设计第 8 节的子集；plan_stale 由 MCP 服务自己判断） */
export type GovernanceErrorCode =
  | 'forbidden'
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
  /** 能力没有开放给调用人或不存在时 not_found */
  getCapability(ctx: CallerContext, capabilityId: string, signal?: AbortSignal): Promise<CapabilityDetail>;
  /** POST /api/workflow：返回 Conductor 的 workflowId。planId 写入 _cmaster 与审计；untrusted 只在共享客户端与系统账号时传 */
  startWorkflow(ctx: CallerContext, req: StartWorkflowRequest, extra: StartExtra, signal?: AbortSignal): Promise<string>;
  /** GET /api/workflow/{workflowId}?includeTasks=false */
  getWorkflow(ctx: CallerContext, workflowId: string, signal?: AbortSignal): Promise<ConductorWorkflow>;
  /** GET /api/workflow/{name}/correlated/{correlationId}?includeClosed=true&includeTasks=false */
  findByCorrelationId(ctx: CallerContext, workflowName: string, correlationId: string, signal?: AbortSignal): Promise<ConductorWorkflow[]>;
  /** DELETE /api/workflow/{workflowId}?reason= */
  terminateWorkflow(ctx: CallerContext, workflowId: string, reason: string, signal?: AbortSignal): Promise<void>;
  /** 服务级调用，不带用户上下文 */
  getKillSwitches(signal?: AbortSignal): Promise<KillSwitchState>;
  getAdminRoles(userId: string, signal?: AbortSignal): Promise<string[]>;
}
