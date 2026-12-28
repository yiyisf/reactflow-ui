/**
 * 预注册客户端（设计 4.4）：服务端智能体平台、团队数字人、固定 client_id 的本地工具。
 * 只用于本机开发；实际环境由管理员经内部接口 POST /internal/admin/clients 登记（会写审计）。
 *
 *   OAUTH_DATABASE_URL=postgres://… npm run client:register -- \
 *     --name "运维智能体平台" --kind confidential --redirect https://agent.example.internal/oauth/callback \
 *     [--scope "cmaster.capability.read cmaster.run"] [--shared] [--owner u123:张三] [--platform "运维智能体平台"] [--id my-client]
 *
 * 机密客户端的密钥只在这里显示一次，库里只存摘要；90 天后过期。已登记过的 --id 不能重复登记，换密钥用 rotate-secret 接口。
 */
import pg from 'pg';
import { registerClient } from '../src/oauth/clients.js';
import { PgOidcStore } from '../src/oauth/pgStore.js';

const args = process.argv.slice(2);
const all = (name: string) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1]!] : []));
const one = (name: string) => all(name)[0];

const url = process.env.OAUTH_DATABASE_URL;
if (!url) throw new Error('缺少 OAUTH_DATABASE_URL');
const name = one('name');
const kind = one('kind');
if (!name || (kind !== 'confidential' && kind !== 'public')) throw new Error('需要 --name 与 --kind confidential|public');
const owner = one('owner');

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const res = await registerClient(new PgOidcStore(pool), {
    clientId: one('id'),
    name,
    kind,
    redirectUris: all('redirect'),
    scopes: one('scope')?.split(' ').filter(Boolean),
    shared: args.includes('--shared'),
    owner: owner ? { id: owner.split(':')[0]!, name: owner.split(':').slice(1).join(':') || owner } : undefined,
    platform: one('platform'),
  });
  console.log(`client_id: ${res.clientId}`);
  if (res.clientSecret) {
    console.log(`client_secret: ${res.clientSecret}`);
    console.log(`client_secret_expires_at: ${new Date(res.clientSecretExpiresAt! * 1000).toISOString()}`);
    console.log('密钥只显示这一次，请立即交给平台负责人保存。');
  }
} finally {
  await pool.end();
}
