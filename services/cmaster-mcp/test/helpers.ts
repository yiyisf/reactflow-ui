import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type CryptoKey, type JSONWebKeySet } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createTokenVerifier } from '../src/auth/tokenVerifier.js';
import { MemoryRevocationStore, RevocationChecker } from '../src/auth/revocation.js';
import { MockGovernanceClient } from '../src/governance/mock.js';
import { PlanService } from '../src/plans/service.js';
import { MemoryPlanStore } from '../src/plans/store.js';
import { KillSwitchCache } from '../src/governance/killSwitch.js';
import { RateLimiter, type RateLimitOptions } from '../src/policy/rateLimit.js';
import { AuditWriter } from '../src/audit/writer.js';
import { MemoryAuditStore } from '../src/audit/memoryStore.js';
import { silentLogger } from '../src/log.js';

export const PUBLIC = 'https://cmaster-mcp.test.internal';
export const ISSUER = `${PUBLIC}/oauth`;
export const RESOURCE = `${PUBLIC}/mcp`;

export interface Keys {
  privateKey: CryptoKey;
  jwks: JSONWebKeySet;
  kid: string;
}

export async function makeKeys(): Promise<Keys> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const kid = `k-${randomUUID()}`;
  return { privateKey, kid, jwks: { keys: [{ ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' }] } };
}

export interface TokenOptions {
  sub?: string;
  clientId?: string;
  scope?: string;
  grantId?: string;
  reg?: 'registered' | 'cimd' | 'dcr';
  shared?: boolean;
  clientName?: string;
  buId?: string | number;
  structId?: string | number;
  iss?: string;
  aud?: string;
  typ?: string;
  exp?: string | number;
  iat?: number;
  omit?: string[];
}

export async function signToken(keys: Keys, o: TokenOptions = {}): Promise<string> {
  const claims: Record<string, unknown> = {
    client_id: o.clientId ?? 'client-a',
    scope: o.scope ?? 'cmaster.capability.read cmaster.run',
    grant_id: o.grantId ?? 'grant-1',
    cmaster: { reg: o.reg ?? 'registered', shared: o.shared ?? false, client_name: o.clientName ?? 'opencode', bu_id: o.buId ?? 'BU01', struct_id: o.structId ?? 'S100' },
  };
  for (const k of o.omit ?? []) delete claims[k];
  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', typ: o.typ ?? 'at+jwt', kid: keys.kid })
    .setIssuer(o.iss ?? ISSUER)
    .setAudience(o.aud ?? RESOURCE)
    .setJti(randomUUID())
    .setIssuedAt(o.iat)
    .setExpirationTime(o.exp ?? '5m');
  if (!(o.omit ?? []).includes('sub')) jwt = jwt.setSubject(o.sub ?? 'u123');
  return jwt.sign(keys.privateKey);
}

export interface Harness {
  url: string;
  keys: Keys;
  governance: MockGovernanceClient;
  planStore: MemoryPlanStore;
  now: { ms: number };
  auditStore: MemoryAuditStore;
  audit: AuditWriter;
  revocationStore: MemoryRevocationStore;
  killSwitches: KillSwitchCache;
  close(): Promise<void>;
  connect(token: string, meta?: Record<string, unknown>): Promise<Client>;
}

export async function startHarness(opts: { rateLimit?: Partial<RateLimitOptions> } = {}): Promise<Harness> {
  const keys = await makeKeys();
  const governance = new MockGovernanceClient();
  const planStore = new MemoryPlanStore();
  // 计划服务的时钟可调（测试计划过期与启动重试）；0 表示用真实时间
  const now = { ms: 0 };
  const auditStore = new MemoryAuditStore();
  const audit = new AuditWriter(auditStore, { writer: 'cmaster-mcp:test', logger: silentLogger });
  const revocationStore = new MemoryRevocationStore();
  const killSwitches = new KillSwitchCache(governance, { intervalMs: 5000, staleAfterMs: 30_000, logger: silentLogger });
  await killSwitches.refresh();
  const app = createApp({
    version: '0.0.0-test',
    resourceUrl: RESOURCE,
    issuer: ISSUER,
    allowedHosts: [],
    trustProxy: false,
    verifier: createTokenVerifier({ issuer: ISSUER, audience: RESOURCE, getKey: createLocalJWKSet(keys.jwks) }),
    revocation: new RevocationChecker(revocationStore, { readCacheMs: 60_000 }),
    governance,
    plans: new PlanService({
      governance,
      store: planStore,
      logger: silentLogger,
      staleStartMs: 15_000,
      now: () => now.ms || Date.now(),
      isCapabilityFrozen: (ctx, id) => {
        const v = killSwitches.check(ctx, true, id);
        return !v.allowed && v.reason === 'capability';
      },
    }),
    killSwitches,
    rateLimiter: new RateLimiter({ userReadPerMinute: 1000, userWritePerMinute: 1000, clientPerMinute: 10_000, ...opts.rateLimit }),
    audit,
    logger: silentLogger,
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clients: Client[] = [];
  return {
    url,
    keys,
    governance,
    planStore,
    now,
    auditStore,
    audit,
    revocationStore,
    killSwitches,
    async connect(token: string) {
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    async close() {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      killSwitches.stop();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** 直接发一个 JSON-RPC 请求（不经 SDK 客户端），用来断言 HTTP 状态与响应头 */
export async function rawRpc(url: string, token: string | undefined, body: unknown, extraHeaders: Record<string, string> = {}) {
  return fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

export function structured(result: unknown): Record<string, any> {
  return (result as { structuredContent: Record<string, any> }).structuredContent;
}
