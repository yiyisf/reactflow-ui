/**
 * 开发模式：生成本地签名密钥并签发一个访问令牌，用于在授权服务器（批次 2）就绪前手工调试 /mcp。
 *
 *   npm run dev:token -- --sub u123 --scope "cmaster.capability.read cmaster.run" [--shared] [--reg dcr]
 *
 * 公钥写到 .dev/jwks.json（CMASTER_MCP_JWKS_FILE 指向它），私钥写到 .dev/jwks-private.json。不要用于生产。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';

const args = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const flag = (name: string) => args.includes(`--${name}`);

const publicUrl = (process.env.CMASTER_MCP_PUBLIC_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
mkdirSync('.dev', { recursive: true });

let privateJwk: JWK;
if (existsSync('.dev/jwks-private.json')) {
  privateJwk = JSON.parse(readFileSync('.dev/jwks-private.json', 'utf8')) as JWK;
} else {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  privateJwk = { ...(await exportJWK(privateKey)), kid: `dev-${Date.now()}`, alg: 'ES256', use: 'sig' };
  const publicJwk = { ...(await exportJWK(publicKey)), kid: privateJwk.kid, alg: 'ES256', use: 'sig' };
  writeFileSync('.dev/jwks-private.json', JSON.stringify(privateJwk, null, 2));
  writeFileSync('.dev/jwks.json', JSON.stringify({ keys: [publicJwk] }, null, 2));
}

const key = await importJWK(privateJwk, 'ES256');
const token = await new SignJWT({
  client_id: opt('client', 'dev-client'),
  scope: opt('scope', 'cmaster.capability.read cmaster.run'),
  grant_id: opt('grant', `grant-${randomUUID()}`),
  cmaster: { reg: opt('reg', 'registered'), shared: flag('shared'), client_name: opt('client-name', '本地调试客户端') },
})
  .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: privateJwk.kid })
  .setIssuer(`${publicUrl}/oauth`)
  .setAudience(`${publicUrl}/mcp`)
  .setSubject(opt('sub', 'u123')!)
  .setJti(randomUUID())
  .setIssuedAt()
  .setExpirationTime(opt('ttl', '1h')!)
  .sign(key);

process.stdout.write(token + '\n');
