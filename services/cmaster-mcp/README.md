# CMASTER MCP 服务

v1.4.0「AI 能力开放」的协议层服务（方案 B）：对外提供远程 MCP 端点 `/mcp`（协议 2025-11-25）与 MCP 授权服务器，并负责计划与执行两步（参数绑定、计划摘要、幂等）。治理服务负责流程规范治理与权限判断：能力检索与说明、开放清单、按 Conductor 原生形式启动 / 查询 / 终止运行并写入调用人（`_cmaster`）。

- 设计：`docs/design/v1.4.0-MCP能力开放与权限管控设计.md`
- 实施计划与进度：`docs/v1.4.0-server-m1-plan.md`
- 部署：`docs/deploy.md`；客户端兼容性：`docs/v1.4.0-mcp-compatibility-matrix.md`（仓库根目录的 docs/）
- 服务端平台接入：`examples/ts-platform-client/`、`examples/python-platform-client/`
- 治理服务接口约定：`src/governance/types.ts`；给治理服务团队的说明：`docs/design/v1.4.0-治理服务配合改造.md`

这是独立的 Node 包，有自己的锁文件，不参与 SDK 的构建与发布。

## 当前进度

- 批次 1：`/mcp` 与工具、访问令牌校验、scope 按需升级（403）、吊销检查、急停、频率限制、治理服务 HTTP 客户端与模拟实现、PG 审计（哈希链）。
- 批次 2：授权服务器 `/oauth/*`（oidc-provider：授权码 + PKCE + resource、ES256 JWT 访问令牌 5 分钟、刷新令牌轮换与重放吊销、吊销端点、预注册 / CIMD / 受限 DCR、客户端密钥只存摘要）、登录交接（认证服务一次性交接码）、授权确认页 `/consent/*`。
- 批次 4：Dockerfile 与部署说明（`docs/deploy.md`）、OpenTelemetry（链路、指标、审计 `trace_id`）、TypeScript 与 Python 参考客户端（`examples/`）、兼容性矩阵（`docs/v1.4.0-mcp-compatibility-matrix.md`）、CI 里的 SBOM 与 Python 客户端测试。
- 批次 3：内部接口（单独端口）：离职 / 调岗清理 `/internal/grants/revoke-by-user`、我的授权与调用记录、管理员的客户端与授权管理（停用即吊销）；审计磁盘缓冲、链头外送与巡检脚本。
- 2026-12-15 调整：治理服务没有计划能力，执行与原生 Conductor 形式一致。计划、幂等与运行记录移到本服务（`src/plans/`、`migrations/003_plans.sql`）；治理服务的身份头改为 `X-User-Info`；首批不提供 `explain_workflow`（现为六个工具）。

## 本地运行

```bash
cd services/cmaster-mcp
npm ci

export CMASTER_MCP_DEV=1 CMASTER_MCP_PUBLIC_URL=http://localhost:8080 CMASTER_MCP_ALLOWED_HOSTS=localhost,127.0.0.1 \
  GOVERNANCE_MODE=mock AUDIT_STORE=memory OAUTH_STORE=memory AUTH_HANDOFF_MODE=dev
npm run dev
```

然后用任意 MCP 客户端（例如 mcporter）连 `http://localhost:8080/mcp`。客户端会自动发现授权服务器、经受限 DCR 注册、打开浏览器；浏览器里先出现「开发模式的模拟登录」（代替认证服务），填一个用户 ID 后进入授权确认页。签名密钥在开发模式下自动生成到 `.dev/signing-jwks.json`。

开发模式只用于本机：`NODE_ENV=production` 时不能开启；模拟治理服务、内存存储、模拟登录都只在开发模式可用。

预注册客户端（服务端平台、团队数字人、固定 client_id 的本地工具）由管理员经内部接口登记。开发模式下管理员是 `admin`：

```bash
curl -X POST http://localhost:8081/internal/admin/clients -H 'content-type: application/json' \
  -H 'X-User-Info: {"loginName":"admin","buId":"B1","gatewayType":"web","structId":"S1"}' \
  -d '{"name":"运维智能体平台","kind":"confidential","redirectUris":["https://agent.example.internal/oauth/callback"],"owner":{"id":"u123","name":"张三"},"reason":"本地联调"}'
```

机密客户端的密钥只返回一次，库里只存摘要，90 天后过期，到期前用 `rotate-secret` 轮换。`npm run client:register` 直接写库、不写审计，只用于本机开发。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CMASTER_MCP_PUBLIC_URL` | 必填 | 对外地址（HTTPS）。`/mcp` 是访问令牌的受众，`/oauth` 是签发方 |
| `CMASTER_MCP_HOST` / `CMASTER_MCP_PORT` | `0.0.0.0` / `8080` | 监听地址 |
| `CMASTER_MCP_ALLOWED_HOSTS` | 对外地址的主机名 | `Host` 头白名单，逗号分隔 |
| `CMASTER_MCP_TRUST_PROXY` | `0` | 网关在前面时设为 `1` |
| `CMASTER_MCP_INSTANCE_ID` | 主机名 | 审计子链名 `cmaster-mcp:<实例 ID>`，每个实例必须不同 |
| `CMASTER_MCP_SIGNING_JWKS` / `_FILE` | 必填 | 访问令牌签名私钥（ES256 JWKS，来自密钥管理服务）；轮换时新密钥先放末尾，全部实例重载后再移到最前 |
| `CMASTER_MCP_COOKIE_KEYS` | 必填 | 授权服务器 Cookie 签名密钥，逗号分隔，每个不少于 32 个字符 |
| `OAUTH_DATABASE_URL` | 必填 | 授权数据（`public.t_orch_mcp_*` 表）连接串 |
| `AUTH_HANDOFF_ENTRY_URL` | 必填 | 认证服务的交接入口（浏览器访问） |
| `AUTH_HANDOFF_REDEEM_URL` | 必填 | 认证后端的兑换接口（内网） |
| `AUTH_TIMEOUT_MS` | `5000` | 兑换接口超时 |
| `PRM_SCOPES_SUPPORTED` | `cmaster.capability.read cmaster.run` | 受保护资源元数据的 `scopes_supported`，客户端首次授权时申请的范围（见 `src/auth/scopes.ts` 的说明） |
| `DCR_ENABLED` / `DCR_MAX_CLIENTS` / `DCR_MAX_PER_USER` | `1` / `500` / `20` | 受限 DCR 开关、全局与每用户上限 |
| `DCR_ALLOWED_SCOPES` | `cmaster.capability.read cmaster.run` | DCR 与 CIMD 客户端的允许范围 |
| `CIMD_ALLOWED_HOSTS` | 空（不启用 CIMD） | CIMD 可信域名，逗号分隔 |
| `OAUTH_DEFAULT_RESOURCE` | `0` | 客户端不带 `resource` 时默认取 `/mcp`（兼容性开关） |
| `GOVERNANCE_BASE_URL` | 必填 | 治理服务内部地址 |
| `GOVERNANCE_USER_HEADER` | `X-User-Info` | 用户信息请求头名。值是 JSON：`{loginName, buId, gatewayType, structId}`，与网关为 web、openAPI 请求写入的格式一致 |
| `GOVERNANCE_GATEWAY_TYPE` | `mcp` | `X-User-Info.gatewayType` 的取值，标识请求来源（现有 `web`、`openAPI`） |
| `GOVERNANCE_TIMEOUT_MS` | `10000` | 调用治理服务的超时；启动结果不确定时，同一幂等键要等超时再加 5 秒后才会重新尝试启动 |
| `KILL_SWITCH_INTERVAL_MS` / `KILL_SWITCH_STALE_MS` | `5000` / `30000` | 急停拉取间隔；超过多久没刷新成功就按「状态未知」拒绝写操作 |
| `AUDIT_DATABASE_URL` | 必填 | 审计库连接串（写入账号只有 INSERT 与读链头所需的 SELECT） |
| `RATE_USER_READ_PER_MIN` / `RATE_USER_WRITE_PER_MIN` / `RATE_CLIENT_PER_MIN` | `60` / `10` / `600` | 调用频率上限（按实例统计） |
| `SYSTEM_MCP_ENABLED` | `0` | 业务系统入口（设计 4.9）。开启后单独监听一个端口，**只能放行网关** |
| `SYSTEM_MCP_HOST` / `SYSTEM_MCP_PORT` | `0.0.0.0` / `8082` | 业务系统入口的监听地址 |
| `SYSTEM_MCP_ALLOWED_HOSTS` | 同 `CMASTER_MCP_ALLOWED_HOSTS` | 网关转发到这个端口时的 `Host` 白名单，逗号分隔 |
| `SYSTEM_GATEWAY_TYPE` | `openAPI` | 网关对 AK/SK 请求写入的 `gatewayType`；为空放行，其他取值拒绝 |
| `RATE_SYSTEM_READ_PER_MIN` / `RATE_SYSTEM_WRITE_PER_MIN` | `600` / `60` | 每个系统账号的调用频率上限（按实例统计），不再计入上面的用户与客户端上限 |
| `REVOCATION_READ_CACHE_MS` | `60000` | 只读调用的吊销状态缓存 |
| `CMASTER_MCP_INTERNAL_HOST` / `CMASTER_MCP_INTERNAL_PORT` | `0.0.0.0` / `8081` | 内部接口单独监听；只在内网可达，网关不转发，网络策略只放行治理服务与清理机制 |
| `CMASTER_ADMIN_ROLE` | `cmaster_admin` | 治理服务返回的管理员角色名 |
| `MASS_REVOCATION_THRESHOLD` | `200` | 10 分钟内经清理接口吊销的授权数超过它时记 `mass_revocation_alert` |
| `AUDIT_READ_DATABASE_URL` | 必填 | 审计只读账号（最好指向只读副本），调用记录与最近使用时间从这里读 |
| `AUDIT_SPOOL_DIR` / `AUDIT_SPILL_AT` | 空 / `5000` | 审计磁盘缓冲目录（持久卷，只有服务账号可读写）与落盘阈值 |
| `AUDIT_CHAIN_HEAD_INTERVAL_MS` / `AUDIT_CHAIN_HEAD_WEBHOOK` | `3600000` / 空 | 链头外送间隔；webhook 可选，结构化日志 `audit_chain_head` 总会输出 |
| `JOBS_ENABLED` | `1` | 内置定时任务（清理过期数据、预建审计分区、审计巡检）；需要 PG 存储，开发模式的内存存储下不运行 |
| `AUDIT_VERIFY_FULL_DAYS` | `7` | 审计巡检平时增量核对，每隔这么多天全量重算一次 |
| `LOG_LEVEL` | `info` | 结构化日志级别；日志不含令牌与凭据 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` 等 `OTEL_*` | 空（不启用） | OpenTelemetry；启动命令须带 `--import ./dist/otel.js`（镜像已带），见 `docs/deploy.md`「可观测」 |

## 业务系统接入（端口 8082）

业务系统用现有 OpenAPI 账号调用，由系统统一对它的用户服务（设计 4.9）。网关做 AK/SK 认证，不需要 OAuth 授权，也不需要登记客户端；账号要有对应流程的现有权限，并由管理员在开放清单里放开。

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const transport = new StreamableHTTPClientTransport(new URL('https://<网关地址>/<业务系统 MCP 路由>'), {
  // signWithAkSk：系统调用 OpenAPI 时已有的签名方法（按网关现有要求），返回带认证头的请求参数
  fetch: async (url, init) => fetch(url, await signWithAkSk(url, init)),
});
const client = new Client({ name: 'ops-portal', version: '1.0.0' });
await client.connect(transport);

await client.callTool({
  name: 'apply_plan',
  arguments: { planId, planDigest, idempotencyKey: `order-${orderId}` },
  // 系统自己的用户：只用于追溯，不参与权限判断
  _meta: { 'cmaster/requester': currentUser, 'cmaster/conversationId': sessionId },
});
```

- 同一账号的全部运行在 CMASTER 看来都属于这个系统。哪个用户能看哪次运行，由系统自己控制。
- 执行前向用户展示计划并取得确认；同一次操作重试时用同一个 `idempotencyKey`。
- 返回 401 / 403 时是普通 JSON-RPC 错误，不会引导客户端走 OAuth。

本地调试：开发模式加 `SYSTEM_MCP_ENABLED=1`，直接带 `X-User-Info: {"loginName":"svc-demo"}` 访问 `http://localhost:8082/mcp`。模拟治理服务默认没有开放给任何系统，要在 `src/governance/mock.ts` 的能力上加 `systemAccounts`。

## 内部接口（端口 8081）

只在内网可达，网关不转发；对外端口上没有 `/internal/*`。初版沿用内网互信：用户身份在请求头（与调用治理服务的身份头相同，默认 `X-User-Info`，取其中的 `loginName`），第二阶段改为服务请求签名（设计 3.4.5）。返回的字段与 SDK 的 `AgentGrantProvider` 契约一致，宿主经治理服务转发即可。

| 接口 | 调用方 | 说明 |
| --- | --- | --- |
| `POST /internal/grants/revoke-by-user` `{ userId, reason, requestId? }` | 离职 / 调岗清理机制；治理服务（用户粒度急停，`reason: kill_switch`） | 吊销该用户全部授权，记录吊销时刻（之前签发的访问令牌立即失效）；幂等；返回 `{ revokedGrants }`。建议带 `X-CMaster-Caller-Service` 头标明调用方 |
| `GET /internal/grants/mine` | 用户 | `AgentGrant[]` |
| `POST /internal/grants/:grantId/revoke` | 用户 | 只能撤销自己的 |
| `GET /internal/grants/:grantId/activity?cursor=` | 用户（本人）、管理员 | `{ items: AgentActivity[], nextCursor? }` |
| `GET /internal/admin/clients` | 管理员 | `AgentClient[]`，含 CIMD 客户端（有授权或被停用过的）与调用过的业务系统（`registration: system`） |
| `POST /internal/admin/clients` | 管理员 | 登记预注册客户端：`{ clientId?, name, kind, redirectUris, scopes?, shared?, owner, platform?, reason }`；返回 201 与密钥（只返回这一次）；已登记过返回 409 |
| `PATCH /internal/admin/clients/:clientId` | 管理员 | 修改 `name`、`redirectUris`、`owner`、`platform`，带 `reason`；只能改预注册客户端 |
| `POST /internal/admin/clients/:clientId/rotate-secret` `{ overlapDays?, reason }` | 管理员 | 换新密钥（只返回这一次）。旧密钥再有效 `overlapDays` 天（0–30，默认 7），0 表示立即失效；最多并存 3 个旧密钥 |
| `POST /internal/admin/clients/:clientId/disable` `{ reason }` | 管理员；治理服务（客户端粒度急停） | 停用并吊销其名下全部授权，返回 `{ revokedGrants }` |
| `POST /internal/admin/clients/:clientId/enable` `{ reason }` | 管理员 | 重新启用；已吊销的授权不恢复 |
| `GET /internal/admin/grants?clientId=&userId=&cursor=` | 管理员 | `{ items: AdminAgentGrant[], nextCursor? }`，每页 50 条 |
| `POST /internal/admin/grants/:grantId/revoke` `{ reason }` | 管理员 | |

管理员角色经治理服务 `GET /internal/mcp/users/{userId}/admin-roles` 判断；治理服务不可用时管理接口返回 503。CIMD 客户端的 `clientId` 是 URL，放进路径时要 `encodeURIComponent`。

## 数据库

- `migrations/001_audit.sql`：`public.t_orch_mcp_audit_event`（按月分区、default 兜底分区、只追加触发器、账号授权模板）。分区由内置任务 `audit_partitions` 每天预建，长期保留不删除。
- 审计巡检：内置任务 `audit_verify` 每天执行（增量，每 7 天全量）；排查时可手工执行 `AUDIT_READ_DATABASE_URL=… npm run audit:verify`（全量，有问题时退出码为 1）。
- `migrations/002_oauth.sql`：`t_orch_mcp_oidc_payload`、`t_orch_mcp_client_status`、`t_orch_mcp_user_revocation`（oidc-provider 载荷、客户端停用、用户吊销）。令牌类记录只存 SHA-256 摘要。过期数据由内置任务 `purge_expired` 每小时清理。
- `migrations/003_plans.sql`：`t_orch_mcp_plan`、`t_orch_mcp_run`（计划 30 分钟有效、执行时消耗；运行记录按（用户、客户端、幂等键）唯一，保留 90 天）。替换 `t_orch_mcp_purge_expired()`，同时清理过期计划与旧运行记录。
- `migrations/004_jobs.sql`：`t_orch_mcp_job`，内置定时任务（`purge_expired`、`audit_partitions`、`audit_verify`）的到期时间、租约与最近结果。多实例按租约只由一个实例执行；监控与告警见 `docs/deploy.md`「内置定时任务」。

## 测试

```bash
npm run typecheck
npm test
npm run sbom > sbom.cdx.json   # CycloneDX SBOM（CI 里作为构建产物上传）
```

- `test/e2e.test.ts`：用 TS SDK 1.32.2 客户端（首批服务端平台用的版本）连真实的 `/mcp`，覆盖完整流程、令牌校验、scope 升级、开放清单、共享客户端、吊销、急停、失败时关闭与频率限制。
- `test/oauth.test.ts`：授权服务器端到端，客户端用 TS SDK 1.32.2 自带的 OAuth 实现（与 mcporter 等工具同一路径），浏览器部分用最小的 Cookie + 重定向模拟。
- `test/consent.test.ts`：确认页的设计规范检查（无表情符号与原始颜色、转义、图标与 lucide 一致）。
- `test/internal.test.ts`：内部接口端到端（我的授权、调用记录、离职清理、客户端停用、授权明细与分页、只在内部端口）。
- `test/examples.test.ts`：TypeScript 参考客户端端到端。
- `test/python-client.test.ts`：Python 参考客户端端到端（需要 `PY_MCP_PATH` 指向装了 `mcp==1.26.0` 的目录，例如 `pip install --target /tmp/pymcp -r examples/python-platform-client/requirements.txt`；没有时跳过）。
- `test/telemetry.test.ts`：OpenTelemetry 的 span、审计 `trace_id` 与 `traceparent` 传递。
- `test/pg.test.ts`：审计库与授权库的集成测试。默认用 PGlite（WASM 版 PostgreSQL）跑，不需要 Docker；设置 `AUDIT_TEST_DATABASE_URL` 时改连真实实例。
