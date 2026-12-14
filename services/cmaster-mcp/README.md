# CMASTER MCP 服务

v1.4.0「AI 能力开放」的协议层服务（方案 B）：对外提供远程 MCP 端点 `/mcp`（协议 2025-11-25）与 MCP 授权服务器；权限核心（开放清单、能力目录、计划、调用人写入）在治理服务，经内部接口调用。

- 设计：`docs/design/v1.4.0-MCP能力开放与权限管控设计.md`
- 实施计划与进度：`docs/v1.4.0-server-m1-plan.md`
- 治理服务内部接口约定：`src/governance/types.ts`

这是独立的 Node 包，有自己的锁文件，不参与 SDK 的构建与发布。

## 当前进度

批次 1 已实现：`/mcp` 与七个工具、访问令牌校验、scope 按需升级（403）、吊销检查、急停、频率限制、治理服务 HTTP 客户端与模拟实现、PG 审计（哈希链）。
授权服务器 `/oauth/*`、登录交接与确认页在批次 2；在此之前用 `npm run dev:token` 签发本地调试令牌。

## 本地运行

```bash
cd services/cmaster-mcp
npm ci

export CMASTER_MCP_DEV=1 CMASTER_MCP_PUBLIC_URL=http://localhost:8080 \
  GOVERNANCE_MODE=mock AUDIT_STORE=memory CMASTER_MCP_JWKS_FILE=.dev/jwks.json \
  CMASTER_MCP_ALLOWED_HOSTS=localhost,127.0.0.1
TOKEN=$(npm run -s dev:token -- --sub u123 --scope "cmaster.capability.read cmaster.run")
npm run dev
```

然后用任意 MCP 客户端连 `http://localhost:8080/mcp`，请求头带 `Authorization: Bearer $TOKEN`。`dev:token` 的其他参数：`--shared`（共享客户端）、`--reg dcr|cimd|registered`、`--client <id>`、`--grant <id>`、`--ttl 1h`。

开发模式只用于本机：`NODE_ENV=production` 时不能开启，模拟治理服务、内存审计、本地 JWKS 都只在开发模式可用。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CMASTER_MCP_PUBLIC_URL` | 必填 | 对外地址（HTTPS）。`/mcp` 是访问令牌的受众，`/oauth` 是签发方 |
| `CMASTER_MCP_HOST` / `CMASTER_MCP_PORT` | `0.0.0.0` / `8080` | 监听地址 |
| `CMASTER_MCP_ALLOWED_HOSTS` | 对外地址的主机名 | `Host` 头白名单，逗号分隔 |
| `CMASTER_MCP_TRUST_PROXY` | `0` | 网关在前面时设为 `1` |
| `CMASTER_MCP_INSTANCE_ID` | 主机名 | 审计子链名 `cmaster-mcp:<实例 ID>`，每个实例必须不同 |
| `CMASTER_MCP_JWKS_URL` | `<对外地址>/oauth/jwks` | 访问令牌公钥 |
| `GOVERNANCE_BASE_URL` | 必填 | 治理服务内部地址 |
| `GOVERNANCE_USER_HEADER` | `X-User-Id` | 现有的用户身份请求头名 |
| `GOVERNANCE_TIMEOUT_MS` | `10000` | 调用治理服务的超时 |
| `KILL_SWITCH_INTERVAL_MS` / `KILL_SWITCH_STALE_MS` | `5000` / `30000` | 急停拉取间隔；超过多久没刷新成功就按「状态未知」拒绝写操作 |
| `AUDIT_DATABASE_URL` | 必填 | 审计库连接串（写入账号只有 INSERT 与读链头所需的 SELECT） |
| `RATE_USER_READ_PER_MIN` / `RATE_USER_WRITE_PER_MIN` / `RATE_CLIENT_PER_MIN` | `60` / `10` / `600` | 调用频率上限（按实例统计） |
| `REVOCATION_READ_CACHE_MS` | `60000` | 只读调用的吊销状态缓存 |
| `LOG_LEVEL` | `info` | 结构化日志级别；日志不含令牌与凭据 |

## 数据库

`migrations/001_audit.sql`：`cmaster_audit.audit_event`（按月分区、default 兜底分区、只追加触发器、账号授权模板）。运维每月执行 `SELECT cmaster_audit.ensure_partitions(3);`。

## 测试

```bash
npm run typecheck
npm test
```

- `test/e2e.test.ts`：用 TS SDK 1.32.2 客户端（首批服务端平台用的版本）连真实的 `/mcp`，覆盖完整流程、令牌校验、scope 升级、开放清单、共享客户端、吊销、急停、失败时关闭与频率限制。
- `test/pg.test.ts`：审计库集成测试。默认用 PGlite（WASM 版 PostgreSQL）跑，不需要 Docker；设置 `AUDIT_TEST_DATABASE_URL` 时改连真实实例。
