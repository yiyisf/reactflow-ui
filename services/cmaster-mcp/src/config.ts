import { hostname } from 'node:os';
import { z } from 'zod';

/**
 * 配置全部来自环境变量，启动时校验，缺项或不合法即退出。
 * 开发模式（CMASTER_MCP_DEV=1）允许内存模拟的治理服务与审计存储，生产环境（NODE_ENV=production）禁止开启。
 */
const bool = z
  .enum(['0', '1', 'true', 'false'])
  .optional()
  .transform((v) => v === '1' || v === 'true');

const intFrom = (def: number, min = 1) =>
  z
    .string()
    .optional()
    .transform((v, c) => {
      if (v === undefined || v === '') return def;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min) {
        c.addIssue({ code: 'custom', message: `应为不小于 ${min} 的整数` });
        return z.NEVER;
      }
      return n;
    });

const EnvSchema = z.object({
  NODE_ENV: z.string().optional(),
  CMASTER_MCP_DEV: bool,
  CMASTER_MCP_PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  CMASTER_MCP_HOST: z.string().default('0.0.0.0'),
  CMASTER_MCP_PORT: intFrom(8080),
  /** Host 头白名单（逗号分隔，不含端口），防 DNS 重绑定；默认取 PUBLIC_URL 的主机名 */
  CMASTER_MCP_ALLOWED_HOSTS: z.string().optional(),
  /** 网关在前面时设为 1，按 X-Forwarded-* 识别协议 */
  CMASTER_MCP_TRUST_PROXY: bool,
  CMASTER_MCP_INSTANCE_ID: z.string().optional(),
  /** 访问令牌签名私钥（JWKS JSON，来自公司密钥管理服务）；或 _FILE 指向文件 */
  CMASTER_MCP_SIGNING_JWKS: z.string().optional(),
  CMASTER_MCP_SIGNING_JWKS_FILE: z.string().optional(),
  /** 授权服务器 Cookie 签名密钥，逗号分隔，每个至少 32 个字符；轮换时把新密钥放最前 */
  CMASTER_MCP_COOKIE_KEYS: z.string().optional(),

  OAUTH_STORE: z.enum(['pg', 'memory']).default('pg'),
  /** 授权数据（public.t_orch_mcp_* 表）连接串，与审计的只追加账号分开 */
  OAUTH_DATABASE_URL: z.string().optional(),
  /** 客户端没带 resource 参数时默认取 /mcp（兼容性开关，默认关闭） */
  OAUTH_DEFAULT_RESOURCE: bool,
  /** 受保护资源元数据的 scopes_supported（空格分隔），默认只读 + 运行；见 src/auth/scopes.ts 的说明 */
  PRM_SCOPES_SUPPORTED: z.string().default('cmaster.capability.read cmaster.run'),
  DCR_ENABLED: z.enum(['0', '1', 'true', 'false']).default('1').transform((v) => v === '1' || v === 'true'),
  DCR_MAX_CLIENTS: intFrom(500),
  DCR_MAX_PER_USER: intFrom(20),
  DCR_ALLOWED_SCOPES: z.string().default('cmaster.capability.read cmaster.run'),
  /** CIMD 可信域名（逗号分隔的主机名）；不配置则不启用 CIMD */
  CIMD_ALLOWED_HOSTS: z.string().optional(),

  /** 登录交接：http = 认证服务；dev = 本服务模拟（只在开发模式） */
  AUTH_HANDOFF_MODE: z.enum(['http', 'dev']).default('http'),
  /** 认证服务的交接入口（经网关，浏览器访问），例如 https://login.example.internal/mcp-handoff */
  AUTH_HANDOFF_ENTRY_URL: z.url().optional(),
  /** 认证后端的兑换接口（内网），例如 http://auth-backend:8080/internal/mcp-handoff/redeem */
  AUTH_HANDOFF_REDEEM_URL: z.url().optional(),
  AUTH_TIMEOUT_MS: intFrom(5_000),

  GOVERNANCE_MODE: z.enum(['http', 'mock']).default('http'),
  GOVERNANCE_BASE_URL: z.url().optional(),
  /** 用户信息请求头（JSON：loginName、buId、gatewayType、structId），与网关为 web、openAPI 写入的格式一致 */
  GOVERNANCE_USER_HEADER: z.string().regex(/^[A-Za-z0-9-]+$/).default('X-User-Info'),
  /** X-User-Info.gatewayType 的取值（现有 web、openAPI） */
  GOVERNANCE_GATEWAY_TYPE: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).default('mcp'),
  GOVERNANCE_TIMEOUT_MS: intFrom(10_000),
  KILL_SWITCH_INTERVAL_MS: intFrom(5_000),
  KILL_SWITCH_STALE_MS: intFrom(30_000),

  AUDIT_STORE: z.enum(['pg', 'memory']).default('pg'),
  AUDIT_DATABASE_URL: z.string().optional(),
  /** 审计查询用的只读账号（最好指向只读副本，设计 11.6）；调用记录与最近使用时间从这里读 */
  AUDIT_READ_DATABASE_URL: z.string().optional(),
  /** 审计磁盘缓冲目录（持久卷）；不配置时 PG 长时间不可用会丢弃最早的只读事件 */
  AUDIT_SPOOL_DIR: z.string().optional(),
  AUDIT_SPILL_AT: intFrom(5_000),
  /** 链头外送：间隔与可选的 SIEM webhook */
  AUDIT_CHAIN_HEAD_INTERVAL_MS: intFrom(3_600_000),
  AUDIT_CHAIN_HEAD_WEBHOOK: z.url().optional(),

  /** 内部接口单独监听（只在内网可达，网关不转发） */
  CMASTER_MCP_INTERNAL_HOST: z.string().default('0.0.0.0'),
  CMASTER_MCP_INTERNAL_PORT: intFrom(8081),
  /** 视为 CMASTER 管理员的角色名（治理服务 /internal/mcp/users/{id}/admin-roles 返回） */
  CMASTER_ADMIN_ROLE: z.string().default('cmaster_admin'),
  /** 10 分钟内经清理接口吊销的授权数超过多少时告警 */
  /** 系统账号入口（设计 4.9）：业务系统经网关 AK/SK 调用。默认关闭；端口只能放行网关 */
  SYSTEM_MCP_ENABLED: bool,
  SYSTEM_MCP_HOST: z.string().default('0.0.0.0'),
  SYSTEM_MCP_PORT: intFrom(8082),
  /** 网关对 AK/SK 请求写入 X-User-Info 的 gatewayType */
  SYSTEM_GATEWAY_TYPE: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).default('openAPI'),
  /** 网关转发到系统账号端口时的 Host 白名单，逗号分隔；默认与对外端口相同 */
  SYSTEM_MCP_ALLOWED_HOSTS: z.string().optional(),
  RATE_SYSTEM_READ_PER_MIN: intFrom(600),
  RATE_SYSTEM_WRITE_PER_MIN: intFrom(60),
  MASS_REVOCATION_THRESHOLD: intFrom(200),

  RATE_USER_READ_PER_MIN: intFrom(60),
  RATE_USER_WRITE_PER_MIN: intFrom(10),
  RATE_CLIENT_PER_MIN: intFrom(600),
  REVOCATION_READ_CACHE_MS: intFrom(60_000),

  /** 内置定时任务（清理过期数据、预建审计分区、审计巡检），默认开启；需要 PG 存储 */
  JOBS_ENABLED: z.enum(['0', '1', 'true', 'false']).default('1').transform((v) => v === '1' || v === 'true'),
  /** 审计巡检平时增量核对，每隔这么多天全量重算一次 */
  AUDIT_VERIFY_FULL_DAYS: intFrom(7),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export interface Config {
  dev: boolean;
  publicUrl: string;
  /** MCP 端点的规范 URI（访问令牌的 aud） */
  resourceUrl: string;
  /** 授权服务器的 issuer */
  issuer: string;
  host: string;
  port: number;
  allowedHosts: string[];
  trustProxy: boolean;
  instanceId: string;
  signingJwks: { json: string } | { file: string } | { devFile: string };
  cookieKeys: string[] | 'dev-random';
  scopesSupported: string[];
  oauth: {
    store: 'pg' | 'memory';
    databaseUrl?: string;
    defaultResource: boolean;
    dcr: { enabled: boolean; maxClients: number; maxPerUser: number; allowedScopes: string[] };
    cimdAllowedHosts: string[];
  };
  handoff: { mode: 'http' | 'dev'; entryUrl?: string; redeemUrl?: string; timeoutMs: number };
  governance: { mode: 'http' | 'mock'; baseUrl?: string; userHeader: string; gatewayType: string; timeoutMs: number; killSwitchIntervalMs: number; killSwitchStaleMs: number };
  audit: {
    store: 'pg' | 'memory';
    databaseUrl?: string;
    readDatabaseUrl?: string;
    spool?: { dir: string; spillAt: number };
    chainHead: { intervalMs: number; webhookUrl?: string };
  };
  internal: { host: string; port: number; adminRole: string; massRevocationThreshold: number };
  system: { enabled: boolean; host: string; port: number; gatewayType: string; allowedHosts: string[] };
  rateLimit: { userReadPerMinute: number; userWritePerMinute: number; clientPerMinute: number; systemReadPerMinute: number; systemWritePerMinute: number };
  revocationReadCacheMs: number;
  jobs: { enabled: boolean; auditVerifyFullEveryMs: number };
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`配置不正确：\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.')}：${i.message}`));
  }
  const e = parsed.data;
  const problems: string[] = [];
  const production = e.NODE_ENV === 'production';
  if (production && e.CMASTER_MCP_DEV) problems.push('CMASTER_MCP_DEV 不能在 NODE_ENV=production 时开启');

  const publicUrl = e.CMASTER_MCP_PUBLIC_URL.replace(/\/+$/, '');
  if (!e.CMASTER_MCP_DEV && !publicUrl.startsWith('https://')) problems.push('CMASTER_MCP_PUBLIC_URL 必须是 HTTPS（OAuth 2.1 与 MCP 授权规范要求）');

  if (e.GOVERNANCE_MODE === 'mock' && !e.CMASTER_MCP_DEV) problems.push('GOVERNANCE_MODE=mock 只能在开发模式使用');
  if (e.GOVERNANCE_MODE === 'http' && !e.GOVERNANCE_BASE_URL) problems.push('缺少 GOVERNANCE_BASE_URL');
  if (e.AUDIT_STORE === 'memory' && !e.CMASTER_MCP_DEV) problems.push('AUDIT_STORE=memory 只能在开发模式使用');
  if (e.AUDIT_STORE === 'pg' && !e.AUDIT_DATABASE_URL) problems.push('缺少 AUDIT_DATABASE_URL');
  if (e.AUDIT_STORE === 'pg' && !e.AUDIT_READ_DATABASE_URL) problems.push('缺少 AUDIT_READ_DATABASE_URL（审计只读账号）');
  if (e.CMASTER_MCP_INTERNAL_PORT === e.CMASTER_MCP_PORT) problems.push('CMASTER_MCP_INTERNAL_PORT 不能与对外端口相同');
  if (e.SYSTEM_MCP_ENABLED && [e.CMASTER_MCP_PORT, e.CMASTER_MCP_INTERNAL_PORT].includes(e.SYSTEM_MCP_PORT)) {
    problems.push('SYSTEM_MCP_PORT 不能与对外端口、内部端口相同');
  }
  if (e.OAUTH_STORE === 'memory' && !e.CMASTER_MCP_DEV) problems.push('OAUTH_STORE=memory 只能在开发模式使用');
  if (e.OAUTH_STORE === 'pg' && !e.OAUTH_DATABASE_URL) problems.push('缺少 OAUTH_DATABASE_URL');
  if (e.AUTH_HANDOFF_MODE === 'dev' && !e.CMASTER_MCP_DEV) problems.push('AUTH_HANDOFF_MODE=dev 只能在开发模式使用');
  if (e.AUTH_HANDOFF_MODE === 'http' && (!e.AUTH_HANDOFF_ENTRY_URL || !e.AUTH_HANDOFF_REDEEM_URL)) {
    problems.push('缺少 AUTH_HANDOFF_ENTRY_URL 或 AUTH_HANDOFF_REDEEM_URL');
  }
  if (!e.CMASTER_MCP_DEV && !e.CMASTER_MCP_SIGNING_JWKS && !e.CMASTER_MCP_SIGNING_JWKS_FILE) problems.push('缺少访问令牌签名密钥 CMASTER_MCP_SIGNING_JWKS（或 _FILE）');
  const cookieKeys = (e.CMASTER_MCP_COOKIE_KEYS ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  if (!e.CMASTER_MCP_DEV && (!cookieKeys.length || cookieKeys.some((k) => k.length < 32))) problems.push('CMASTER_MCP_COOKIE_KEYS 至少一个、每个不少于 32 个字符');
  const dcrScopes = e.DCR_ALLOWED_SCOPES.split(/\s+/).filter(Boolean);
  const knownScopes = ['cmaster.capability.read', 'cmaster.run', 'cmaster.draft.write'];
  if (dcrScopes.some((s) => !knownScopes.includes(s))) problems.push('DCR_ALLOWED_SCOPES 只能包含 cmaster.* 的三个 scope');

  const prmScopes = e.PRM_SCOPES_SUPPORTED.split(/\s+/).filter(Boolean);
  if (!prmScopes.length || prmScopes.some((s) => !knownScopes.includes(s))) problems.push('PRM_SCOPES_SUPPORTED 只能包含 cmaster.* 的三个 scope');

  const issuer = `${publicUrl}/oauth`;
  const signingJwks = e.CMASTER_MCP_SIGNING_JWKS
    ? { json: e.CMASTER_MCP_SIGNING_JWKS }
    : e.CMASTER_MCP_SIGNING_JWKS_FILE
      ? { file: e.CMASTER_MCP_SIGNING_JWKS_FILE }
      : { devFile: '.dev/signing-jwks.json' };

  if (problems.length) throw new ConfigError(problems);

  const allowedHosts = (e.CMASTER_MCP_ALLOWED_HOSTS ?? new URL(publicUrl).hostname)
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);

  return {
    dev: e.CMASTER_MCP_DEV,
    publicUrl,
    resourceUrl: `${publicUrl}/mcp`,
    issuer,
    host: e.CMASTER_MCP_HOST,
    port: e.CMASTER_MCP_PORT,
    allowedHosts,
    trustProxy: e.CMASTER_MCP_TRUST_PROXY,
    instanceId: e.CMASTER_MCP_INSTANCE_ID ?? hostname(),
    signingJwks,
    cookieKeys: cookieKeys.length ? cookieKeys : 'dev-random',
    scopesSupported: prmScopes,
    oauth: {
      store: e.OAUTH_STORE,
      databaseUrl: e.OAUTH_DATABASE_URL,
      defaultResource: e.OAUTH_DEFAULT_RESOURCE,
      dcr: { enabled: e.DCR_ENABLED, maxClients: e.DCR_MAX_CLIENTS, maxPerUser: e.DCR_MAX_PER_USER, allowedScopes: dcrScopes },
      cimdAllowedHosts: (e.CIMD_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    },
    handoff: { mode: e.AUTH_HANDOFF_MODE, entryUrl: e.AUTH_HANDOFF_ENTRY_URL, redeemUrl: e.AUTH_HANDOFF_REDEEM_URL, timeoutMs: e.AUTH_TIMEOUT_MS },
    governance: {
      mode: e.GOVERNANCE_MODE,
      baseUrl: e.GOVERNANCE_BASE_URL,
      userHeader: e.GOVERNANCE_USER_HEADER,
      gatewayType: e.GOVERNANCE_GATEWAY_TYPE,
      timeoutMs: e.GOVERNANCE_TIMEOUT_MS,
      killSwitchIntervalMs: e.KILL_SWITCH_INTERVAL_MS,
      killSwitchStaleMs: e.KILL_SWITCH_STALE_MS,
    },
    audit: {
      store: e.AUDIT_STORE,
      databaseUrl: e.AUDIT_DATABASE_URL,
      readDatabaseUrl: e.AUDIT_READ_DATABASE_URL,
      spool: e.AUDIT_SPOOL_DIR ? { dir: e.AUDIT_SPOOL_DIR, spillAt: e.AUDIT_SPILL_AT } : undefined,
      chainHead: { intervalMs: e.AUDIT_CHAIN_HEAD_INTERVAL_MS, webhookUrl: e.AUDIT_CHAIN_HEAD_WEBHOOK },
    },
    internal: {
      host: e.CMASTER_MCP_INTERNAL_HOST,
      port: e.CMASTER_MCP_INTERNAL_PORT,
      adminRole: e.CMASTER_ADMIN_ROLE,
      massRevocationThreshold: e.MASS_REVOCATION_THRESHOLD,
    },
    rateLimit: {
      userReadPerMinute: e.RATE_USER_READ_PER_MIN,
      userWritePerMinute: e.RATE_USER_WRITE_PER_MIN,
      clientPerMinute: e.RATE_CLIENT_PER_MIN,
      systemReadPerMinute: e.RATE_SYSTEM_READ_PER_MIN,
      systemWritePerMinute: e.RATE_SYSTEM_WRITE_PER_MIN,
    },
    system: {
      enabled: e.SYSTEM_MCP_ENABLED,
      host: e.SYSTEM_MCP_HOST,
      port: e.SYSTEM_MCP_PORT,
      gatewayType: e.SYSTEM_GATEWAY_TYPE,
      allowedHosts: e.SYSTEM_MCP_ALLOWED_HOSTS ? e.SYSTEM_MCP_ALLOWED_HOSTS.split(',').map((h) => h.trim()).filter(Boolean) : allowedHosts,
    },
    revocationReadCacheMs: e.REVOCATION_READ_CACHE_MS,
    jobs: { enabled: e.JOBS_ENABLED, auditVerifyFullEveryMs: e.AUDIT_VERIFY_FULL_DAYS * 24 * 60 * 60_000 },
    logLevel: e.LOG_LEVEL,
  };
}
