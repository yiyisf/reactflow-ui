-- CMASTER MCP 计划与运行记录（设计 7.1「计划与执行两步」）。在现有 PostgreSQL 实例上由运维账号执行，可重复执行。
-- 治理服务没有计划的概念：计划、幂等键与 MCP 启动的运行都记在这里；运行本身在 Conductor。
-- MCP 服务的业务账号（与 002 相同）对这两张表有 SELECT / INSERT / UPDATE / DELETE。

-- 计划：30 分钟有效，执行时消耗（consumed_at），只能执行一次。
CREATE TABLE IF NOT EXISTS public.t_orch_mcp_plan (
  plan_id      text        PRIMARY KEY,
  user_id      text        NOT NULL,
  client_id    text        NOT NULL,
  plan_digest  text        NOT NULL,
  body         jsonb       NOT NULL,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz
);

COMMENT ON TABLE public.t_orch_mcp_plan IS '编排 MCP 运行计划：绑定能力版本与参数，30 分钟有效，只能执行一次（设计 7.1）';
COMMENT ON COLUMN public.t_orch_mcp_plan.plan_id     IS '计划 ID（plan_<UUID>）';
COMMENT ON COLUMN public.t_orch_mcp_plan.user_id     IS '调用人用户 ID（loginName）';
COMMENT ON COLUMN public.t_orch_mcp_plan.client_id   IS '生成计划的智能体客户端 ID';
COMMENT ON COLUMN public.t_orch_mcp_plan.plan_digest IS '计划摘要：能力与流程的名称和版本、规范化参数、风险级别、调用人与客户端的 SHA-256';
COMMENT ON COLUMN public.t_orch_mcp_plan.body        IS '计划内容（JSON）：能力快照、参数、buId、structId、授权 ID、摘要说明';
COMMENT ON COLUMN public.t_orch_mcp_plan.created_at  IS '生成时间';
COMMENT ON COLUMN public.t_orch_mcp_plan.expires_at  IS '失效时间（生成后 30 分钟），过期 1 天后清理';
COMMENT ON COLUMN public.t_orch_mcp_plan.consumed_at IS '执行时间，非空表示已执行，不能再用';

CREATE INDEX IF NOT EXISTS t_orch_mcp_plan_expires ON public.t_orch_mcp_plan (expires_at);

-- 运行：（用户、客户端、幂等键）唯一；correlation_id 传给 Conductor，用于确认「是否已经启动过」。
CREATE TABLE IF NOT EXISTS public.t_orch_mcp_run (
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

COMMENT ON TABLE public.t_orch_mcp_run IS '编排 MCP 经 MCP 启动的运行：按（用户、客户端、幂等键）去重，保留 90 天';
COMMENT ON COLUMN public.t_orch_mcp_run.user_id         IS '调用人用户 ID（loginName）';
COMMENT ON COLUMN public.t_orch_mcp_run.client_id       IS '智能体客户端 ID';
COMMENT ON COLUMN public.t_orch_mcp_run.idempotency_key IS 'apply_plan 传入的幂等键';
COMMENT ON COLUMN public.t_orch_mcp_run.plan_id         IS '执行的计划 ID';
COMMENT ON COLUMN public.t_orch_mcp_run.correlation_id  IS '传给 Conductor 的 correlationId（由幂等键决定），用于确认是否已经启动';
COMMENT ON COLUMN public.t_orch_mcp_run.state           IS 'starting：已登记、启动结果未确认；started：已拿到 workflowId';
COMMENT ON COLUMN public.t_orch_mcp_run.workflow_id     IS 'Conductor 运行实例 ID，启动成功后写入';
COMMENT ON COLUMN public.t_orch_mcp_run.body            IS '能力快照（JSON）：能力与流程的名称和版本、风险级别、输出 Schema（用于按声明披露输出）等';
COMMENT ON COLUMN public.t_orch_mcp_run.attempt_at      IS '最近一次尝试启动的时间，用于超时后由单个请求重试';
COMMENT ON COLUMN public.t_orch_mcp_run.created_at      IS '登记时间，90 天后清理';
COMMENT ON COLUMN public.t_orch_mcp_run.started_at      IS '确认启动的时间';

-- 过期数据清理（替换 002 的同名函数）：MCP 服务的内置定时任务每小时调用一次（业务账号）。
-- 计划过期 1 天后删除；运行记录保留 90 天（之后经 MCP 查不到这次运行，Conductor 与审计里仍有）。
CREATE OR REPLACE FUNCTION public.t_orch_mcp_purge_expired()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer; m integer; r integer;
BEGIN
  DELETE FROM public.t_orch_mcp_oidc_payload WHERE expires_at IS NOT NULL AND expires_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM public.t_orch_mcp_plan WHERE expires_at < now() - interval '1 day';
  GET DIAGNOSTICS m = ROW_COUNT;
  DELETE FROM public.t_orch_mcp_run WHERE created_at < now() - interval '90 days';
  GET DIAGNOSTICS r = ROW_COUNT;
  RETURN n + m + r;
END $$;

REVOKE ALL ON FUNCTION public.t_orch_mcp_purge_expired() FROM PUBLIC;

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- GRANT SELECT, INSERT, UPDATE, DELETE ON public.t_orch_mcp_plan, public.t_orch_mcp_run TO cmaster_mcp_app;
