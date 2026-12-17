-- CMASTER MCP 授权数据（设计 12.1「授权数据存储」）。在现有 PostgreSQL 实例上由运维账号执行。
-- 命名按内部规范：schema 为 public，编排 MCP 相关的表、索引、函数都以 t_orch_mcp_ 开头。
-- MCP 服务的业务账号对本文件与 003 的表有 SELECT / INSERT / UPDATE / DELETE（逐表授权，不能用 ON ALL TABLES：public 里还有审计表）。

-- oidc-provider 各模型的载荷。令牌类模型的 id 只存 SHA-256 摘要（'sha256:<hex>'），载荷里不含令牌本身。
CREATE TABLE IF NOT EXISTS public.t_orch_mcp_oidc_payload (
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

COMMENT ON TABLE public.t_orch_mcp_oidc_payload IS '编排 MCP 授权服务器数据（oidc-provider 各模型）：客户端、授权记录（model = Grant）、授权码、刷新令牌、会话、交互等';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.model       IS 'oidc-provider 模型名，如 Client、Grant、AuthorizationCode、RefreshToken、Session、Interaction';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.id          IS '记录 ID；令牌类模型存 sha256:<hex> 摘要，不存令牌本身';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.payload     IS '模型载荷（JSON），不含令牌明文；客户端密钥只存摘要';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.grant_id    IS '所属授权记录 ID，撤销授权时按它删除下属令牌';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.uid         IS '会话或交互的 uid';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.user_code   IS '设备码流程的用户码（未启用，保留给 oidc-provider）';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.account_id  IS '用户 ID（loginName）';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.client_id   IS '智能体客户端 ID';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.expires_at  IS '过期时间，NULL 表示不过期；过期 1 天后由 t_orch_mcp_purge_expired() 删除';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.consumed_at IS '消耗时间（授权码兑换、刷新令牌轮换），用于防重放';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.created_at  IS '创建时间';
COMMENT ON COLUMN public.t_orch_mcp_oidc_payload.updated_at  IS '最后更新时间';

CREATE INDEX IF NOT EXISTS t_orch_mcp_oidc_payload_grant    ON public.t_orch_mcp_oidc_payload (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS t_orch_mcp_oidc_payload_uid      ON public.t_orch_mcp_oidc_payload (model, uid) WHERE uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS t_orch_mcp_oidc_payload_usercode ON public.t_orch_mcp_oidc_payload (model, user_code) WHERE user_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS t_orch_mcp_oidc_payload_account  ON public.t_orch_mcp_oidc_payload (model, account_id) WHERE account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS t_orch_mcp_oidc_payload_client   ON public.t_orch_mcp_oidc_payload (model, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS t_orch_mcp_oidc_payload_expires  ON public.t_orch_mcp_oidc_payload (expires_at) WHERE expires_at IS NOT NULL;

-- 客户端停用（管理员停用、客户端粒度急停）。对预注册、CIMD、DCR 客户端都适用。
CREATE TABLE IF NOT EXISTS public.t_orch_mcp_client_status (
  client_id    text PRIMARY KEY,
  disabled_at  timestamptz NOT NULL,
  disabled_by  text        NOT NULL,
  reason       text        NOT NULL
);

COMMENT ON TABLE public.t_orch_mcp_client_status IS '编排 MCP 客户端停用记录：有记录即停用（管理员停用或客户端粒度急停），删除即启用';
COMMENT ON COLUMN public.t_orch_mcp_client_status.client_id   IS '智能体客户端 ID';
COMMENT ON COLUMN public.t_orch_mcp_client_status.disabled_at IS '停用时间';
COMMENT ON COLUMN public.t_orch_mcp_client_status.disabled_by IS '操作人用户 ID';
COMMENT ON COLUMN public.t_orch_mcp_client_status.reason      IS '停用原因（调用方填写，急停时为 kill_switch）';

-- 用户维度吊销（离职 / 调岗清理、用户粒度急停）：revoked_at 之前签发的令牌失效。
CREATE TABLE IF NOT EXISTS public.t_orch_mcp_user_revocation (
  user_id      text PRIMARY KEY,
  revoked_at   timestamptz NOT NULL,
  reason       text        NOT NULL
);

COMMENT ON TABLE public.t_orch_mcp_user_revocation IS '编排 MCP 用户维度吊销：revoked_at 及之前签发的访问令牌一律失效（离职、调岗清理或用户粒度急停）';
COMMENT ON COLUMN public.t_orch_mcp_user_revocation.user_id    IS '用户 ID（loginName）';
COMMENT ON COLUMN public.t_orch_mcp_user_revocation.revoked_at IS '最近一次吊销时间（只增不减）';
COMMENT ON COLUMN public.t_orch_mcp_user_revocation.reason     IS '吊销原因（调用方填写，急停时为 kill_switch）';

-- 过期数据清理：MCP 服务的内置定时任务每小时调用一次（业务账号），返回删除的行数。
CREATE OR REPLACE FUNCTION public.t_orch_mcp_purge_expired()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.t_orch_mcp_oidc_payload WHERE expires_at IS NOT NULL AND expires_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION public.t_orch_mcp_purge_expired() FROM PUBLIC;

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- CREATE ROLE cmaster_mcp_app LOGIN PASSWORD '...';
-- GRANT USAGE ON SCHEMA public TO cmaster_mcp_app;
-- GRANT SELECT, INSERT, UPDATE, DELETE ON public.t_orch_mcp_oidc_payload, public.t_orch_mcp_client_status, public.t_orch_mcp_user_revocation TO cmaster_mcp_app;
