-- CMASTER MCP 审计库（设计 11.3、11.4）。在现有 PostgreSQL 实例上由运维账号执行。
-- 写入方（cmaster-mcp、governance）的账号只有 INSERT 与读链头所需的 SELECT；查询走只读账号。

CREATE SCHEMA IF NOT EXISTS cmaster_audit;

CREATE TABLE IF NOT EXISTS cmaster_audit.audit_event (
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

-- 漏建分区时兜底，避免写入失败导致写操作被拒；巡检发现 default 分区有数据时告警并补建分区。
CREATE TABLE IF NOT EXISTS cmaster_audit.audit_event_default PARTITION OF cmaster_audit.audit_event DEFAULT;

CREATE INDEX IF NOT EXISTS audit_event_writer_seq   ON cmaster_audit.audit_event (writer, writer_seq);
CREATE INDEX IF NOT EXISTS audit_event_principal    ON cmaster_audit.audit_event (principal_id, event_time);
CREATE INDEX IF NOT EXISTS audit_event_client       ON cmaster_audit.audit_event (client_id, event_time);
CREATE INDEX IF NOT EXISTS audit_event_capability   ON cmaster_audit.audit_event (capability_id, event_time);
CREATE INDEX IF NOT EXISTS audit_event_grant        ON cmaster_audit.audit_event (grant_id, event_time);
CREATE INDEX IF NOT EXISTS audit_event_workflow     ON cmaster_audit.audit_event (workflow_id);
CREATE INDEX IF NOT EXISTS audit_event_plan         ON cmaster_audit.audit_event (plan_id);
CREATE INDEX IF NOT EXISTS audit_event_trace        ON cmaster_audit.audit_event (trace_id);

-- 按月建分区：运维定时任务每月执行 SELECT cmaster_audit.ensure_partitions(3);
CREATE OR REPLACE FUNCTION cmaster_audit.ensure_partitions(months_ahead integer DEFAULT 3)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  m date := date_trunc('month', now())::date;
  i integer;
  part text;
BEGIN
  FOR i IN 0..months_ahead LOOP
    part := format('audit_event_%s', to_char(m + make_interval(months => i), 'YYYYMM'));
    IF to_regclass('cmaster_audit.' || part) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE cmaster_audit.%I PARTITION OF cmaster_audit.audit_event FOR VALUES FROM (%L) TO (%L)',
        part, m + make_interval(months => i), m + make_interval(months => i + 1));
    END IF;
  END LOOP;
END $$;

SELECT cmaster_audit.ensure_partitions(3);

-- 只追加：拒绝更新与删除（账号权限之外的第二道防线）。分区到期删除走运维账号的 DROP / DETACH，不经过此触发器。
CREATE OR REPLACE FUNCTION cmaster_audit.reject_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cmaster_audit.audit_event 只允许追加（%）', TG_OP;
END $$;

DROP TRIGGER IF EXISTS audit_event_append_only ON cmaster_audit.audit_event;
CREATE TRIGGER audit_event_append_only
  BEFORE UPDATE OR DELETE ON cmaster_audit.audit_event
  FOR EACH ROW EXECUTE FUNCTION cmaster_audit.reject_mutation();

CREATE OR REPLACE FUNCTION cmaster_audit.reject_truncate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cmaster_audit.audit_event 不允许 TRUNCATE';
END $$;

DROP TRIGGER IF EXISTS audit_event_no_truncate ON cmaster_audit.audit_event;
CREATE TRIGGER audit_event_no_truncate
  BEFORE TRUNCATE ON cmaster_audit.audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION cmaster_audit.reject_truncate();

-- 账号（由 DBA 按实际账号名执行，这里给出模板）：
-- CREATE ROLE cmaster_mcp_audit_writer LOGIN PASSWORD '...';
-- GRANT USAGE ON SCHEMA cmaster_audit TO cmaster_mcp_audit_writer;
-- GRANT INSERT ON cmaster_audit.audit_event TO cmaster_mcp_audit_writer;
-- GRANT SELECT (writer, writer_seq, hash) ON cmaster_audit.audit_event TO cmaster_mcp_audit_writer;
-- CREATE ROLE cmaster_audit_reader LOGIN PASSWORD '...';
-- GRANT USAGE ON SCHEMA cmaster_audit TO cmaster_audit_reader;
-- GRANT SELECT ON cmaster_audit.audit_event TO cmaster_audit_reader;
