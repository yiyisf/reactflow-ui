import type { Pool } from 'pg';
import { AlreadyConsumedError, type ListedRecord, type OidcStore, type StoredRecord, type UpsertIndexes, decodeCursor, encodeCursor } from './store.js';

/** PostgreSQL 实现：表结构见 migrations/002_oauth.sql */
export class PgOidcStore implements OidcStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema = 'public',
  ) {}

  private t(name: string) {
    return `${this.schema}.t_orch_mcp_${name}`;
  }

  async upsert(model: string, key: string, payload: Record<string, unknown>, expiresAt: number | null, idx: UpsertIndexes) {
    await this.pool.query(
      `INSERT INTO ${this.t('oidc_payload')} (model, id, payload, grant_id, uid, user_code, account_id, client_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9))
       ON CONFLICT (model, id) DO UPDATE SET payload = EXCLUDED.payload, grant_id = EXCLUDED.grant_id, uid = EXCLUDED.uid,
         user_code = EXCLUDED.user_code, account_id = EXCLUDED.account_id, client_id = EXCLUDED.client_id,
         expires_at = EXCLUDED.expires_at, updated_at = now()`,
      [model, key, JSON.stringify(payload), idx.grantId ?? null, idx.uid ?? null, idx.userCode ?? null, idx.accountId ?? null, idx.clientId ?? null, expiresAt],
    );
  }

  async insert(model: string, key: string, payload: Record<string, unknown>, idx: Pick<UpsertIndexes, 'clientId'>) {
    const res = await this.pool.query(
      `INSERT INTO ${this.t('oidc_payload')} (model, id, payload, client_id) VALUES ($1, $2, $3, $4) ON CONFLICT (model, id) DO NOTHING`,
      [model, key, JSON.stringify(payload), idx.clientId ?? null],
    );
    return res.rowCount === 1;
  }

  async replace(model: string, key: string, expected: Record<string, unknown>, payload: Record<string, unknown>) {
    const res = await this.pool.query(
      `UPDATE ${this.t('oidc_payload')} SET payload = $4::jsonb, updated_at = now() WHERE model = $1 AND id = $2 AND payload = $3::jsonb`,
      [model, key, JSON.stringify(expected), JSON.stringify(payload)],
    );
    return res.rowCount === 1;
  }

  async find(model: string, key: string): Promise<StoredRecord | undefined> {
    const res = await this.pool.query(
      `SELECT payload, extract(epoch FROM expires_at)::bigint AS exp, extract(epoch FROM consumed_at)::bigint AS consumed
       FROM ${this.t('oidc_payload')} WHERE model = $1 AND id = $2 AND (expires_at IS NULL OR expires_at > now())`,
      [model, key],
    );
    const r = res.rows[0];
    return r ? toRecord(r) : undefined;
  }

  async findBy(model: string, field: 'uid' | 'userCode', value: string) {
    const col = field === 'uid' ? 'uid' : 'user_code';
    const res = await this.pool.query(
      `SELECT id, payload, extract(epoch FROM expires_at)::bigint AS exp, extract(epoch FROM consumed_at)::bigint AS consumed
       FROM ${this.t('oidc_payload')} WHERE model = $1 AND ${col} = $2 AND (expires_at IS NULL OR expires_at > now()) LIMIT 1`,
      [model, value],
    );
    const r = res.rows[0];
    return r ? { key: r.id as string, record: toRecord(r) } : undefined;
  }

  async consume(model: string, key: string, at: number) {
    const res = await this.pool.query(
      `UPDATE ${this.t('oidc_payload')} SET consumed_at = to_timestamp($3), updated_at = now()
       WHERE model = $1 AND id = $2 AND consumed_at IS NULL`,
      [model, key, at],
    );
    if (res.rowCount !== 1) throw new AlreadyConsumedError();
  }

  async destroy(model: string, key: string) {
    await this.pool.query(`DELETE FROM ${this.t('oidc_payload')} WHERE model = $1 AND id = $2`, [model, key]);
  }

  async revokeByGrantId(grantId: string) {
    await this.pool.query(`DELETE FROM ${this.t('oidc_payload')} WHERE grant_id = $1 AND model <> 'Grant'`, [grantId]);
  }

  async listGrantsByAccount(accountId: string) {
    const res = await this.pool.query(
      `SELECT id, payload, extract(epoch FROM expires_at)::bigint AS exp FROM ${this.t('oidc_payload')}
       WHERE model = 'Grant' AND account_id = $1 AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at`,
      [accountId],
    );
    return res.rows.map((r) => ({ grantId: r.id as string, payload: r.payload as Record<string, unknown>, expiresAt: r.exp === null ? null : Number(r.exp) }));
  }

  async listGrantIdsByClient(clientId: string) {
    const res = await this.pool.query(
      `SELECT id FROM ${this.t('oidc_payload')} WHERE model = 'Grant' AND client_id = $1 AND (expires_at IS NULL OR expires_at > now())`,
      [clientId],
    );
    return res.rows.map((r) => r.id as string);
  }

  async count(model: string, filter?: { registration?: string }) {
    const params: unknown[] = [model];
    let where = `model = $1 AND (expires_at IS NULL OR expires_at > now())`;
    if (filter?.registration) {
      params.push(filter.registration);
      where += ` AND payload->>'cmaster_registration' = $2`;
    }
    const res = await this.pool.query(`SELECT count(*)::int AS n FROM ${this.t('oidc_payload')} WHERE ${where}`, params);
    return res.rows[0].n as number;
  }

  async listModel(model: string): Promise<ListedRecord[]> {
    const res = await this.pool.query(
      `SELECT id, payload, extract(epoch FROM expires_at)::bigint AS exp, extract(epoch FROM created_at)::bigint AS created
       FROM ${this.t('oidc_payload')} WHERE model = $1 AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at, id`,
      [model],
    );
    return res.rows.map(toListed);
  }

  async listGrants(filter: { clientId?: string; accountId?: string }, page: { cursor?: string; limit: number }) {
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    let where = `model = 'Grant' AND (expires_at IS NULL OR expires_at > now())`;
    if (filter.clientId) where += ` AND client_id = ${p(filter.clientId)}`;
    if (filter.accountId) where += ` AND account_id = ${p(filter.accountId)}`;
    const after = decodeCursor(page.cursor);
    if (after) where += ` AND (extract(epoch FROM created_at)::bigint, id) > (${p(after[0])}::bigint, ${p(after[1])})`;
    const limit = p(page.limit + 1);
    const res = await this.pool.query(
      `SELECT id, payload, extract(epoch FROM expires_at)::bigint AS exp, extract(epoch FROM created_at)::bigint AS created
       FROM ${this.t('oidc_payload')} WHERE ${where}
       ORDER BY extract(epoch FROM created_at)::bigint, id LIMIT ${limit}`,
      params,
    );
    const rows = res.rows.map(toListed);
    const items = rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > page.limit && last ? encodeCursor(last.createdAt, last.key) : undefined };
  }

  async countGrantsByClient() {
    const res = await this.pool.query(
      `SELECT client_id, count(*)::int AS n FROM ${this.t('oidc_payload')}
       WHERE model = 'Grant' AND (expires_at IS NULL OR expires_at > now()) GROUP BY client_id`,
    );
    return new Map(res.rows.map((r) => [r.client_id as string, r.n as number]));
  }

  async listDisabledClients() {
    const res = await this.pool.query(`SELECT client_id, extract(epoch FROM disabled_at)::bigint AS at, reason FROM ${this.t('client_status')}`);
    return new Map(res.rows.map((r) => [r.client_id as string, { at: Number(r.at), reason: r.reason as string }]));
  }

  async getClientDisabled(clientId: string) {
    const res = await this.pool.query(
      `SELECT extract(epoch FROM disabled_at)::bigint AS at, reason FROM ${this.t('client_status')} WHERE client_id = $1`,
      [clientId],
    );
    const r = res.rows[0];
    return r ? { at: Number(r.at), reason: r.reason as string } : null;
  }

  async setClientDisabled(clientId: string, d: { by: string; reason: string } | null) {
    if (d) {
      await this.pool.query(
        `INSERT INTO ${this.t('client_status')} (client_id, disabled_at, disabled_by, reason) VALUES ($1, now(), $2, $3)
         ON CONFLICT (client_id) DO UPDATE SET disabled_at = now(), disabled_by = EXCLUDED.disabled_by, reason = EXCLUDED.reason`,
        [clientId, d.by, d.reason],
      );
    } else {
      await this.pool.query(`DELETE FROM ${this.t('client_status')} WHERE client_id = $1`, [clientId]);
    }
  }

  async getUserRevokedAt(userId: string) {
    const res = await this.pool.query(`SELECT extract(epoch FROM revoked_at)::bigint AS at FROM ${this.t('user_revocation')} WHERE user_id = $1`, [userId]);
    return res.rows[0] ? Number(res.rows[0].at) : null;
  }

  async setUserRevokedAt(userId: string, at: number, reason: string) {
    await this.pool.query(
      `INSERT INTO ${this.t('user_revocation')} (user_id, revoked_at, reason) VALUES ($1, to_timestamp($2), $3)
       ON CONFLICT (user_id) DO UPDATE SET revoked_at = GREATEST(${this.t('user_revocation')}.revoked_at, EXCLUDED.revoked_at), reason = EXCLUDED.reason`,
      [userId, at, reason],
    );
  }
}

function toListed(r: { id: string; payload: Record<string, unknown>; exp: string | null; created: string }): ListedRecord {
  return { key: r.id, payload: r.payload, expiresAt: r.exp === null ? null : Number(r.exp), createdAt: Number(r.created) };
}

function toRecord(r: { payload: Record<string, unknown>; exp: string | null; consumed: string | null }): StoredRecord {
  return { payload: r.payload, expiresAt: r.exp === null ? null : Number(r.exp), consumedAt: r.consumed === null ? null : Number(r.consumed) };
}
