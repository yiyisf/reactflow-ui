import type { RevocationStore, RevocationSubject } from '../auth/revocation.js';
import { isSystemClientId } from '../system/account.js';
import { tokenKey } from './adapter.js';
import type { OidcStore } from './store.js';

/**
 * 吊销状态（设计 4.3）：基于授权服务器自己的数据。
 * - 用户：吊销时刻之前签发的令牌失效（离职 / 调岗清理、用户粒度急停）；
 * - 客户端：停用（管理员停用、客户端粒度急停）；
 * - 授权记录：Grant 已被删除（用户撤销、刷新令牌重放、过期）。JWT 访问令牌不入库，所以要按 grant 是否还在判断。
 */
export class OidcRevocationStore implements RevocationStore {
  constructor(private readonly store: OidcStore) {}

  async check(s: RevocationSubject): Promise<'user' | 'grant' | 'client' | null> {
    // 系统账号没有令牌与授权记录，只看是否被停用（设计 4.9）
    if (isSystemClientId(s.clientId)) return (await this.store.getClientDisabled(s.clientId)) ? 'client' : null;
    const [revokedAt, disabled, grant] = await Promise.all([
      this.store.getUserRevokedAt(s.userId),
      this.store.getClientDisabled(s.clientId),
      this.store.find('Grant', tokenKey('Grant', s.grantId)),
    ]);
    if (revokedAt !== null && s.issuedAt <= revokedAt) return 'user';
    if (disabled) return 'client';
    if (!grant || grant.payload.accountId !== s.userId || grant.payload.clientId !== s.clientId) return 'grant';
    return null;
  }
}
