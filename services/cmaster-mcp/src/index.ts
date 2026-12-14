import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createLocalJWKSet } from 'jose';
import pg from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { createTokenVerifier } from './auth/tokenVerifier.js';
import { RevocationChecker } from './auth/revocation.js';
import { DevHandoffBackend, HttpHandoffBackend, type HandoffBackend } from './auth/handoff.js';
import { createAuthorizationServer } from './oauth/provider.js';
import { mountAuthorizationServer } from './oauth/mount.js';
import { loadOrCreateDevSigningJwks, parseSigningJwks, publicJwks } from './oauth/keys.js';
import { MemoryOidcStore, type OidcStore } from './oauth/store.js';
import { PgOidcStore } from './oauth/pgStore.js';
import { OidcRevocationStore } from './oauth/revocationStore.js';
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

  const signingJwks =
    'json' in config.signingJwks
      ? parseSigningJwks(config.signingJwks.json)
      : 'file' in config.signingJwks
        ? parseSigningJwks(readFileSync(config.signingJwks.file, 'utf8'))
        : await loadOrCreateDevSigningJwks(config.signingJwks.devFile);
  // 授权服务器与 MCP 端点同进程：直接用签名密钥的公钥验签，不经 HTTP 取 JWKS
  const verifier = createTokenVerifier({ issuer: config.issuer, audience: config.resourceUrl, getKey: createLocalJWKSet(publicJwks(signingJwks)) });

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

  let oauthPool: pg.Pool | undefined;
  let oidcStore: OidcStore;
  if (config.oauth.store === 'pg') {
    oauthPool = new pg.Pool({ connectionString: config.oauth.databaseUrl, max: 10, application_name: `cmaster-mcp-oauth:${config.instanceId}` });
    oauthPool.on('error', (err) => logger.error('pg_pool_error', { pool: 'oauth', error: String(err) }));
    oidcStore = new PgOidcStore(oauthPool);
  } else {
    oidcStore = new MemoryOidcStore();
  }
  const revocation = new RevocationChecker(new OidcRevocationStore(oidcStore), { readCacheMs: config.revocationReadCacheMs });

  const devHandoff = config.handoff.mode === 'dev' ? new DevHandoffBackend(config.publicUrl) : undefined;
  const handoff: HandoffBackend =
    devHandoff ?? new HttpHandoffBackend({ entryUrl: config.handoff.entryUrl!, redeemUrl: config.handoff.redeemUrl!, timeoutMs: config.handoff.timeoutMs });

  const provider = createAuthorizationServer({
    issuer: config.issuer,
    resourceUrl: config.resourceUrl,
    store: oidcStore,
    signingJwks,
    cookieKeys: config.cookieKeys === 'dev-random' ? [randomBytes(32).toString('base64url')] : config.cookieKeys,
    dcr: config.oauth.dcr,
    cimdAllowedHosts: config.oauth.cimdAllowedHosts,
    defaultResource: config.oauth.defaultResource,
    trustProxy: config.trustProxy,
    audit,
    logger,
    onGrantRevoked: (grantId) => revocation.forget((x) => x.grantId === grantId),
  });

  const app = createApp({
    version: VERSION,
    resourceUrl: config.resourceUrl,
    issuer: config.issuer,
    scopesSupported: config.scopesSupported,
    allowedHosts: config.allowedHosts,
    trustProxy: config.trustProxy,
    verifier,
    revocation,
    governance,
    killSwitches,
    rateLimiter: new RateLimiter(config.rateLimit),
    audit,
    logger,
    mount: (a) =>
      mountAuthorizationServer(a, provider, config.issuer, {
        store: oidcStore,
        handoff,
        devHandoff,
        audit,
        logger,
        publicUrl: config.publicUrl,
        resourceUrl: config.resourceUrl,
        maxDcrGrantsPerUser: config.oauth.dcr.maxPerUser,
      }),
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
    await oauthPool?.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
