import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { GovernanceClient } from '../governance/types.js';
import { GovernanceUnavailableError } from '../governance/types.js';
import { parseUserInfoHeader } from '../governance/client.js';
import type { Logger } from '../log.js';
import { AuditWriteError } from '../audit/writer.js';
import { ClientConflictError, ClientNotFoundError, ClientRegistrationError } from '../oauth/clients.js';
import { type ClientAdminService, RegisterClientBody, RotateSecretBody, UpdateClientBody } from './clients.js';
import { type GrantService, GrantServiceError, type RevokeReason } from './grants.js';

/**
 * 内部接口（设计 3.3、3.4.2、12.3.4），单独监听一个端口，只在内网可达、网关不转发：
 *
 * 清理机制 / 治理服务（服务调用）：
 *   POST /internal/grants/revoke-by-user        { userId, reason, requestId? }  → { revokedGrants }
 *   POST /internal/admin/clients/:id/disable     客户端急停也走这里（治理服务以操作人的身份转发）
 *
 * 用户（宿主经治理服务转发，用户身份在请求头，初版内网互信）：
 *   GET  /internal/grants/mine                   → AgentGrant[]
 *   POST /internal/grants/:grantId/revoke
 *   GET  /internal/grants/:grantId/activity?cursor= → { items: AgentActivity[], nextCursor? }
 *
 * 管理员（CMASTER 管理员角色，经治理服务查询）：
 *   GET  /internal/admin/clients                 → AgentClient[]
 *   POST /internal/admin/clients                 登记预注册客户端 → 201，密钥只返回这一次
 *   PATCH /internal/admin/clients/:id            修改名称、回调地址、负责人、平台
 *   POST /internal/admin/clients/:id/rotate-secret { overlapDays?, reason } → 新密钥只返回这一次
 *   POST /internal/admin/clients/:id/disable     { reason } → { revokedGrants }
 *   POST /internal/admin/clients/:id/enable      { reason }
 *   GET  /internal/admin/grants?clientId=&userId=&cursor= → { items: AdminAgentGrant[], nextCursor? }
 *   POST /internal/admin/grants/:grantId/revoke  { reason }
 */
export interface InternalAppDeps {
  grants: GrantService;
  clients: ClientAdminService;
  governance: GovernanceClient;
  /** 用户信息请求头（默认 X-User-Info，JSON，取 loginName；与调用治理服务时一致） */
  userHeader: string;
  /** 视为 CMASTER 管理员的角色名 */
  adminRole: string;
  logger: Logger;
}

const ID = /^[A-Za-z0-9._:@\-]{1,128}$/;
const Reason = z.object({ reason: z.string().trim().min(1, '请填写原因').max(500) });
const RevokeByUser = z.object({
  userId: z.string().regex(ID),
  reason: z.enum(['resignation', 'transfer', 'kill_switch', 'other']),
  requestId: z.string().max(128).optional(),
});

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function createInternalApp(d: InternalAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  const userOf = (req: Request): string => {
    const v = parseUserInfoHeader(req.get(d.userHeader))?.loginName;
    if (!v || !ID.test(v)) throw new HttpError(401, 'unauthenticated', `缺少或无效的用户信息请求头 ${d.userHeader}（JSON，需要 loginName）`);
    return v;
  };

  const isAdmin = async (userId: string) => (await d.governance.getAdminRoles(userId)).includes(d.adminRole);

  const requireAdmin = async (req: Request): Promise<string> => {
    const userId = userOf(req);
    if (!(await isAdmin(userId))) throw new HttpError(403, 'forbidden', '需要 CMASTER 管理员角色。');
    return userId;
  };

  const handle =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => {
      fn(req, res).then((body) => {
        if (res.headersSent) return;
        if (body === undefined) res.status(204).end();
        else res.json(body);
      }, next);
    };

  const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
    const r = schema.safeParse(body);
    if (!r.success) throw new HttpError(400, 'invalid_request', r.error.issues.map((i) => i.message).join('；'));
    return r.data;
  };

  app.get('/healthz', (_req, res) => void res.json({ status: 'ok' }));

  app.post(
    '/internal/grants/revoke-by-user',
    handle(async (req) => {
      const body = parse(RevokeByUser, req.body);
      const caller = req.get('x-cmaster-caller-service') ?? 'unknown';
      d.logger.info('revoke_by_user', { userId: body.userId, reason: body.reason, caller, requestId: body.requestId });
      return d.grants.revokeByUser(body.userId, body.reason as RevokeReason, { requestId: body.requestId, caller });
    }),
  );

  app.get('/internal/grants/mine', handle(async (req) => d.grants.listMyGrants(userOf(req))));

  app.post(
    '/internal/grants/:grantId/revoke',
    handle(async (req) => {
      await d.grants.revokeMine(userOf(req), String(req.params.grantId));
      return undefined;
    }),
  );

  app.get(
    '/internal/grants/:grantId/activity',
    handle(async (req) => {
      const userId = userOf(req);
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      return d.grants.activity({ userId, admin: await isAdmin(userId) }, String(req.params.grantId), cursor);
    }),
  );

  app.get(
    '/internal/admin/clients',
    handle(async (req) => {
      await requireAdmin(req);
      return d.grants.listClients();
    }),
  );

  app.post(
    '/internal/admin/clients',
    handle(async (req, res) => {
      const actor = await requireAdmin(req);
      const created = await d.clients.register(actor, parse(RegisterClientBody, req.body));
      res.status(201).set('Cache-Control', 'no-store').json(created);
    }),
  );

  app.patch(
    '/internal/admin/clients/:clientId',
    handle(async (req) => {
      const actor = await requireAdmin(req);
      await d.clients.update(actor, String(req.params.clientId), parse(UpdateClientBody, req.body));
      return undefined;
    }),
  );

  app.post(
    '/internal/admin/clients/:clientId/rotate-secret',
    handle(async (req, res) => {
      const actor = await requireAdmin(req);
      const rotated = await d.clients.rotate(actor, String(req.params.clientId), parse(RotateSecretBody, req.body));
      res.set('Cache-Control', 'no-store').json(rotated);
    }),
  );

  app.post(
    '/internal/admin/clients/:clientId/disable',
    handle(async (req) => {
      const actor = await requireAdmin(req);
      const { reason } = parse(Reason, req.body);
      return d.grants.disableClient(String(req.params.clientId), actor, reason);
    }),
  );

  app.post(
    '/internal/admin/clients/:clientId/enable',
    handle(async (req) => {
      const actor = await requireAdmin(req);
      const { reason } = parse(Reason, req.body);
      await d.grants.enableClient(String(req.params.clientId), actor, reason);
      return undefined;
    }),
  );

  app.get(
    '/internal/admin/grants',
    handle(async (req) => {
      await requireAdmin(req);
      const q = (k: string) => (typeof req.query[k] === 'string' && req.query[k] ? (req.query[k] as string) : undefined);
      return d.grants.listGrants({ clientId: q('clientId'), userId: q('userId') }, q('cursor'));
    }),
  );

  app.post(
    '/internal/admin/grants/:grantId/revoke',
    handle(async (req) => {
      const actor = await requireAdmin(req);
      const { reason } = parse(Reason, req.body);
      await d.grants.revokeAsAdmin(String(req.params.grantId), actor, reason);
      return undefined;
    }),
  );

  app.use((_req, res) => void res.status(404).json({ code: 'not_found', message: '没有这个接口。' }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError || err instanceof GrantServiceError) {
      return void res.status(err.status).json({ code: err.code, message: err.message });
    }
    if (err instanceof ClientRegistrationError) return void res.status(400).json({ code: 'invalid_request', message: err.message });
    if (err instanceof ClientNotFoundError) return void res.status(404).json({ code: 'not_found', message: err.message });
    if (err instanceof ClientConflictError) return void res.status(409).json({ code: 'conflict', message: err.message });
    if (err instanceof AuditWriteError) {
      return void res.status(503).json({ code: 'unavailable', message: '审计暂时写不进去，本次操作没有执行。请稍后重试。' });
    }
    if (err instanceof GovernanceUnavailableError) {
      return void res.status(503).json({ code: 'unavailable', message: '暂时无法确认管理员角色（治理服务不可用），请稍后重试。' });
    }
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
    if (status < 500) return void res.status(status).json({ code: 'invalid_request', message: '请求格式不对。' });
    d.logger.error('internal_api_error', { error: String(err) });
    res.status(500).json({ code: 'server_error', message: '内部错误，操作可能没有完成。请查看服务日志后重试（吊销类操作可以安全重试）。' });
  });

  return app;
}
