import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type Provider from 'oidc-provider';
import { ALL_SCOPES, SCOPE_READ } from '../auth/scopes.js';
import { type DevHandoffBackend, HANDOFF_CODE, type HandoffBackend, type HandoffIdentity, HandoffRejectedError } from '../auth/handoff.js';
import type { AuditWriter } from '../audit/writer.js';
import type { Logger } from '../log.js';
import { type CmasterClientMeta, registrationOf } from '../oauth/clients.js';
import { TTL, USER_ORG_MODEL } from '../oauth/provider.js';
import type { OidcStore } from '../oauth/store.js';
import { type ScopeOption, SCOPE_TEXT, renderAutoSubmit, renderConsentPage, renderDevLogin, renderErrorPage } from './render.js';

export interface ConsentDeps {
  provider: Provider;
  store: OidcStore;
  handoff: HandoffBackend;
  /** 开发模式：挂 /dev/mcp-handoff 模拟认证服务 */
  devHandoff?: DevHandoffBackend;
  audit: AuditWriter;
  logger: Logger;
  publicUrl: string;
  resourceUrl: string;
  /** 同一用户最多授权多少个 DCR 客户端（设计 4.4） */
  maxDcrGrantsPerUser: number;
}

const PUBLIC_DIR = new URL('../../public/', import.meta.url);
const ASSET_TYPES: Record<string, string> = {
  'cmaster-tokens.css': 'text/css; charset=utf-8',
  'consent.css': 'text/css; charset=utf-8',
  'theme.js': 'text/javascript; charset=utf-8',
  'autosubmit.js': 'text/javascript; charset=utf-8',
  'cmaster-mark-dark.svg': 'image/svg+xml',
  'cmaster-mark-light.svg': 'image/svg+xml',
};
const assets = new Map(Object.keys(ASSET_TYPES).map((f) => [f, readFileSync(new URL(f, PUBLIC_DIR))]));

const UID = /^[A-Za-z0-9_-]{10,64}$/;
const USER_DISPLAY = 'UserDisplay';
const LOGIN_TICKET = 'LoginTicket';

/** 页面安全头：不允许内联脚本、不允许被嵌入、不发 Referer、不缓存 */
function pageHeaders(_req: Request, res: Response, next: NextFunction) {
  res.set({
    'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  });
  next();
}

function page(res: Response, status: number, html: string) {
  res.status(status).type('html').send(html);
}

function errorPage(res: Response, status: number, title: string, message: string, detail?: string) {
  page(res, status, renderErrorPage({ title, message, detail }));
}

const EXPIRED = ['授权请求已过期', '授权页面打开太久或已经用过。请回到智能体客户端重新发起授权。'] as const;

export function createConsentRouter(d: ConsentDeps): Router {
  const r = express.Router();
  const form = express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 20 });
  const publicOrigin = new URL(d.publicUrl).origin;
  const callbackUrl = `${d.publicUrl}/consent/handoff`;

  r.get('/consent/assets/:file', (req, res) => {
    const body = assets.get(req.params.file);
    if (!body) return void res.status(404).end();
    res.set({ 'content-type': ASSET_TYPES[req.params.file]!, 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
    res.send(body);
  });

  // 只接受同源表单（SameSite=lax 的交互 Cookie 之外的第二道防线）
  const sameOrigin = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.get('origin');
    if (origin && origin !== publicOrigin) return void errorPage(res, 403, '请求来源不对', '请在 CMASTER 的授权页面上操作。');
    next();
  };

  // 登录交接的回调：认证服务用自动提交的表单 POST 过来（跨站，不依赖 Cookie；安全性来自一次性交接码）
  r.post('/consent/handoff', pageHeaders, form, async (req, res, next) => {
    const code = String(req.body?.code ?? '');
    const uid = String(req.body?.interaction_id ?? '');
    if (!HANDOFF_CODE.test(code) || !UID.test(uid)) return void errorPage(res, 400, '登录交接失败', '登录结果不完整。请回到智能体客户端重新发起授权。');
    try {
      const identity = await d.handoff.redeem(code, uid);
      const interaction = await d.provider.Interaction.find(uid);
      if (!interaction || interaction.prompt?.name !== 'login') return void errorPage(res, 400, ...EXPIRED);
      // 兑换结果先存为一次性票据，再跳到 /consent/<uid>/login：那里带着交互 Cookie，
      // 只有发起这次授权的浏览器才能把登录结果写进交互（防止把别人的登录塞进受害者的授权，login CSRF）
      const ticket = randomBytes(32).toString('base64url');
      await d.store.upsert(LOGIN_TICKET, ticket, { uid, ...identity }, Math.floor(Date.now() / 1000) + 60, {});
      res.redirect(303, `/consent/${encodeURIComponent(uid)}/login?ticket=${ticket}`);
    } catch (err) {
      if (err instanceof HandoffRejectedError) {
        d.audit.enqueue({ category: 'auth', eventType: 'login_handoff', decision: 'deny', reasonCode: err.reason, outcome: 'error', detail: { interactionId: uid } });
        return void errorPage(res, 400, '登录交接失败', '登录凭据已失效或已经用过（有效期 60 秒，只能用一次）。请回到智能体客户端重新发起授权。', err.reason);
      }
      next(err);
    }
  });

  r.get('/consent/:uid/login', pageHeaders, async (req, res, next) => {
    try {
      const ticket = String(req.query.ticket ?? '');
      if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return void errorPage(res, 400, ...EXPIRED);
      const stash = await d.store.find(LOGIN_TICKET, ticket);
      await d.store.destroy(LOGIN_TICKET, ticket);
      const details = await interactionOrNull(d.provider, req, res);
      const identity = stash?.payload as ({ uid: string } & HandoffIdentity) | undefined;
      if (!identity || !details || details.uid !== req.params.uid || identity.uid !== details.uid || details.prompt.name !== 'login') {
        return void errorPage(res, 400, '登录交接失败', '登录结果与这次授权不匹配，或已经用过。请回到智能体客户端重新发起授权。');
      }
      if (identity.userName) await d.store.upsert(USER_DISPLAY, identity.userId, { name: identity.userName }, Math.floor(Date.now() / 1000) + 3600, {});
      // 组织信息保存到授权记录的最长期限：刷新令牌换发的访问令牌也要带上（调岗时由清理接口吊销）
      await d.store.upsert(USER_ORG_MODEL, identity.userId, { buId: identity.buId, structId: identity.structId }, Math.floor(Date.now() / 1000) + TTL.grant, { accountId: identity.userId });
      await d.audit.writeSync({
        category: 'auth',
        eventType: 'login_handoff',
        principalId: identity.userId,
        clientId: String(details.params.client_id ?? ''),
        decision: 'allow',
        outcome: 'success',
        detail: { interactionId: details.uid, amr: identity.amr, authTime: identity.authTime },
      });
      await d.provider.interactionFinished(
        req,
        res,
        { login: { accountId: identity.userId, amr: identity.amr, ts: identity.authTime, remember: false } },
        { mergeWithLastSubmission: false },
      );
    } catch (err) {
      next(err);
    }
  });

  r.get('/consent/:uid', pageHeaders, async (req, res, next) => {
    try {
      const details = await interactionOrNull(d.provider, req, res);
      if (!details || details.uid !== req.params.uid) return void errorPage(res, 400, ...EXPIRED);

      if (details.prompt.name === 'login') {
        const forceLogin = details.prompt.reasons.includes('max_age');
        return void res.redirect(303, d.handoff.entryUrl({ interactionId: details.uid, callbackUrl, forceLogin }));
      }
      if (details.prompt.name !== 'consent') return void errorPage(res, 400, '授权没有完成', '不支持的授权步骤。请回到智能体客户端重新发起授权。', details.prompt.name);

      const clientId = String(details.params.client_id);
      const client = await d.provider.Client.find(clientId);
      const accountId = details.session?.accountId;
      if (!client || !accountId) return void errorPage(res, 400, ...EXPIRED);
      const meta = client as unknown as CmasterClientMeta & { clientId: string; clientName?: string };
      const registration = registrationOf({ client_id: meta.clientId, cmaster_registration: meta.cmaster_registration });

      // 「记住授权」：已有授权覆盖了这次申请的全部范围，只是本机客户端要求每次交互时，直接放行（设计 4.5）
      const onlyNative = details.prompt.reasons.every((x) => x === 'native_client_prompt');
      if (onlyNative && details.grantId) {
        d.audit.enqueue({ category: 'auth', eventType: 'consent_remembered', principalId: accountId, clientId, grantId: details.grantId, decision: 'allow', outcome: 'success' });
        return void (await d.provider.interactionFinished(req, res, { consent: {} }, { mergeWithLastSubmission: true }));
      }

      if (registration === 'dcr' && !details.grantId) {
        const count = await countDcrGrants(d, accountId);
        if (count >= d.maxDcrGrantsPerUser) {
          return void errorPage(res, 403, '动态注册的客户端太多', `你已经授权了 ${count} 个自动注册的客户端，达到上限 ${d.maxDcrGrantsPerUser}。请先在 CMASTER 的授权管理里撤销不用的，再重新发起授权。`);
        }
      }

      const requested = requestedScopes(details.params.scope);
      if (!requested.length) return void errorPage(res, 400, '授权没有完成', '客户端没有申请任何 CMASTER 权限范围。请联系客户端的负责人。');
      const display = await d.store.find(USER_DISPLAY, accountId);
      const scopes: ScopeOption[] = requested.map((s) => ({
        scope: s,
        title: SCOPE_TEXT[s]?.title ?? s,
        description: SCOPE_TEXT[s]?.description ?? '',
        required: s === SCOPE_READ,
        checked: true,
      }));
      page(
        res,
        200,
        renderConsentPage({
          uid: details.uid,
          client: {
            id: clientId,
            name: meta.clientName || clientId,
            registration,
            shared: meta.cmaster_shared === true,
            platform: meta.cmaster_platform,
            owner: meta.cmaster_owner,
            host: registration === 'cimd' ? new URL(clientId).hostname : undefined,
          },
          user: { id: accountId, name: typeof display?.payload.name === 'string' ? display.payload.name : undefined },
          scopes,
          grantDays: Math.round(TTL.grant / 86400),
          idleDays: Math.round(TTL.refreshIdle / 86400),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  r.post('/consent/:uid/confirm', pageHeaders, sameOrigin, form, async (req, res, next) => {
    try {
      const details = await interactionOrNull(d.provider, req, res);
      if (!details || details.uid !== req.params.uid || details.prompt.name !== 'consent') return void errorPage(res, 400, ...EXPIRED);
      const accountId = details.session?.accountId;
      const clientId = String(details.params.client_id);
      if (!accountId) return void errorPage(res, 400, ...EXPIRED);

      const requested = requestedScopes(details.params.scope);
      const submitted = new Set([req.body?.scope ?? []].flat().map(String));
      // 用户只能收窄：勾选的必须在申请范围内；只读是必需的
      const granted = requested.filter((s) => s === SCOPE_READ || submitted.has(s));
      const rejected = requested.filter((s) => !granted.includes(s));

      const { Grant } = d.provider;
      const grant = details.grantId ? await Grant.find(details.grantId) : new Grant({ accountId, clientId });
      if (!grant) return void errorPage(res, 400, ...EXPIRED);
      const missingOidc = new Set<string>((details.prompt.details.missingOIDCScope as string[] | undefined) ?? []);
      for (const s of missingOidc) if (!(ALL_SCOPES as readonly string[]).includes(s)) grant.addOIDCScope(s);
      if (granted.length) {
        grant.addResourceScope(d.resourceUrl, granted.join(' '));
        const oidcGranted = granted.filter((s) => missingOidc.has(s));
        if (oidcGranted.length) grant.addOIDCScope(oidcGranted.join(' '));
      }
      if (rejected.length) {
        grant.rejectResourceScope(d.resourceUrl, rejected.join(' '));
        const oidcRejected = rejected.filter((s) => missingOidc.has(s));
        if (oidcRejected.length) grant.rejectOIDCScope(oidcRejected.join(' '));
      }
      const grantId = await grant.save();

      await d.audit.writeSync({
        category: 'auth',
        eventType: rejected.length ? 'consent_narrowed' : 'consent_granted',
        principalId: accountId,
        clientId,
        grantId,
        decision: 'allow',
        outcome: 'success',
        detail: { granted, rejected },
      });
      await d.provider.interactionFinished(req, res, { consent: details.grantId ? {} : { grantId } }, { mergeWithLastSubmission: true });
    } catch (err) {
      next(err);
    }
  });

  r.post('/consent/:uid/abort', pageHeaders, sameOrigin, form, async (req, res, next) => {
    try {
      const details = await interactionOrNull(d.provider, req, res);
      if (!details || details.uid !== req.params.uid) return void errorPage(res, 400, ...EXPIRED);
      d.audit.enqueue({
        category: 'auth',
        eventType: 'consent_denied',
        principalId: details.session?.accountId,
        clientId: String(details.params.client_id),
        decision: 'deny',
        outcome: 'denied',
      });
      await d.provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'End-User denied the authorization' }, { mergeWithLastSubmission: false });
    } catch (err) {
      next(err);
    }
  });

  if (d.devHandoff) {
    const dev = d.devHandoff;
    r.get('/dev/mcp-handoff', pageHeaders, (req, res) => {
      const callback = String(req.query.callback ?? '');
      const interactionId = String(req.query.interaction_id ?? '');
      if (callback !== callbackUrl || !UID.test(interactionId)) return void errorPage(res, 400, '回调地址没有登记', '模拟认证服务只接受本服务的交接回调。');
      page(res, 200, renderDevLogin({ interactionId, callback }));
    });
    r.post('/dev/mcp-handoff', pageHeaders, form, (req, res) => {
      const callback = String(req.body?.callback ?? '');
      const interactionId = String(req.body?.interaction_id ?? '');
      const userId = String(req.body?.user_id ?? '');
      if (callback !== callbackUrl || !UID.test(interactionId) || !/^[A-Za-z0-9._-]{1,64}$/.test(userId)) {
        return void errorPage(res, 400, '登录信息不完整', '请填写用户 ID 后重试。');
      }
      const code = dev.issue(interactionId, {
        userId,
        userName: String(req.body?.user_name ?? '') || undefined,
        ...(req.body?.bu_id ? { buId: String(req.body.bu_id).slice(0, 64) } : {}),
        ...(req.body?.struct_id ? { structId: String(req.body.struct_id).slice(0, 64) } : {}),
      });
      page(res, 200, renderAutoSubmit({ action: callback, fields: { code, interaction_id: interactionId } }));
    });
  }

  r.use(['/consent', '/dev'], (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    d.logger.error('consent_error', { error: String(err) });
    if (res.headersSent) return;
    errorPage(res, 500, '授权没有完成', '服务暂时不可用，没有做任何授权。请稍后回到智能体客户端重新发起授权。');
  });

  return r;
}

type Details = Awaited<ReturnType<Provider['interactionDetails']>>;

async function interactionOrNull(provider: Provider, req: Request, res: Response): Promise<Details | null> {
  try {
    return await provider.interactionDetails(req, res);
  } catch (err) {
    if ((err as { name?: string }).name === 'SessionNotFound') return null;
    throw err;
  }
}

function requestedScopes(scope: unknown): string[] {
  const set = new Set(String(scope ?? '').split(' '));
  return (ALL_SCOPES as readonly string[]).filter((s) => set.has(s));
}

async function countDcrGrants(d: ConsentDeps, accountId: string): Promise<number> {
  const grants = await d.store.listGrantsByAccount(accountId);
  let n = 0;
  for (const g of grants) {
    const client = (await d.provider.Client.find(String(g.payload.clientId))) as unknown as (CmasterClientMeta & { clientId: string }) | undefined;
    if (client && registrationOf({ client_id: client.clientId, cmaster_registration: client.cmaster_registration }) === 'dcr') n++;
  }
  return n;
}
