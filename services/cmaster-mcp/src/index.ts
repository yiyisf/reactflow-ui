import { readFileSync } from 'node:fs';
import { createLocalJWKSet, createRemoteJWKSet, type JSONWebKeySet } from 'jose';
import pg from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { createTokenVerifier } from './auth/tokenVerifier.js';
import { MemoryRevocationStore, RevocationChecker } from './auth/revocation.js';
import { HttpGovernanceClient } from './governance/client.js';
import { MockGovernanceClient } from './governance/mock.js';
import { KillSwitchCache } from './governance/killSwitch.js';
import { RateLimiter } from './policy/rateLimit.js';
import { AuditWriter } from './audit/writer.js';
import { MemoryAuditStore } from './audit/memoryStore.js';
import { PgAuditStore } from './audit/pgStore.js';
import type { AuditStore } from './audit/types.js';
import type { GovernanceClient } from './governance/types.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;

async function main() {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });
  if (config.dev) logger.warn('dev_mode', { note: '开发模式：允许模拟治理服务、内存审计与本地 JWKS，禁止用于生产' });

  const getKey =
    'file' in config.jwks
      ? createLocalJWKSet(JSON.parse(readFileSync(config.jwks.file, 'utf8')) as JSONWebKeySet)
      : createRemoteJWKSet(new URL(config.jwks.url), { cacheMaxAge: 10 * 60 * 1000, cooldownDuration: 30_000 });
  const verifier = createTokenVerifier({ issuer: config.issuer, audience: config.resourceUrl, getKey });

  const governance: GovernanceClient =
    config.governance.mode === 'mock'
      ? new MockGovernanceClient()
      : new HttpGovernanceClient({ baseUrl: config.governance.baseUrl!, userHeader: config.governance.userHeader, timeoutMs: config.governance.timeoutMs });

  let pool: pg.Pool | undefined;
  let auditStore: AuditStore;
  if (config.audit.store === 'pg') {
    pool = new pg.Pool({ connectionString: config.audit.databaseUrl, max: 10, application_name: `cmaster-mcp:${config.instanceId}` });
    pool.on('error', (err) => logger.error('pg_pool_error', { error: String(err) }));
    auditStore = new PgAuditStore(pool);
  } else {
    auditStore = new MemoryAuditStore();
  }
  const audit = new AuditWriter(auditStore, { writer: `cmaster-mcp:${config.instanceId}`, logger });
  await audit.init().catch((err) => logger.error('audit_init_failed', { error: String(err) }));
  audit.start();

  const killSwitches = new KillSwitchCache(governance, {
    intervalMs: config.governance.killSwitchIntervalMs,
    staleAfterMs: config.governance.killSwitchStaleMs,
    logger,
  });
  killSwitches.start();

  // 批次 2 改为授权服务器的 PG 存储
  const revocation = new RevocationChecker(new MemoryRevocationStore(), { readCacheMs: config.revocationReadCacheMs });

  const app = createApp({
    version: VERSION,
    resourceUrl: config.resourceUrl,
    issuer: config.issuer,
    allowedHosts: config.allowedHosts,
    trustProxy: config.trustProxy,
    verifier,
    revocation,
    governance,
    killSwitches,
    rateLimiter: new RateLimiter(config.rateLimit),
    audit,
    logger,
  });

  const server = app.listen(config.port, config.host, () => {
    logger.info('listening', { host: config.host, port: config.port, resource: config.resourceUrl, version: VERSION });
  });
  // 工具调用最长 120 秒（与网关读超时一致，设计 3.5.2）
  server.requestTimeout = 130_000;
  server.headersTimeout = 15_000;

  const shutdown = async (signal: string) => {
    logger.info('shutdown', { signal });
    killSwitches.stop();
    server.close();
    await audit.stop();
    await pool?.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
