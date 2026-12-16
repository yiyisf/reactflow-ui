-- CMASTER MCP 计划与运行记录（设计 7.1「计划与执行两步」）。在现有 PostgreSQL 实例上由运维账号执行，可重复执行。
-- 治理服务没有计划的概念：计划、幂等键与 MCP 启动的运行都记在这里；运行本身在 Conductor。
-- MCP 服务的业务账号（与 002 相同）对这两张表有 SELECT / INSERT / UPDATE / DELETE。

CREATE SCHEMA IF NOT EXISTS cmaster_mcp;

-- 计划：30 分钟有效，执行时消耗（consumed_at），只能执行一次。
CREATE TABLE IF NOT EXISTS cmaster_mcp.plan (
  plan_id      text        PRIMARY KEY,
  user_id      text        NOT NULL,
  client_id    text        NOT NULL,
  plan_digest  text        NOT NULL,
  body         jsonb       NOT NULL,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz
);

CREATE INDEX IF NOT EXISTS plan_expires ON cmaster_mcp.plan (expires_at);

-- 运行：（用户、客户端、幂等键）唯一；correlation_id 传给 Conductor，用于确认「是否已经启动过」。
CREATE TABLE IF NOT EXISTS cmaster_mcp.run (
  user_id          text        NOT NULL,
  client_id        text        NOT NULL,
  idempotency_key  text        NOT NULL,
  plan_id          text        NOT NULL,
  correlation_id   text        NOT NULL UNIQUE,
  state            text        NOT NULL CHECK (state IN ('starting', 'started')),
  workflow_id      text        UNIQUE,
  body             jsonb       NOT NULL,
  attempt_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL,
  started_at       timestamptz,
  PRIMARY KEY (user_id, client_id, idempotency_key)
);

-- 过期数据清理（替换 002 的同名函数）：运维定时任务每小时执行 SELECT cmaster_mcp.purge_expired();
-- 计划过期 1 天后删除；运行记录保留 90 天（之后经 MCP 查不到这次运行，Conductor 与审计里仍有）。
CREATE OR REPLACE FUNCTION cmaster_mcp.purge_expired()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer; m integer; r integer;
BEGIN
  DELETE FROM cmaster_mcp.oidc_payload WHERE expires_at IS NOT NULL AND expires_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM cmaster_mcp.plan WHERE expires_at < now() - interval '1 day';
  GET DIAGNOSTICS m = ROW_COUNT;
  DELETE FROM cmaster_mcp.run WHERE created_at < now() - interval '90 days';
  GET DIAGNOSTICS r = ROW_COUNT;
  RETURN n + m + r;
END $$;

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- GRANT SELECT, INSERT, UPDATE, DELETE ON cmaster_mcp.plan, cmaster_mcp.run TO cmaster_mcp_app;
