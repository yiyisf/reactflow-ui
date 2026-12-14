import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { exportJWK, generateKeyPair, type JSONWebKeySet, type JWK } from 'jose';

/**
 * 访问令牌签名密钥（设计 3.4.4「密钥一览」）：ES256，存公司密钥管理服务，以私钥 JWKS 注入。
 * 轮换：新密钥先追加到末尾（只用于验证），全部实例重载后再移到最前（开始签名）；旧密钥保留至少「令牌有效期 + 公钥缓存时间」。
 */
export function parseSigningJwks(text: string): JSONWebKeySet {
  const jwks = JSON.parse(text) as JSONWebKeySet;
  if (!Array.isArray(jwks.keys) || !jwks.keys.length) throw new Error('签名密钥 JWKS 里没有密钥');
  for (const k of jwks.keys) {
    if (k.kty !== 'EC' || k.crv !== 'P-256' || !k.d) throw new Error('签名密钥只接受 EC P-256 私钥（ES256）');
    if (!k.kid) throw new Error('签名密钥必须带 kid');
    if ((k as JWK & { key_ops?: unknown }).key_ops) throw new Error('签名密钥不能带 key_ops');
  }
  return { keys: jwks.keys.map((k) => ({ ...k, alg: 'ES256', use: 'sig' })) };
}

/** 去掉私钥部分，得到可以发布 / 本进程验签用的公钥集 */
export function publicJwks(jwks: JSONWebKeySet): JSONWebKeySet {
  return {
    keys: jwks.keys.map(({ kty, crv, x, y, kid, alg, use }) => ({ kty, crv, x, y, kid, alg, use }) as JWK),
  };
}

export async function generateSigningJwks(): Promise<JSONWebKeySet> {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  return { keys: [{ ...(await exportJWK(privateKey)), kid: `es256-${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}`, alg: 'ES256', use: 'sig' }] };
}

/** 开发模式：没有配置密钥时在本地文件生成一把（dev:token 脚本与服务共用） */
export async function loadOrCreateDevSigningJwks(file: string): Promise<JSONWebKeySet> {
  if (existsSync(file)) return parseSigningJwks(readFileSync(file, 'utf8'));
  const jwks = await generateSigningJwks();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(jwks, null, 2), { mode: 0o600 });
  return jwks;
}
