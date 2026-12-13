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
  /** 访问令牌公钥：JWKS 地址（批次 2 起默认是本服务的 /oauth/jwks） */
  CMASTER_MCP_JWKS_URL: z.url().optional(),
  /** 开发模式：用本地文件里的 JWKS 公钥 */
  CMASTER_MCP_JWKS_FILE: z.string().optional(),

  GOVERNANCE_MODE: z.enum(['http', 'mock']).default('http'),
  GOVERNANCE_BASE_URL: z.url().optional(),
  GOVERNANCE_USER_HEADER: z.string().regex(/^[A-Za-z0-9-]+$/).default('X-User-Id'),
  GOVERNANCE_TIMEOUT_MS: intFrom(10_000),
  KILL_SWITCH_INTERVAL_MS: intFrom(5_000),
  KILL_SWITCH_STALE_MS: intFrom(30_000),

  AUDIT_STORE: z.enum(['pg', 'memory']).default('pg'),
  AUDIT_DATABASE_URL: z.string().optional(),

  RATE_USER_READ_PER_MIN: intFrom(60),
  RATE_USER_WRITE_PER_MIN: intFrom(10),
  RATE_CLIENT_PER_MIN: intFrom(600),
  REVOCATION_READ_CACHE_MS: intFrom(60_000),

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
  jwks: { url: string } | { file: string };
  governance: { mode: 'http' | 'mock'; baseUrl?: string; userHeader: string; timeoutMs: number; killSwitchIntervalMs: number; killSwitchStaleMs: number };
  audit: { store: 'pg' | 'memory'; databaseUrl?: string };
  rateLimit: { userReadPerMinute: number; userWritePerMinute: number; clientPerMinute: number };
  revocationReadCacheMs: number;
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
  if (e.CMASTER_MCP_JWKS_FILE && !e.CMASTER_MCP_DEV) problems.push('CMASTER_MCP_JWKS_FILE 只能在开发模式使用');

  const issuer = `${publicUrl}/oauth`;
  const jwks = e.CMASTER_MCP_JWKS_FILE ? { file: e.CMASTER_MCP_JWKS_FILE } : { url: e.CMASTER_MCP_JWKS_URL ?? `${issuer}/jwks` };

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
    jwks,
    governance: {
      mode: e.GOVERNANCE_MODE,
      baseUrl: e.GOVERNANCE_BASE_URL,
      userHeader: e.GOVERNANCE_USER_HEADER,
      timeoutMs: e.GOVERNANCE_TIMEOUT_MS,
      killSwitchIntervalMs: e.KILL_SWITCH_INTERVAL_MS,
      killSwitchStaleMs: e.KILL_SWITCH_STALE_MS,
    },
    audit: { store: e.AUDIT_STORE, databaseUrl: e.AUDIT_DATABASE_URL },
    rateLimit: {
      userReadPerMinute: e.RATE_USER_READ_PER_MIN,
      userWritePerMinute: e.RATE_USER_WRITE_PER_MIN,
      clientPerMinute: e.RATE_CLIENT_PER_MIN,
    },
    revocationReadCacheMs: e.REVOCATION_READ_CACHE_MS,
    logLevel: e.LOG_LEVEL,
  };
}
