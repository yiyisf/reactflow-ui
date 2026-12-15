import { type JWTPayload, type JWTVerifyGetKey, errors as joseErrors, jwtVerify } from 'jose';
import { type AuthInfo, type OAuthTokenVerifier, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import type { ClientRegistration, OrgId } from '../governance/types.js';

/**
 * MCP 访问令牌校验（设计 3.4.4（2）、4.3）。
 *
 * - 只接受 ES256（Ed25519 预留给审计链头签名，不用于访问令牌）；拒绝 none 与对称算法。
 * - `typ` 必须是 `at+jwt`（RFC 9068），防止把 ID 令牌或其他 JWT 当访问令牌用。
 * - `iss` 必须是 MCP 授权服务器，`aud` 必须是本 MCP 端点的规范 URI（不接受 OpenAPI 令牌）。
 * - 时钟偏差不超过 30 秒。
 * - 必须带 `sub`、`client_id`、`jti`、`grant_id`、`iat`、`exp`。
 */
export interface TokenVerifierOptions {
  issuer: string;
  /** MCP 端点的规范 URI，例如 https://cmaster-mcp.example.internal/mcp */
  audience: string;
  getKey: JWTVerifyGetKey;
  clockToleranceSeconds?: number;
}

/** 授权服务器写入访问令牌的 CMASTER 扩展声明（批次 2 的 extraTokenClaims） */
export interface CmasterTokenClaim {
  /** 客户端注册方式 */
  reg?: ClientRegistration;
  /** 共享客户端（团队数字人） */
  shared?: boolean;
  /** 客户端名称（展示用；DCR 客户端的名称由客户端自报） */
  client_name?: string;
  /** 调用人所属事业部与组织（登录时由认证服务给出），写入治理服务的 X-User-Info */
  bu_id?: OrgId;
  struct_id?: OrgId;
}

export interface CmasterAuthExtra {
  userId: string;
  buId: OrgId;
  structId: OrgId;
  grantId: string;
  jti: string;
  /** 令牌签发时间（秒），用户维度的吊销按它判断 */
  issuedAt: number;
  registration: ClientRegistration;
  shared: boolean;
  clientName?: string;
  [key: string]: unknown;
}

const REGISTRATIONS = new Set<ClientRegistration>(['registered', 'cimd', 'dcr']);

export function createTokenVerifier(options: TokenVerifierOptions): OAuthTokenVerifier {
  const resource = new URL(options.audience);
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, options.getKey, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ['ES256'],
          typ: 'at+jwt',
          clockTolerance: options.clockToleranceSeconds ?? 30,
          requiredClaims: ['sub', 'exp', 'iat', 'jti', 'client_id'],
        }));
      } catch (err) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, describeJoseError(err));
      }

      const clientId = payload.client_id;
      const grantId = payload.grant_id;
      if (typeof clientId !== 'string' || !clientId) throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌缺少 client_id');
      if (typeof grantId !== 'string' || !grantId) throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌缺少 grant_id');
      if (typeof payload.sub !== 'string' || !payload.sub) throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌缺少 sub');

      const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [];
      const cm = (typeof payload.cmaster === 'object' && payload.cmaster !== null ? payload.cmaster : {}) as CmasterTokenClaim;
      const registration: ClientRegistration = cm.reg && REGISTRATIONS.has(cm.reg) ? cm.reg : 'registered';
      if (!isOrgId(cm.bu_id) || !isOrgId(cm.struct_id)) throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌缺少组织信息（buId、structId），请重新授权');

      const extra: CmasterAuthExtra = {
        userId: payload.sub,
        buId: cm.bu_id,
        structId: cm.struct_id,
        grantId,
        jti: payload.jti as string,
        issuedAt: payload.iat as number,
        registration,
        shared: cm.shared === true,
        clientName: typeof cm.client_name === 'string' ? cm.client_name.slice(0, 120) : undefined,
      };

      return {
        token,
        clientId,
        scopes,
        expiresAt: payload.exp,
        resource,
        extra,
      };
    },
  };
}

function isOrgId(v: unknown): v is OrgId {
  return (typeof v === 'string' && v.length > 0 && v.length <= 128) || (typeof v === 'number' && Number.isFinite(v));
}

function describeJoseError(err: unknown): string {
  if (err instanceof joseErrors.JWTExpired) return '访问令牌已过期';
  if (err instanceof joseErrors.JWTClaimValidationFailed) return `访问令牌声明不符合要求：${err.claim}`;
  if (err instanceof joseErrors.JOSEAlgNotAllowed) return '访问令牌的签名算法不被接受';
  if (err instanceof joseErrors.JWSSignatureVerificationFailed) return '访问令牌签名无效';
  if (err instanceof joseErrors.JWKSNoMatchingKey) return '找不到访问令牌的签名公钥';
  return '访问令牌无效';
}

export function authExtra(auth: AuthInfo | undefined): CmasterAuthExtra | undefined {
  const e = auth?.extra as CmasterAuthExtra | undefined;
  return e && typeof e.userId === 'string' ? e : undefined;
}
