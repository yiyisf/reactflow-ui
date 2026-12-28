import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { hostHeaderValidation, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  type OAuthTokenVerifier,
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  legacyStatelessFallback,
} from '@modelcontextprotocol/server';
import { authExtra } from './auth/tokenVerifier.js';
import { type RevocationChecker, RevocationUnavailableError } from './auth/revocation.js';
import { SCOPES_ADVERTISED, WRITE_TOOLS } from './auth/scopes.js';
import type { GovernanceClient } from './governance/types.js';
import type { PlanService } from './plans/service.js';
import type { KillSwitchCache } from './governance/killSwitch.js';
import type { RateLimiter } from './policy/rateLimit.js';
import type { AuditWriter } from './audit/writer.js';
import type { Logger } from './log.js';
import { createMcpServerFactory } from './mcp/server.js';
import type { ToolDeps } from './mcp/tools.js';

export interface AppDeps {
  version: string;
  /** MCP 端点的规范 URI */
  resourceUrl: string;
  issuer: string;
  /** 受保护资源元数据里的 scopes_supported（客户端首次授权时申请的范围），默认只读 + 运行 */
  scopesSupported?: readonly string[];
  /** Host 头白名单；空数组表示不校验（只用于测试） */
  allowedHosts: string[];
  trustProxy: boolean;
  verifier: OAuthTokenVerifier;
  revocation: RevocationChecker;
  governance: GovernanceClient;
  plans: PlanService;
  killSwitches: KillSwitchCache;
  rateLimiter: RateLimiter;
  audit: AuditWriter;
  logger: Logger;
  /** 批次 2：授权服务器、确认页、内部接口挂在这里 */
  mount?: (app: Express) => void;
}

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', deps.trustProxy);

  if (deps.allowedHosts.length) app.use(hostHeaderValidation(deps.allowedHosts));

  app.use(assignRequestId);

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', killSwitchFresh: deps.killSwitches.fresh, auditPending: deps.audit.pending });
  });

  // RFC 9728 受保护资源元数据：规范位置（带 /mcp 后缀）与根地址都提供
  const resource = new URL(deps.resourceUrl);
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const prm = {
    resource: deps.resourceUrl,
    authorization_servers: [deps.issuer],
    scopes_supported: deps.scopesSupported ?? SCOPES_ADVERTISED,
    bearer_methods_supported: ['header'],
    resource_name: 'CMASTER',
  };
  app.get(new URL(metadataUrl).pathname, (_req, res) => void res.json(prm));
  app.get('/.well-known/oauth-protected-resource', (_req, res) => void res.json(prm));

  deps.mount?.(app);

  const node = createMcpNodeHandler(deps);

  app.all(
    resource.pathname,
    express.json({ limit: '256kb' }),
    auditChallenges(deps),
    requireBearerAuth({ verifier: deps.verifier, resourceMetadataUrl: metadataUrl, expectedResource: resource }),
    revocationGate(deps, metadataUrl),
    (req: Request, res: Response) => void node(req, res, req.body),
  );

  app.use(httpErrorHandler(deps.logger));

  return app;
}

/** 请求 ID 一律由本服务生成（不采信外部传入的值）；traceparent 只接受合法格式 */
export function assignRequestId(req: Request, res: Response, next: NextFunction) {
  const requestId = randomUUID();
  req.headers['x-request-id'] = requestId;
  res.setHeader('X-Request-Id', requestId);
  const tp = req.headers.traceparent;
  if (typeof tp !== 'string' || !TRACEPARENT.test(tp)) delete req.headers.traceparent;
  next();
}

/** 2025-11-25 无状态 MCP 处理函数；调用上下文取自 req.auth，由各入口的认证中间件写入 */
export function createMcpNodeHandler(deps: ToolDeps & { version: string }) {
  const legacy = legacyStatelessFallback(createMcpServerFactory(deps), (err) => deps.logger.warn('mcp_request_error', { error: String(err) }));
  return toNodeHandler({ fetch: legacy }, { onerror: (err) => deps.logger.error('mcp_adapter_error', { error: String(err) }) });
}

export function httpErrorHandler(logger: Logger) {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
    if (status >= 500) logger.error('http_error', { error: String(err) });
    res.status(status).json({ error: status === 413 ? 'request_too_large' : status < 500 ? 'invalid_request' : 'server_error' });
  };
}

/** 写操作判断：tools/call 的工具在写工具清单里 */
export function isWriteRequest(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => {
    const msg = m as { method?: unknown; params?: { name?: unknown } } | null;
    return msg?.method === 'tools/call' && typeof msg.params?.name === 'string' && WRITE_TOOLS.has(msg.params.name);
  });
}

export function rpcId(body: unknown): string | number | null {
  const id = (body as { id?: unknown } | null)?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** 吊销检查（设计 4.3）：被吊销时 401 invalid_token，客户端据此重新授权 */
function revocationGate(deps: AppDeps, resourceMetadataUrl: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const extra = authExtra(req.auth);
    if (!req.auth || !extra) return void res.status(500).json({ error: 'server_error' });
    const write = isWriteRequest(req.body);
    try {
      const revoked = await deps.revocation.check(
        { userId: extra.userId, grantId: extra.grantId, clientId: req.auth.clientId, issuedAt: extra.issuedAt },
        write,
      );
      if (revoked) {
        res.locals.cmasterDenial = `revoked_${revoked}`;
        const web = bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, `The ${revoked} authorization has been revoked`), {
          resourceMetadataUrl,
        });
        return void (await sendWeb(res, web));
      }
    } catch (err) {
      if (err instanceof RevocationUnavailableError) {
        deps.logger.warn('revocation_unavailable', { write, error: String(err.cause) });
        return void res.status(503).json({
          jsonrpc: '2.0',
          id: rpcId(req.body),
          error: { code: -32603, message: '暂时无法确认授权状态，本次请求没有执行。请稍后重试。' },
        });
      }
      return next(err);
    }
    next();
  };
}

/** 401 / 403 质询写审计（设计 11.2「401 / 403 质询」） */
function auditChallenges(deps: AppDeps) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.on('finish', () => {
      if (res.statusCode !== 401 && res.statusCode !== 403) return;
      const extra = authExtra(req.auth);
      const body = req.body as { method?: unknown; params?: { name?: unknown } } | undefined;
      deps.audit.enqueue({
        category: 'auth',
        eventType: res.statusCode === 401 ? 'challenge_401' : 'challenge_403',
        requestId: String(req.headers['x-request-id'] ?? ''),
        principalId: extra?.userId,
        clientId: req.auth?.clientId,
        grantId: extra?.grantId,
        toolOrAction: typeof body?.params?.name === 'string' ? body.params.name : typeof body?.method === 'string' ? body.method : undefined,
        decision: 'deny',
        reasonCode: (res.locals.cmasterDenial as string | undefined) ?? (res.statusCode === 401 ? 'invalid_token' : 'insufficient_scope'),
        outcome: String(res.statusCode),
      });
    });
    next();
  };
}

async function sendWeb(res: Response, web: globalThis.Response) {
  res.status(web.status);
  web.headers.forEach((value, key) => res.setHeader(key, value));
  res.send(Buffer.from(await web.arrayBuffer()));
}
