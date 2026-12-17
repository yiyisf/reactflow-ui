-- CMASTER MCP 内置定时任务的状态（清理过期数据、预建审计分区、审计巡检）。在现有 PostgreSQL 实例上由运维账号执行，可重复执行。
-- 命名按内部规范：schema 为 public，编排 MCP 相关的表、索引、函数都以 t_orch_mcp_ 开头。
-- 多实例部署时每个实例每分钟检查一次到期的任务，用租约（lease_owner、lease_until）保证同一时刻只有一个实例执行；
-- 执行的实例崩溃时租约到期后由其他实例接手。MCP 服务的业务账号（与 002 相同）对本表有 SELECT / INSERT / UPDATE。

CREATE TABLE IF NOT EXISTS public.t_orch_mcp_job (
  job_name          text        PRIMARY KEY,
  next_due_at       timestamptz NOT NULL DEFAULT now(),
  lease_owner       text,
  lease_until       timestamptz,
  last_started_at   timestamptz,
  last_finished_at  timestamptz,
  last_status       text        CHECK (last_status IS NULL OR last_status IN ('success', 'alert', 'failed')),
  last_error        text,
  last_completed_at timestamptz,
  state             jsonb       NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE public.t_orch_mcp_job IS '编排 MCP 内置定时任务的状态：到期时间、执行租约、最近一次结果与任务自己的进度';
COMMENT ON COLUMN public.t_orch_mcp_job.job_name          IS '任务名：purge_expired 清理过期数据、audit_partitions 预建审计分区、audit_verify 审计巡检';
COMMENT ON COLUMN public.t_orch_mcp_job.next_due_at       IS '下次到期时间；成功后按任务周期推后，失败后按重试间隔推后';
COMMENT ON COLUMN public.t_orch_mcp_job.lease_owner       IS '正在执行的实例 ID，空表示没有实例在执行';
COMMENT ON COLUMN public.t_orch_mcp_job.lease_until       IS '执行租约到期时间；实例崩溃时到期后由其他实例接手';
COMMENT ON COLUMN public.t_orch_mcp_job.last_started_at   IS '最近一次开始执行的时间';
COMMENT ON COLUMN public.t_orch_mcp_job.last_finished_at  IS '最近一次执行结束的时间';
COMMENT ON COLUMN public.t_orch_mcp_job.last_status       IS '最近一次结果：success 成功、alert 执行完成但发现问题（如审计哈希链不一致）、failed 执行出错';
COMMENT ON COLUMN public.t_orch_mcp_job.last_error        IS '最近一次出错或发现问题的说明，成功时为空';
COMMENT ON COLUMN public.t_orch_mcp_job.last_completed_at IS '最近一次执行完成（success 或 alert）的时间，监控按它判断任务是否长时间没有执行';
COMMENT ON COLUMN public.t_orch_mcp_job.state             IS '任务自己的进度（JSON），如审计巡检每条链已核对到的 writer_seq 与 hash';

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- GRANT SELECT, INSERT, UPDATE ON public.t_orch_mcp_job TO cmaster_mcp_app;
-- GRANT EXECUTE ON FUNCTION public.t_orch_mcp_purge_expired() TO cmaster_mcp_app;
