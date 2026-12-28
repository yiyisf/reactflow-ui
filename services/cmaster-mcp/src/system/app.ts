import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { hostHeaderValidation } from '@modelcontextprotocol/express';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { type AppDeps, assignRequestId, createMcpNodeHandler, httpErrorHandler, isWriteRequest, rpcId } from '../app.js';
import type { CmasterAuthExtra } from '../auth/tokenVerifier.js';
import { RevocationUnavailableError } from '../auth/revocation.js';
import { SCOPE_READ, SCOPE_RUN } from '../auth/scopes.js';
import { parseUserInfoHeader } from '../governance/client.js';
import type { OidcStore } from '../oauth/store.js';
import { SYSTEM_ACCOUNT_MODEL, SYSTEM_REGISTRATION, systemClientId } from './account.js';

/**
 * 系统账号入口（设计 4.9），单独监听一个端口：业务系统 → 网关（AK/SK 认证）→ 这里的 /mcp。
 *
 * 身份取自网关写入的 X-User-Info，所以这个端口只能放行网关；对外端口（8080）不认这个请求头。
 * 网关对 OpenAPI 账号只写 loginName，组织信息为空：开放给哪些系统由治理服务按账号判断。
 * 工具、计划、幂等、急停、审计与用户入口是同一套。
 */
export interface SystemAppDeps extends Pick<
  AppDeps,
  'version' | 'allowedHosts' | 'trustProxy' | 'revocation' | 'governance' | 'plans' | 'killSwitches' | 'rateLimiter' | 'audit' | 'logger'
> {
  /** 网关写入身份的请求头，默认 X-User-Info */
  userHeader: string;
  /** 网关对 AK/SK 请求写入的 gatewayType，默认 openAPI；请求头里有别的取值时拒绝 */
  gatewayType: string;
  store: OidcStore;
}

const ACCOUNT = /^[A-Za-z0-9._@\-]{1,120}$/;

export function createSystemApp(d: SystemAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', d.trustProxy);
  if (d.allowedHosts.length) app.use(hostHeaderValidation(d.allowedHosts));
  app.use(assignRequestId);

  const node = createMcpNodeHandler(d);
  const seen = new Set<string>();

  const deny = (req: Request, res: Response, status: number, reasonCode: string, message: string, clientId?: string) => {
    d.audit.enqueue({
      category: 'auth',
      eventType: `challenge_${status}`,
      requestId: String(req.headers['x-request-id'] ?? ''),
      clientId,
      decision: 'deny',
      reasonCode,
      outcome: String(status),
      detail: { registration: SYSTEM_REGISTRATION },
    });
    res.status(status).json({ jsonrpc: '2.0', id: rpcId(req.body), error: { code: -32001, message } });
  };

  const authenticate = async (req: Request, res: Response, next: NextFunction) => {
    const info = parseUserInfoHeader(req.get(d.userHeader));
    const account = info?.loginName;
    if (!account || !ACCOUNT.test(account)) {
      return deny(req, res, 401, 'missing_system_account', '没有识别到系统账号。请经 API 网关并用 AK/SK 调用。');
    }
    const clientId = systemClientId(account);
    // 个人用户的页面请求（gatewayType: web）不能从这里进来；网关留空时放行，由专用路由保证是 AK/SK
    if (info.gatewayType && info.gatewayType !== d.gatewayType) {
      return deny(req, res, 403, 'wrong_gateway_type', '这个入口只接受 OpenAPI 系统账号。个人用户请通过智能体客户端授权后使用。', clientId);
    }
    try {
      if (await d.revocation.check({ userId: account, grantId: clientId, clientId, issuedAt: 0 }, isWriteRequest(req.body))) {
        return deny(req, res, 403, 'revoked_client', `系统账号 ${account} 已被管理员停用 MCP 调用。请联系 CMASTER 管理员。`, clientId);
      }
    } catch (err) {
      if (!(err instanceof RevocationUnavailableError)) return next(err);
      d.logger.warn('revocation_unavailable', { error: String(err.cause) });
      return void res.status(503).json({
        jsonrpc: '2.0',
        id: rpcId(req.body),
        error: { code: -32603, message: '暂时无法确认系统账号状态，本次请求没有执行。请稍后重试。' },
      });
    }
    if (!seen.has(account)) {
      seen.add(account);
      // 只用于管理员列表展示，写失败不影响调用
      d.store.upsert(SYSTEM_ACCOUNT_MODEL, account, { account }, null, { clientId }).catch((err) => {
        seen.delete(account);
        d.logger.warn('system_account_record_failed', { error: String(err) });
      });
    }
    const extra: CmasterAuthExtra = {
      userId: account,
      // 网关不给组织信息，按现有格式留空传给治理服务
      buId: '',
      structId: '',
      grantId: clientId,
      jti: '',
      issuedAt: 0,
      registration: SYSTEM_REGISTRATION,
      shared: false,
      clientName: account,
    };
    (req as Request & { auth?: AuthInfo }).auth = { token: '', clientId, scopes: [SCOPE_READ, SCOPE_RUN], extra };
    next();
  };

  app.all('/mcp', express.json({ limit: '256kb' }), (req, res, next) => void authenticate(req, res, next), (req, res) => void node(req, res, req.body));
  app.use((_req, res) => void res.status(404).json({ error: 'not_found' }));
  app.use(httpErrorHandler(d.logger));
  return app;
}
