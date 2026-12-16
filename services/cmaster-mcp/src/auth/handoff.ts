import { randomBytes, createHash } from 'node:crypto';
import type { OrgId } from '../governance/types.js';

/**
 * 登录交接（设计 3.4.4（1）、4.5、12.3.4）：认证服务只支持自家登录，用一次性交接码把「这个人是谁」交给 MCP 授权服务器。
 *
 * 1. MCP 服务把浏览器带到认证服务的交接入口 GET /mcp-handoff?interaction_id=…&callback=…[&force_login=1]；
 * 2. 用户按现有方式登录（已登录则跳过）；认证后端签发交接码（随机 256 位、绑定交互 ID、60 秒、一次性），
 *    用自动提交的表单 POST 到 callback，字段 code、interaction_id；
 * 3. MCP 服务调用认证后端 POST /internal/mcp-handoff/redeem { code, interactionId } 兑换并作废交接码，
 *    得到 { userId, buId, structId, authTime, amr, userName? }；交接码无效、已兑换、过期或交互 ID 不符时返回 400 { reason }。
 *    userId 是登录名（X-User-Info.loginName）；buId、structId 与网关写入 X-User-Info 的值一致，治理服务据此判断权限。
 */
export interface HandoffIdentity {
  /** 登录名 */
  userId: string;
  /** 所属事业部 */
  buId: OrgId;
  /** 所属组织 */
  structId: OrgId;
  /** 展示用 */
  userName?: string;
  /** 登录时间（秒） */
  authTime: number;
  /** 登录方式 */
  amr: string[];
}

export interface HandoffBackend {
  entryUrl(p: { interactionId: string; callbackUrl: string; forceLogin?: boolean }): string;
  redeem(code: string, interactionId: string): Promise<HandoffIdentity>;
}

/** 认证后端明确拒绝（码无效、已用、过期、交互 ID 不符） */
export class HandoffRejectedError extends Error {
  constructor(readonly reason: string) {
    super(`交接码被拒绝：${reason}`);
    this.name = 'HandoffRejectedError';
  }
}

export class HandoffUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HandoffUnavailableError';
  }
}

export const HANDOFF_CODE = /^[A-Za-z0-9_-]{32,128}$/;

export class HttpHandoffBackend implements HandoffBackend {
  constructor(
    private readonly options: { entryUrl: string; redeemUrl: string; timeoutMs: number; fetch?: typeof fetch },
  ) {}

  entryUrl(p: { interactionId: string; callbackUrl: string; forceLogin?: boolean }): string {
    const u = new URL(this.options.entryUrl);
    u.searchParams.set('interaction_id', p.interactionId);
    u.searchParams.set('callback', p.callbackUrl);
    if (p.forceLogin) u.searchParams.set('force_login', '1');
    return u.toString();
  }

  async redeem(code: string, interactionId: string): Promise<HandoffIdentity> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(this.options.redeemUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ code, interactionId }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new HandoffUnavailableError('认证服务请求失败', { cause: err });
    }
    const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (res.status === 400) throw new HandoffRejectedError(typeof body?.reason === 'string' ? body.reason : 'invalid_code');
    if (!res.ok || !body) throw new HandoffUnavailableError(`认证服务返回 HTTP ${res.status}`);
    if (typeof body.userId !== 'string' || !body.userId || typeof body.authTime !== 'number') {
      throw new HandoffUnavailableError('认证服务的兑换结果缺少 userId 或 authTime');
    }
    if (!isOrgId(body.buId) || !isOrgId(body.structId)) {
      throw new HandoffUnavailableError('认证服务的兑换结果缺少 buId 或 structId');
    }
    return {
      userId: body.userId,
      buId: body.buId,
      structId: body.structId,
      userName: typeof body.userName === 'string' ? body.userName : undefined,
      authTime: body.authTime,
      amr: Array.isArray(body.amr) ? body.amr.filter((x): x is string => typeof x === 'string') : [],
    };
  }
}

/**
 * 开发与测试用的认证服务模拟：交接入口是本服务的 /dev/mcp-handoff（只在开发模式挂载），
 * 规则与真实认证后端一致：只存摘要、绑定交互 ID、60 秒、一次性。
 */
export class DevHandoffBackend implements HandoffBackend {
  private codes = new Map<string, { interactionId: string; identity: HandoffIdentity; exp: number }>();

  constructor(private readonly publicUrl: string, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  entryUrl(p: { interactionId: string; callbackUrl: string; forceLogin?: boolean }): string {
    const u = new URL(`${this.publicUrl}/dev/mcp-handoff`);
    u.searchParams.set('interaction_id', p.interactionId);
    u.searchParams.set('callback', p.callbackUrl);
    return u.toString();
  }

  issue(interactionId: string, identity: Pick<HandoffIdentity, 'userId'> & Partial<HandoffIdentity>): string {
    const code = randomBytes(32).toString('base64url');
    this.codes.set(digest(code), {
      interactionId,
      identity: { authTime: this.now(), amr: ['pwd'], buId: 'dev-bu', structId: 'dev-struct', ...identity },
      exp: this.now() + 60,
    });
    return code;
  }

  async redeem(code: string, interactionId: string): Promise<HandoffIdentity> {
    const key = digest(code);
    const entry = this.codes.get(key);
    if (!entry) throw new HandoffRejectedError('invalid_or_used');
    this.codes.delete(key);
    if (entry.exp < this.now()) throw new HandoffRejectedError('expired');
    if (entry.interactionId !== interactionId) throw new HandoffRejectedError('interaction_mismatch');
    return entry.identity;
  }
}

export function isOrgId(v: unknown): v is OrgId {
  return (typeof v === 'string' && v.length > 0 && v.length <= 128) || (typeof v === 'number' && Number.isFinite(v));
}

function digest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}
