import {
  type ApplyPlanRequest,
  type ApplyPlanResponse,
  type CallerContext,
  type CancelRunResponse,
  type CapabilityDetail,
  type CreatePlanRequest,
  type GovernanceClient,
  type GovernanceErrorBody,
  type KillSwitchState,
  type PlanResponse,
  type RunView,
  type SearchCapabilitiesRequest,
  type SearchCapabilitiesResponse,
  type WorkflowExplanation,
  GovernanceError,
  GovernanceUnavailableError,
} from './types.js';
import { injectTraceHeaders } from '../telemetry.js';

export interface HttpGovernanceClientOptions {
  /** 治理服务内部地址，例如 http://governance.internal:8080 */
  baseUrl: string;
  /** 现有的用户身份请求头名（设计 3.4.2「沿用现有的身份请求头」） */
  userHeader: string;
  /** 单次请求超时，毫秒 */
  timeoutMs: number;
  fetch?: typeof fetch;
}

const KNOWN_ERROR_CODES = new Set([
  'forbidden',
  'plan_stale',
  'quota_exceeded',
  'budget_exhausted',
  'frozen',
  'channel_disabled',
  'not_found',
  'invalid_params',
]);

/**
 * 治理服务内部接口的 HTTP 实现。
 *
 * 请求头只来自 MCP 服务校验过的访问令牌；访问令牌本身不转发（MCP 规范禁止令牌透传）。
 */
export class HttpGovernanceClient implements GovernanceClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpGovernanceClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
  }

  searchCapabilities(ctx: CallerContext, req: SearchCapabilitiesRequest, signal?: AbortSignal) {
    return this.call<SearchCapabilitiesResponse>('POST', '/internal/mcp/capabilities/search', { ctx, body: req, signal });
  }

  getCapability(ctx: CallerContext, capabilityId: string, signal?: AbortSignal) {
    return this.call<CapabilityDetail>('GET', `/internal/mcp/capabilities/${enc(capabilityId)}`, { ctx, signal });
  }

  createPlan(ctx: CallerContext, req: CreatePlanRequest, signal?: AbortSignal) {
    return this.call<PlanResponse>('POST', '/internal/mcp/plans', { ctx, body: req, signal });
  }

  applyPlan(ctx: CallerContext, planId: string, req: ApplyPlanRequest, signal?: AbortSignal) {
    return this.call<ApplyPlanResponse>('POST', `/internal/mcp/plans/${enc(planId)}/apply`, { ctx, body: req, signal });
  }

  getRun(ctx: CallerContext, runId: string, signal?: AbortSignal) {
    return this.call<RunView>('GET', `/internal/mcp/runs/${enc(runId)}`, { ctx, signal });
  }

  cancelRun(ctx: CallerContext, runId: string, reason: string, signal?: AbortSignal) {
    return this.call<CancelRunResponse>('POST', `/internal/mcp/runs/${enc(runId)}/cancel`, { ctx, body: { reason }, signal });
  }

  explainWorkflow(ctx: CallerContext, name: string, signal?: AbortSignal) {
    return this.call<WorkflowExplanation>('GET', `/internal/mcp/workflows/${enc(name)}/explain`, { ctx, signal });
  }

  getKillSwitches(signal?: AbortSignal) {
    return this.call<KillSwitchState>('GET', '/internal/mcp/kill-switches', { signal });
  }

  async getAdminRoles(userId: string, signal?: AbortSignal) {
    const res = await this.call<{ roles: string[] }>('GET', `/internal/mcp/users/${enc(userId)}/admin-roles`, { signal });
    return Array.isArray(res.roles) ? res.roles : [];
  }

  private headersFor(ctx?: CallerContext): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json' };
    if (!ctx) return h;
    h[this.options.userHeader.toLowerCase()] = ctx.userId;
    h['x-cmaster-client-id'] = ctx.clientId;
    if (ctx.clientName) h['x-cmaster-client-name'] = encodeURIComponent(ctx.clientName);
    h['x-cmaster-client-registration'] = ctx.registration;
    h['x-cmaster-client-shared'] = ctx.shared ? 'true' : 'false';
    h['x-cmaster-grant-id'] = ctx.grantId;
    h['x-cmaster-scope'] = ctx.scopes.join(' ');
    h['x-cmaster-token-jti'] = ctx.tokenJti;
    h['x-request-id'] = ctx.requestId;
    // 有 OpenTelemetry 时写入当前链路；没有时透传入站的 traceparent
    injectTraceHeaders(h);
    if (!h.traceparent && ctx.traceparent) h.traceparent = ctx.traceparent;
    return h;
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    opts: { ctx?: CallerContext; body?: unknown; signal?: AbortSignal },
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const headers = this.headersFor(opts.ctx);
    if (opts.body !== undefined) headers['content-type'] = 'application/json';

    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal,
        redirect: 'error',
      });
    } catch (err) {
      throw new GovernanceUnavailableError(`治理服务请求失败：${method} ${path}`, { cause: err });
    }

    const text = await res.text().catch(() => '');
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }

    if (res.status >= 400 && res.status < 500) {
      const body = json as Partial<GovernanceErrorBody> | undefined;
      if (body && typeof body.code === 'string' && KNOWN_ERROR_CODES.has(body.code) && typeof body.message === 'string') {
        throw new GovernanceError(body as GovernanceErrorBody);
      }
      throw new GovernanceUnavailableError(`治理服务返回了无法识别的错误：HTTP ${res.status} ${method} ${path}`);
    }
    if (!res.ok) {
      throw new GovernanceUnavailableError(`治理服务不可用：HTTP ${res.status} ${method} ${path}`);
    }
    if (json === undefined || json === null || typeof json !== 'object') {
      throw new GovernanceUnavailableError(`治理服务响应不是 JSON 对象：${method} ${path}`);
    }
    return json as T;
  }
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}
