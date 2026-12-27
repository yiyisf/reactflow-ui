import {
  type CallerContext,
  type CapabilityDetail,
  type ConductorWorkflow,
  type GovernanceClient,
  type GovernanceErrorBody,
  type KillSwitchState,
  type SearchCapabilitiesRequest,
  type SearchCapabilitiesResponse,
  type StartExtra,
  type StartWorkflowRequest,
  GovernanceError,
  GovernanceUnavailableError,
} from './types.js';
import { injectTraceHeaders } from '../telemetry.js';

export interface HttpGovernanceClientOptions {
  /** 治理服务内部地址，例如 http://governance.internal:8080 */
  baseUrl: string;
  /** 用户信息请求头名，默认 X-User-Info（JSON：loginName、buId、gatewayType、structId） */
  userHeader: string;
  /** X-User-Info.gatewayType 的取值，标识请求来源；现有取值 web、openAPI */
  gatewayType: string;
  /** 单次请求超时，毫秒 */
  timeoutMs: number;
  fetch?: typeof fetch;
}

const KNOWN_ERROR_CODES = new Set(['forbidden', 'quota_exceeded', 'budget_exhausted', 'frozen', 'channel_disabled', 'not_found', 'invalid_params']);

const WORKFLOW_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RUN_STATUSES = new Set(['RUNNING', 'COMPLETED', 'FAILED', 'TIMED_OUT', 'TERMINATED', 'PAUSED']);

type Expect = 'object' | 'array' | 'text' | 'empty';

/**
 * 治理服务的 HTTP 实现。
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

  async getCapability(ctx: CallerContext, capabilityId: string, signal?: AbortSignal) {
    const cap = await this.call<CapabilityDetail>('GET', `/internal/mcp/capabilities/${enc(capabilityId)}`, { ctx, signal });
    if (typeof cap.workflowName !== 'string' || !cap.workflowName || !Number.isInteger(cap.workflowVersion)) {
      throw new GovernanceUnavailableError(`治理服务返回的能力 ${capabilityId} 缺少 workflowName 或 workflowVersion`);
    }
    return cap;
  }

  async startWorkflow(ctx: CallerContext, req: StartWorkflowRequest, opts: StartExtra, signal?: AbortSignal) {
    const extra: Record<string, string> = { 'x-cmaster-plan-id': opts.planId };
    const u = opts.untrusted;
    if (u && (u.requester || u.conversationId)) extra['x-cmaster-untrusted'] = encodeURIComponent(JSON.stringify(u));
    const id = (await this.call<string>('POST', '/api/workflow', { ctx, body: req, signal, expect: 'text', extraHeaders: extra })).trim();
    if (!WORKFLOW_ID.test(id)) throw new GovernanceUnavailableError('治理服务启动运行后没有返回有效的 workflowId');
    return id;
  }

  async getWorkflow(ctx: CallerContext, workflowId: string, signal?: AbortSignal) {
    const wf = await this.call<Record<string, unknown>>('GET', `/api/workflow/${enc(workflowId)}?includeTasks=false`, {
      ctx,
      signal,
      notFound: `运行 ${workflowId} 不存在。`,
    });
    return toWorkflow(wf);
  }

  async findByCorrelationId(ctx: CallerContext, workflowName: string, correlationId: string, signal?: AbortSignal) {
    const list = await this.call<unknown[]>(
      'GET',
      `/api/workflow/${enc(workflowName)}/correlated/${enc(correlationId)}?includeClosed=true&includeTasks=false`,
      { ctx, signal, expect: 'array' },
    );
    return list.map((w) => toWorkflow(w as Record<string, unknown>));
  }

  async terminateWorkflow(ctx: CallerContext, workflowId: string, reason: string, signal?: AbortSignal) {
    await this.call('DELETE', `/api/workflow/${enc(workflowId)}?reason=${encodeURIComponent(reason)}`, {
      ctx,
      signal,
      expect: 'empty',
      notFound: `运行 ${workflowId} 不存在。`,
    });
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
    h[this.options.userHeader.toLowerCase()] = userInfoHeader(ctx, this.options.gatewayType);
    h['x-cmaster-client-id'] = ctx.clientId;
    if (ctx.clientName) h['x-cmaster-client-name'] = encodeURIComponent(ctx.clientName);
    h['x-cmaster-client-registration'] = ctx.registration;
    h['x-cmaster-client-shared'] = ctx.shared ? 'true' : 'false';
    h['x-cmaster-grant-id'] = ctx.grantId;
    h['x-cmaster-scope'] = ctx.scopes.join(' ');
    if (ctx.tokenJti) h['x-cmaster-token-jti'] = ctx.tokenJti;
    h['x-request-id'] = ctx.requestId;
    // 有 OpenTelemetry 时写入当前链路；没有时透传入站的 traceparent
    injectTraceHeaders(h);
    if (!h.traceparent && ctx.traceparent) h.traceparent = ctx.traceparent;
    return h;
  }

  private async call<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    opts: { ctx?: CallerContext; body?: unknown; signal?: AbortSignal; expect?: Expect; extraHeaders?: Record<string, string>; notFound?: string },
  ): Promise<T> {
    const expect = opts.expect ?? 'object';
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const headers = { ...this.headersFor(opts.ctx), ...opts.extraHeaders };
    if (expect === 'text') headers.accept = 'text/plain, application/json';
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
      throw new GovernanceUnavailableError(`治理服务请求失败：${method} ${pathOnly(path)}`, { cause: err });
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
      // Conductor 自己的 404（实例不存在）：没有约定的错误体
      if (res.status === 404 && opts.notFound) throw new GovernanceError({ code: 'not_found', message: opts.notFound });
      throw new GovernanceUnavailableError(`治理服务返回了无法识别的错误：HTTP ${res.status} ${method} ${pathOnly(path)}`);
    }
    if (!res.ok) {
      throw new GovernanceUnavailableError(`治理服务不可用：HTTP ${res.status} ${method} ${pathOnly(path)}`);
    }
    switch (expect) {
      case 'empty':
        return undefined as T;
      case 'text':
        // Conductor 返回纯文本的 workflowId；也接受 JSON 字符串
        return (typeof json === 'string' ? json : text) as T;
      case 'array':
        if (!Array.isArray(json)) throw new GovernanceUnavailableError(`治理服务响应不是 JSON 数组：${method} ${pathOnly(path)}`);
        return json as T;
      case 'object':
        if (json === undefined || json === null || typeof json !== 'object' || Array.isArray(json)) {
          throw new GovernanceUnavailableError(`治理服务响应不是 JSON 对象：${method} ${pathOnly(path)}`);
        }
        return json as T;
    }
  }
}

/**
 * X-User-Info：JSON 字符串，与网关为 web、openAPI 请求写入的格式一致，gatewayType 标识来源。
 * 非 ASCII 字符转成 \uXXXX（仍是合法 JSON），保证请求头只含 ASCII。
 */
export function userInfoHeader(ctx: Pick<CallerContext, 'userId' | 'buId' | 'structId'>, gatewayType: string): string {
  const json = JSON.stringify({ loginName: ctx.userId, buId: ctx.buId, gatewayType, structId: ctx.structId });
  return json.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** 解析 X-User-Info（内部接口用）；格式不对时返回 undefined */
export function parseUserInfoHeader(value: string | undefined): { loginName: string; buId?: unknown; gatewayType?: unknown; structId?: unknown } | undefined {
  if (!value) return undefined;
  try {
    const v = JSON.parse(value) as unknown;
    if (v && typeof v === 'object' && typeof (v as { loginName?: unknown }).loginName === 'string') {
      return v as { loginName: string };
    }
  } catch {
    /* 格式不对 */
  }
  return undefined;
}

function toWorkflow(w: Record<string, unknown>): ConductorWorkflow {
  if (!w || typeof w !== 'object' || typeof w.workflowId !== 'string' || typeof w.status !== 'string' || !RUN_STATUSES.has(w.status)) {
    throw new GovernanceUnavailableError('治理服务返回的运行缺少 workflowId 或 status');
  }
  return {
    workflowId: w.workflowId,
    workflowName: typeof w.workflowName === 'string' ? w.workflowName : undefined,
    workflowVersion: typeof w.workflowVersion === 'number' ? w.workflowVersion : undefined,
    correlationId: typeof w.correlationId === 'string' ? w.correlationId : undefined,
    status: w.status as ConductorWorkflow['status'],
    startTime: typeof w.startTime === 'number' && w.startTime > 0 ? w.startTime : undefined,
    endTime: typeof w.endTime === 'number' && w.endTime > 0 ? w.endTime : undefined,
    output: w.output && typeof w.output === 'object' && !Array.isArray(w.output) ? (w.output as Record<string, unknown>) : undefined,
    reasonForIncompletion: typeof w.reasonForIncompletion === 'string' && w.reasonForIncompletion ? w.reasonForIncompletion : undefined,
  };
}

function pathOnly(path: string): string {
  return path.split('?')[0]!;
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}
