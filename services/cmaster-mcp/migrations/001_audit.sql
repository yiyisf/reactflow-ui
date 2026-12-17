-- CMASTER MCP 审计表（设计 11.3、11.4）。在现有 PostgreSQL 实例上由运维账号执行。
-- 命名按内部规范：schema 为 public，编排 MCP 相关的表、索引、函数都以 t_orch_mcp_ 开头。
-- 写入方（cmaster-mcp、governance）的账号只有 INSERT 与读链头所需的 SELECT；查询走只读账号。

CREATE TABLE IF NOT EXISTS public.t_orch_mcp_audit_event (
  id              bigint GENERATED ALWAYS AS IDENTITY,
  event_time      timestamptz NOT NULL,
  writer          text        NOT NULL,      -- 链名：'cmaster-mcp:<实例 ID>' | 'governance:<实例 ID>'
  writer_seq      bigint      NOT NULL,      -- 每条链单调递增、连续
  category        text        NOT NULL CHECK (category IN ('auth', 'mcp_call', 'decision', 'run', 'admin')),
  event_type      text        NOT NULL,
  request_id      text,
  trace_id        text,
  principal_id    text,
  client_id       text,
  grant_id        text,
  capability_id   text,
  capability_ver  integer,
  tool_or_action  text,
  plan_id         text,
  approval_id     text,
  workflow_id     text,
  task_id         text,
  resources       jsonb,
  params_digest   text,
  decision        text CHECK (decision IS NULL OR decision IN ('allow', 'deny', 'approval_required', 'n/a')),
  reason_code     text,
  policy_version  text,
  outcome         text,
  latency_ms      integer,
  detail          jsonb,
  prev_hash       bytea       NOT NULL CHECK (octet_length(prev_hash) = 32),
  hash            bytea       NOT NULL CHECK (octet_length(hash) = 32),
  PRIMARY KEY (event_time, id),
  UNIQUE (writer, writer_seq, event_time)
) PARTITION BY RANGE (event_time);

COMMENT ON TABLE public.t_orch_mcp_audit_event IS '编排 MCP 审计事件：只追加、按月分区、每个写入方实例一条 SHA-256 哈希链（设计 11.3、11.4）';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.id             IS '自增 ID';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.event_time     IS '事件时间，也是分区键';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.writer         IS '哈希链名：cmaster-mcp:<实例 ID> 或 governance:<实例 ID>';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.writer_seq     IS '链内序号，每条链从 1 起连续递增';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.category       IS '事件类别：auth 授权、mcp_call 工具调用、decision 判断、run 运行、admin 管理操作';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.event_type     IS '事件类型，如 token_issued、tool_call、plan_created、run_started';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.request_id     IS '请求 ID（X-Request-Id）';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.trace_id       IS 'OpenTelemetry 链路 ID，串联 MCP 服务与治理服务';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.principal_id   IS '调用人用户 ID（loginName）';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.client_id      IS '智能体客户端 ID';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.grant_id       IS '授权记录 ID';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.capability_id  IS '能力 ID';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.capability_ver IS '能力版本';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.tool_or_action IS 'MCP 工具名或管理动作';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.plan_id        IS '计划 ID';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.approval_id    IS '审批 ID（首批不用，审批在流程内）';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.workflow_id    IS 'Conductor 运行实例 ID（workflowId）';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.task_id        IS 'Conductor 任务 ID';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.resources      IS '流程结果里的资源标识';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.params_digest  IS '规范化参数的 SHA-256 摘要，不存参数明文';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.decision       IS '判断结果：allow、deny、approval_required、n/a';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.reason_code    IS '原因码，如 forbidden、plan_stale、frozen';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.policy_version IS '判断时的策略或开放清单版本';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.outcome        IS '结果状态';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.latency_ms     IS '耗时（毫秒）';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.detail         IS '打码后的补充信息；共享客户端平台自报的请求人放这里，未经核实';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.prev_hash      IS '同一条链上一行的 hash（32 字节），链首为 32 个零字节';
COMMENT ON COLUMN public.t_orch_mcp_audit_event.hash           IS 'SHA-256(prev_hash || RFC 8785 规范化后的本行内容)，32 字节';

-- 漏建分区时兜底，避免写入失败导致写操作被拒；巡检发现 default 分区有数据时告警并补建分区。
CREATE TABLE IF NOT EXISTS public.t_orch_mcp_audit_event_default PARTITION OF public.t_orch_mcp_audit_event DEFAULT;

CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_writer_seq   ON public.t_orch_mcp_audit_event (writer, writer_seq);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_principal    ON public.t_orch_mcp_audit_event (principal_id, event_time);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_client       ON public.t_orch_mcp_audit_event (client_id, event_time);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_capability   ON public.t_orch_mcp_audit_event (capability_id, event_time);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_grant        ON public.t_orch_mcp_audit_event (grant_id, event_time);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_workflow     ON public.t_orch_mcp_audit_event (workflow_id);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_plan         ON public.t_orch_mcp_audit_event (plan_id);
CREATE INDEX IF NOT EXISTS t_orch_mcp_audit_event_trace        ON public.t_orch_mcp_audit_event (trace_id);

-- 按月建分区：MCP 服务的内置定时任务每天调用一次（审计写入账号），预建当月与之后 months_ahead 个月的分区，返回新建的数量。
-- SECURITY DEFINER：以函数属主（执行本脚本的运维账号，也是表的属主）的权限建分区，写入账号不需要建表权限；
-- 函数只能建本表的月分区，不能做别的 DDL。
CREATE OR REPLACE FUNCTION public.t_orch_mcp_audit_ensure_partitions(months_ahead integer DEFAULT 3)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  m date := date_trunc('month', now())::date;
  i integer;
  part text;
  created integer := 0;
BEGIN
  IF months_ahead IS NULL OR months_ahead < 0 OR months_ahead > 12 THEN
    RAISE EXCEPTION 'months_ahead 取值 0–12，收到 %', months_ahead;
  END IF;
  FOR i IN 0..months_ahead LOOP
    part := format('t_orch_mcp_audit_event_%s', to_char(m + make_interval(months => i), 'YYYYMM'));
    IF to_regclass('public.' || part) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE public.%I PARTITION OF public.t_orch_mcp_audit_event FOR VALUES FROM (%L) TO (%L)',
        part, m + make_interval(months => i), m + make_interval(months => i + 1));
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$;

REVOKE ALL ON FUNCTION public.t_orch_mcp_audit_ensure_partitions(integer) FROM PUBLIC;

SELECT public.t_orch_mcp_audit_ensure_partitions(3);

-- 只追加：拒绝更新与删除（账号权限之外的第二道防线）。分区长期保留，服务不删除也不归档。
CREATE OR REPLACE FUNCTION public.t_orch_mcp_audit_reject_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'public.t_orch_mcp_audit_event 只允许追加（%）', TG_OP;
END $$;

DROP TRIGGER IF EXISTS t_orch_mcp_audit_event_append_only ON public.t_orch_mcp_audit_event;
CREATE TRIGGER t_orch_mcp_audit_event_append_only
  BEFORE UPDATE OR DELETE ON public.t_orch_mcp_audit_event
  FOR EACH ROW EXECUTE FUNCTION public.t_orch_mcp_audit_reject_mutation();

CREATE OR REPLACE FUNCTION public.t_orch_mcp_audit_reject_truncate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'public.t_orch_mcp_audit_event 不允许 TRUNCATE';
END $$;

DROP TRIGGER IF EXISTS t_orch_mcp_audit_event_no_truncate ON public.t_orch_mcp_audit_event;
CREATE TRIGGER t_orch_mcp_audit_event_no_truncate
  BEFORE TRUNCATE ON public.t_orch_mcp_audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION public.t_orch_mcp_audit_reject_truncate();

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- CREATE ROLE cmaster_mcp_audit_writer LOGIN PASSWORD '...';
-- GRANT USAGE ON SCHEMA public TO cmaster_mcp_audit_writer;
-- GRANT INSERT ON public.t_orch_mcp_audit_event TO cmaster_mcp_audit_writer;
-- GRANT SELECT (writer, writer_seq, hash) ON public.t_orch_mcp_audit_event TO cmaster_mcp_audit_writer;
-- GRANT EXECUTE ON FUNCTION public.t_orch_mcp_audit_ensure_partitions(integer) TO cmaster_mcp_audit_writer;
-- CREATE ROLE cmaster_audit_reader LOGIN PASSWORD '...';
-- GRANT USAGE ON SCHEMA public TO cmaster_audit_reader;
-- GRANT SELECT ON public.t_orch_mcp_audit_event TO cmaster_audit_reader;
