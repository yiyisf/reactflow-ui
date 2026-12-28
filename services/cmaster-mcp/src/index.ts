import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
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
import { PlanService } from './plans/service.js';
import { MemoryPlanStore, type PlanStore } from './plans/store.js';
import { PgPlanStore } from './plans/pgStore.js';
import { KillSwitchCache } from './governance/killSwitch.js';
import { RateLimiter } from './policy/rateLimit.js';
import { AuditWriter } from './audit/writer.js';
import { MemoryAuditStore } from './audit/memoryStore.js';
import { PgAuditStore } from './audit/pgStore.js';
import type { AuditStore } from './audit/types.js';
import { type AuditReader, MemoryAuditReader, PgAuditReader } from './audit/reader.js';
import { startChainHeadExport } from './audit/export.js';
import { GrantService } from './internal/grants.js';
import { createSystemApp } from './system/app.js';
import { ClientAdminService } from './internal/clients.js';
import { createInternalApp } from './internal/app.js';
import { observeGauges, observeJobs } from './telemetry.js';
import { JobScheduler, type JobDefinition } from './jobs/scheduler.js';
import { PgJobStore } from './jobs/store.js';
import { auditPartitionsJob, auditVerifyJob, purgeExpiredJob } from './jobs/tasks.js';
import type { GovernanceClient } from './governance/types.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;

async function main() {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });
  if (config.dev) logger.warn('dev_mode', { note: '开发模式：允许模拟治理服务、内存存储与模拟登录，禁止用于生产' });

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
      : new HttpGovernanceClient({
          baseUrl: config.governance.baseUrl!,
          userHeader: config.governance.userHeader,
          gatewayType: config.governance.gatewayType,
          timeoutMs: config.governance.timeoutMs,
        });

  let pool: pg.Pool | undefined;
  let readPool: pg.Pool | undefined;
  let auditStore: AuditStore;
  let auditReader: AuditReader;
  if (config.audit.store === 'pg') {
    pool = new pg.Pool({ connectionString: config.audit.databaseUrl, max: 10, application_name: `cmaster-mcp:${config.instanceId}` });
    pool.on('error', (err) => logger.error('pg_pool_error', { error: String(err) }));
    auditStore = new PgAuditStore(pool);
    readPool = new pg.Pool({ connectionString: config.audit.readDatabaseUrl, max: 5, application_name: `cmaster-mcp-audit-read:${config.instanceId}` });
    readPool.on('error', (err) => logger.error('pg_pool_error', { pool: 'audit_read', error: String(err) }));
    auditReader = new PgAuditReader(readPool);
  } else {
    const memory = new MemoryAuditStore();
    auditStore = memory;
    auditReader = new MemoryAuditReader(memory);
  }
  const audit = new AuditWriter(auditStore, { writer: `cmaster-mcp:${config.instanceId}`, logger, spool: config.audit.spool });
  await audit.init().catch((err) => logger.error('audit_init_failed', { error: String(err) }));
  // 上次停机或 PG 不可用时落盘的事件先补写
  await audit.replaySpool().catch(() => {});
  audit.start();
  const stopChainHeadExport = startChainHeadExport(audit, { intervalMs: config.audit.chainHead.intervalMs, webhookUrl: config.audit.chainHead.webhookUrl, logger });

  const killSwitches = new KillSwitchCache(governance, {
    intervalMs: config.governance.killSwitchIntervalMs,
    staleAfterMs: config.governance.killSwitchStaleMs,
    logger,
  });
  killSwitches.start();

  let oauthPool: pg.Pool | undefined;
  let oidcStore: OidcStore;
  let planStore: PlanStore;
  if (config.oauth.store === 'pg') {
    oauthPool = new pg.Pool({ connectionString: config.oauth.databaseUrl, max: 10, application_name: `cmaster-mcp-oauth:${config.instanceId}` });
    oauthPool.on('error', (err) => logger.error('pg_pool_error', { pool: 'oauth', error: String(err) }));
    oidcStore = new PgOidcStore(oauthPool);
    // 计划与运行记录和授权数据在同一个库（public.t_orch_mcp_plan / t_orch_mcp_run，migrations/003_plans.sql）
    planStore = new PgPlanStore(oauthPool);
  } else {
    oidcStore = new MemoryOidcStore();
    planStore = new MemoryPlanStore();
  }
  const plans = new PlanService({
    governance,
    store: planStore,
    logger,
    // 启动请求的结果不确定时，至少等到治理服务超时之后才允许用同一幂等键重新尝试
    staleStartMs: config.governance.timeoutMs + 5_000,
    isCapabilityFrozen: (ctx, capabilityId) => {
      const v = killSwitches.check(ctx, true, capabilityId);
      return !v.allowed && v.reason === 'capability';
    },
  });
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

  const rateLimiter = new RateLimiter(config.rateLimit);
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
    plans,
    killSwitches,
    rateLimiter,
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

  observeGauges(() => ({ auditPending: audit.pending, auditSpoolFiles: audit.spoolFiles().length, killSwitchFresh: killSwitches.fresh }));

  const grantService = new GrantService({
    store: oidcStore,
    reader: auditReader,
    audit,
    revocation,
    resourceUrl: config.resourceUrl,
    logger,
    massRevocation: { windowMs: 10 * 60_000, threshold: config.internal.massRevocationThreshold },
  });
  const internalApp = createInternalApp({
    clients: new ClientAdminService({ store: oidcStore, audit, logger }),
    grants: grantService,
    governance,
    userHeader: config.governance.userHeader,
    adminRole: config.internal.adminRole,
    logger,
  });
  const internalServer = internalApp.listen(config.internal.port, config.internal.host, () => {
    logger.info('internal_listening', { host: config.internal.host, port: config.internal.port });
  });

  let systemServer: Server | undefined;
  if (config.system.enabled) {
    const systemApp = createSystemApp({
      version: VERSION,
      allowedHosts: config.system.allowedHosts,
      trustProxy: config.trustProxy,
      userHeader: config.governance.userHeader,
      gatewayType: config.system.gatewayType,
      store: oidcStore,
      revocation,
      governance,
      plans,
      killSwitches,
      rateLimiter,
      audit,
      logger,
    });
    systemServer = systemApp.listen(config.system.port, config.system.host, () => {
      logger.info('system_listening', { host: config.system.host, port: config.system.port, note: '只能放行网关' });
    });
    systemServer.requestTimeout = 130_000;
    systemServer.headersTimeout = 15_000;
  }

  // 内置定时任务（2026-12-17）：清理过期数据、预建审计分区、审计巡检；多实例按租约只由一个实例执行
  let scheduler: JobScheduler | undefined;
  if (config.jobs.enabled && oauthPool) {
    const jobs: JobDefinition[] = [purgeExpiredJob(oauthPool)];
    if (pool) jobs.push(auditPartitionsJob(pool));
    if (readPool) jobs.push(auditVerifyJob(readPool, { fullEveryMs: config.jobs.auditVerifyFullEveryMs }));
    scheduler = new JobScheduler(new PgJobStore(oauthPool), jobs, { instanceId: config.instanceId, logger });
    observeJobs(() => scheduler!.secondsSinceCompleted());
    scheduler.start();
    logger.info('jobs_started', { jobs: jobs.map((j) => j.name) });
  } else {
    logger.warn('jobs_disabled', { reason: config.jobs.enabled ? '授权数据不在 PG（开发模式）' : 'JOBS_ENABLED=0' });
  }

  const shutdown = async (signal: string) => {
    logger.info('shutdown', { signal });
    killSwitches.stop();
    stopChainHeadExport();
    await scheduler?.stop();
    server.close();
    internalServer.close();
    systemServer?.close();
    await audit.stop();
    await pool?.end();
    await oauthPool?.end();
    await readPool?.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
