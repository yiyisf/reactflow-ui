# CMASTER MCP 服务部署说明

设计依据：`docs/design/v1.4.0-MCP能力开放与权限管控设计.md` 第 3.4、3.5、11、12.1 节；环境变量全集见 `../README.md`「配置」。

## 镜像与进程

- `Dockerfile`：Node.js 22 LTS，多阶段构建，只装生产依赖，以 `node` 用户运行。基础镜像在内部镜像仓库按摘要固定。
- 启动命令：`node --import ./dist/otel.js dist/index.js`。没有配置 OpenTelemetry 时 `otel.js` 什么也不做。
- 至少 2 个实例。服务无状态（状态在 PostgreSQL），不需要会话粘滞。
- **每个实例的 `CMASTER_MCP_INSTANCE_ID` 必须不同**：审计按实例分子链，两个实例共用一个 ID 会写坏哈希链。容器编排里用 Pod 名。
- 优雅退出：收到 SIGTERM 后停止接新请求、把审计缓冲刷到库里（写不进去时落到磁盘缓冲）。终止宽限期不少于 30 秒。

## 端口与网络

| 端口 | 用途 | 谁能访问 |
| --- | --- | --- |
| 8080 | `/mcp`、`/oauth/*`、`/consent/*`、`/.well-known/*` | 只经现有网关（HTTPS 对外） |
| 8081 | `/internal/*`、`/healthz` | 只在内网：治理服务、离职 / 调岗清理机制、监控。网络策略只放行这几方 |
| 8082 | 业务系统入口 `/mcp`（设计 4.9），`SYSTEM_MCP_ENABLED=1` 时才监听 | **只放行网关**。它相信网关写入的 `X-User-Info`，能直连它就能冒充任意系统账号 |

网关路由（设计 3.5.2，只改配置）：

| 路由 | 网关认证 | 要求 |
| --- | --- | --- |
| `/mcp` | 放行，不做 AK / SK | 原样透传 `Authorization`、`MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name`；原样返回 `WWW-Authenticate`；关闭响应缓冲（SSE）；读超时 ≥ 120 秒 |
| `/oauth/*`、`/.well-known/oauth-protected-resource*`、`/.well-known/oauth-authorization-server*` | 放行 | 透传表单请求体；不改写 `Location` |
| `/consent/*` | 放行 | 与现有页面路由一致 |
| 业务系统入口（路径由网关定，例如 `/openapi/mcp`） | **AK / SK**，与现有 OpenAPI 路由相同 | 转到 8082 的 `/mcp`；写入并覆盖 `X-User-Info`；关闭响应缓冲；读超时 ≥ 120 秒 |
| `/internal/*` | **不转发** | 8080 上本来也没有这些路由 |

网关在前面时设 `CMASTER_MCP_TRUST_PROXY=1`，并保证 `X-Forwarded-Proto` 为 `https`。`CMASTER_MCP_PUBLIC_URL` 必须是用户与智能体看到的 HTTPS 地址。

## 数据库

同一个现有 PostgreSQL 实例的 `public` schema，表名都以 `t_orch_mcp_` 开头（内部命名规范），三个账号逐表授权：

| 账号 | 权限 | 配置 |
| --- | --- | --- |
| 审计写入 | `t_orch_mcp_audit_event` 只有 INSERT，与 `writer, writer_seq, hash` 三列的 SELECT；执行 `t_orch_mcp_audit_ensure_partitions(integer)` | `AUDIT_DATABASE_URL` |
| 审计只读 | `t_orch_mcp_audit_event` 只读（最好连只读副本） | `AUDIT_READ_DATABASE_URL` |
| 授权数据 | `t_orch_mcp_oidc_payload`、`t_orch_mcp_client_status`、`t_orch_mcp_user_revocation`、`t_orch_mcp_plan`、`t_orch_mcp_run` 读写，`t_orch_mcp_job` 读、插入、更新（不含审计表）；执行 `t_orch_mcp_purge_expired()` | `OAUTH_DATABASE_URL` |

上线前由 DBA 按变更单用运维账号执行 `migrations/001_audit.sql` 到 `004_jobs.sql`（按顺序，可重复执行），账号授权模板在脚本末尾。执行脚本的运维账号就是表与函数的属主：`t_orch_mcp_audit_ensure_partitions` 是 `SECURITY DEFINER`，以属主权限建分区，审计写入账号不需要建表权限。

## 内置定时任务

运维不需要配置任何定时任务或手工执行脚本：下面三项由服务自己执行（`JOBS_ENABLED`，默认开启）。每个实例每分钟检查一次，到期的任务用 `t_orch_mcp_job` 里的租约保证同一时刻只有一个实例执行；执行中的实例崩溃时，租约到期后由其他实例接手。

| 任务 | 周期 | 账号 | 做什么 | 出错时 |
| --- | --- | --- | --- | --- |
| `purge_expired` | 每小时 | 授权数据 | 调用 `t_orch_mcp_purge_expired()`：删除过期 1 天以上的授权码、交互、会话、授权记录与计划，以及 90 天前的运行记录 | 5 分钟后重试 |
| `audit_partitions` | 每天 | 审计写入 | 调用 `t_orch_mcp_audit_ensure_partitions(3)`：预建当月与之后 3 个月的审计分区（已有的不重复建） | 15 分钟后重试 |
| `audit_verify` | 每天 | 审计只读 | 重算审计哈希链（含 `governance:*` 链）：平时从上次核对到的位置增量核对，每 `AUDIT_VERIFY_FULL_DAYS`（默认 7）天全量重算一次；同时检查 default 兜底分区是否有数据 | 30 分钟后重试 |

审计分区长期保留，服务不删除也不归档（2026-12-17）。与外送到 SIEM 的链头比对暂不做，所以「改了数据又重算整条链」的情况巡检发现不了。

**监控**（配进告警平台即可，不需要人值守）：

| 信号 | 含义 | 建议告警 |
| --- | --- | --- |
| 日志 `job_alert`（error） | 任务执行完成但发现问题：哈希链不一致、checkpoint 行被改、default 兜底分区有数据 | 立即告警，按安全事件处理 |
| 日志 `job_failed`（error） | 任务出错（如账号缺权限、数据库不可用），会自动重试 | 连续出现时告警 |
| 指标 `cmaster_mcp.job.since_completed{job}` | 距最近一次完成的秒数（所有实例都停了也会持续增大） | `purge_expired` 超过 3 小时、`audit_partitions` 与 `audit_verify` 超过 2 天 |
| 指标 `cmaster_mcp.job.runs{job,status}` | 执行次数，`status` 为 success / alert / failed | 看趋势 |
| 表 `t_orch_mcp_job` | 每个任务的下次到期、最近结果与错误说明 | 排查用 |

排查时也可以手工全量巡检一次：`AUDIT_READ_DATABASE_URL=… npm run audit:verify`（有问题时退出码为 1）。

链头每小时由服务自己外送：结构化日志事件 `audit_chain_head`（日志平台采集进 SIEM），配置了 `AUDIT_CHAIN_HEAD_WEBHOOK` 时再 POST 一份。

## 密钥

| 密钥 | 来源 | 轮换 |
| --- | --- | --- |
| 访问令牌签名密钥（ES256 私钥 JWKS） | 公司密钥管理服务 → `CMASTER_MCP_SIGNING_JWKS` 或 `_FILE` | 季度。新密钥先**追加到末尾**（只用于验证），全部实例重载后**移到最前**（开始签名），旧密钥至少保留 10 分钟（令牌 5 分钟 + 公钥缓存）后删除 |
| Cookie 签名密钥 | 密钥管理服务 → `CMASTER_MCP_COOKIE_KEYS` | 把新密钥放最前、旧的保留一个授权会话周期（10 分钟）后删除 |
| 预注册客户端密钥 | `npm run client:register`（只能在带开发依赖的源码目录执行，生产镜像里没有；待改为管理员接口，见迁移说明 D6），只显示一次，库里只存摘要 | 90 天过期；用同一个 `--id` 重新登记即轮换，旧密钥立即失效，新密钥交平台负责人 |

## 多实例的行为

- 频率限制按实例统计，实际上限约为配置值 × 实例数（权威的配额与预算在治理服务）。
- 吊销：本实例上发生的吊销立即生效；其他实例上只读调用最多延迟 `REVOCATION_READ_CACHE_MS`（默认 60 秒），写调用每次都查库。
- 急停状态每个实例每 5 秒拉取一次；超过 30 秒没刷新成功时写操作拒绝。

## 可观测

- 日志：一行一个 JSON，写标准输出，不含令牌、密钥、授权码与交接码。关注的事件：`token_replay_detected`、`mass_revocation_alert`、`audit_buffer_overflow`、`audit_spill_failed`、`token_audit_failed`、`kill_switch_refresh_failed`。
- OpenTelemetry：设 `OTEL_EXPORTER_OTLP_ENDPOINT` 即启用，其余用标准 `OTEL_*` 变量（`OTEL_SERVICE_NAME` 默认 `cmaster-mcp`）。链路覆盖入站 HTTP、调用治理服务与认证服务、PostgreSQL；工具调用的 span 名为 `mcp.tool_call <工具名>`；审计行的 `trace_id` 与之一致，调用治理服务时带 `traceparent`。
- 指标：`cmaster_mcp.tool_calls`（按工具、结果）、`cmaster_mcp.tool_call.duration`、`cmaster_mcp.tokens_issued`、`cmaster_mcp.grants_revoked`、`cmaster_mcp.audit.pending`、`cmaster_mcp.audit.spool_files`、`cmaster_mcp.kill_switch.fresh`、`cmaster_mcp.job.runs`、`cmaster_mcp.job.since_completed`、`cmaster_mcp.audit.verify_problems`。
- 健康检查：`GET :8081/healthz`（镜像自带 HEALTHCHECK）。

## 审计磁盘缓冲

设 `AUDIT_SPOOL_DIR` 指向持久卷（只有服务账号可读写）。PG 不可用、内存积压超过 `AUDIT_SPILL_AT` 条时只读事件落盘，恢复后按顺序补写进哈希链；启动时先补写上次留下的文件。会产生影响的操作（签发令牌、计划、执行）在审计写不进去时直接拒绝，不经过缓冲。

## 上线检查

- [ ] 迁移脚本 001–004 执行过，三个账号按模板逐表授权（含两个函数的 EXECUTE）
- [ ] 签名密钥、Cookie 密钥来自密钥管理服务
- [ ] 认证服务登记了交接回调 `https://<对外地址>/consent/handoff`，`AUTH_HANDOFF_ENTRY_URL`、`AUTH_HANDOFF_REDEEM_URL` 可达
- [ ] 网关路由按上表配置；从外部访问 `/internal/*` 不可达；没有令牌访问 `/mcp` 时收到带 `resource_metadata` 的 401
- [ ] 8081 只放行治理服务、清理机制与监控
- [ ] 每个实例的 `CMASTER_MCP_INSTANCE_ID` 不同
- [ ] 启动日志有 `jobs_started`；首次运行后 `t_orch_mcp_job` 三个任务的 `last_status` 都是 `success`；`job_alert`、`job_failed` 与 `cmaster_mcp.job.since_completed` 已配告警
- [ ] 启用业务系统入口时：从网关以外的机器连不上 8082；外部请求自带的 `X-User-Info` 会被网关覆盖；用测试账号能调用 `search_capabilities`
- [ ] 首批平台客户端已预注册，CIMD 可信域名按兼容性矩阵填好
