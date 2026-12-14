-- CMASTER MCP 授权数据（设计 12.1「授权数据存储」）。在现有 PostgreSQL 实例上由运维账号执行。
-- MCP 服务的业务账号对本 schema 有 SELECT / INSERT / UPDATE / DELETE。

CREATE SCHEMA IF NOT EXISTS cmaster_mcp;

-- oidc-provider 各模型的载荷。令牌类模型的 id 只存 SHA-256 摘要（'sha256:<hex>'），载荷里不含令牌本身。
CREATE TABLE IF NOT EXISTS cmaster_mcp.oidc_payload (
  model        text        NOT NULL,
  id           text        NOT NULL,
  payload      jsonb       NOT NULL,
  grant_id     text,
  uid          text,
  user_code    text,
  account_id   text,
  client_id    text,
  expires_at   timestamptz,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (model, id)
);

CREATE INDEX IF NOT EXISTS oidc_payload_grant    ON cmaster_mcp.oidc_payload (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payload_uid      ON cmaster_mcp.oidc_payload (model, uid) WHERE uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payload_usercode ON cmaster_mcp.oidc_payload (model, user_code) WHERE user_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payload_account  ON cmaster_mcp.oidc_payload (model, account_id) WHERE account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payload_client   ON cmaster_mcp.oidc_payload (model, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payload_expires  ON cmaster_mcp.oidc_payload (expires_at) WHERE expires_at IS NOT NULL;

-- 客户端停用（管理员停用、客户端粒度急停）。对预注册、CIMD、DCR 客户端都适用。
CREATE TABLE IF NOT EXISTS cmaster_mcp.client_status (
  client_id    text PRIMARY KEY,
  disabled_at  timestamptz NOT NULL,
  disabled_by  text        NOT NULL,
  reason       text        NOT NULL
);

-- 用户维度吊销（离职 / 调岗清理、用户粒度急停）：revoked_at 之前签发的令牌失效。
CREATE TABLE IF NOT EXISTS cmaster_mcp.user_revocation (
  user_id      text PRIMARY KEY,
  revoked_at   timestamptz NOT NULL,
  reason       text        NOT NULL
);

-- 过期数据清理：运维定时任务每小时执行 SELECT cmaster_mcp.purge_expired();
CREATE OR REPLACE FUNCTION cmaster_mcp.purge_expired()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  DELETE FROM cmaster_mcp.oidc_payload WHERE expires_at IS NOT NULL AND expires_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- CREATE ROLE cmaster_mcp_app LOGIN PASSWORD '...';
-- GRANT USAGE ON SCHEMA cmaster_mcp TO cmaster_mcp_app;
-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA cmaster_mcp TO cmaster_mcp_app;
