# CMASTER AI worker

独立的 Conductor worker，提供两件事：

- 执行流程里的通用 AI 任务 `cmaster_ai`；
- 流程异常值班：接收失败的运行，收集事实，诊断，通知。值班本身就是一个 Conductor 流程 `cmaster_incident_rca`，诊断步骤用的就是 `cmaster_ai`。

核心逻辑在 `src/core/aitask`、`src/core/incident`（纯函数，不依赖本服务），这里只负责连接 Conductor、模型和通知渠道。

面向使用者的说明见 [实验能力使用指南](../../docs/ai-lab-guide.md)，本文只讲部署和开发。

## 启动

需要 Node.js 22.12 以上，以及 Conductor OSS 3.21。

```bash
npm ci && npm run build
CONDUCTOR_URL=http://127.0.0.1:8080/api OWNER_EMAIL=ops@example.com npm start
```

不配置模型也能启动：值班流程用规则诊断，结果标为保底；没有写 `fallback` 的 AI 任务会失败并说明原因。
首次启动会注册任务定义和值班流程；引擎里已有同版本时不覆盖。

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `CONDUCTOR_URL` | 必填 | 例如 `http://conductor:8080/api` |
| `OWNER_EMAIL` | 必填 | Conductor 注册定义时要求的负责人邮箱 |
| `CONDUCTOR_HEADERS` | `{}` | JSON，附加请求头，例如网关令牌 |
| `AI_BASE_URL`、`AI_MODEL`、`AI_API_KEY` | 无 | OpenAI 兼容接口；前两项要同时填 |
| `AI_STRUCTURED` | `json_schema` | 模型不支持时改为 `json_object` 或 `none` |
| `CARDS_FILE` | 无 | 自定义任务卡文件（JSON） |
| `NOTIFY_ROUTES` | `[]` | JSON 数组，每项有 `match`（流程名，`*` 只能写在末尾；按顺序取第一条匹配）、`kind`（`dingtalk` / `wecom` / `feishu` / `json`）、`url` |
| `EXECUTION_URL` | 无 | 通知里的运行链接，`{workflowId}` 会被替换 |
| `MERGE_WINDOW_MINUTES` | `30` | 同类故障在窗口内只诊断、通知一次 |
| `SWEEP_INTERVAL_SECONDS` | `60` | 巡检间隔，`0` 关闭。重启后从上次的位置继续，最多补查 24 小时 |
| `CONCURRENCY` | `4` | 同时处理的 AI 任务数 |
| `DATA_DIR` | `./data` | 故障记录与巡检进度的目录 |
| `HTTP_HOST`、`HTTP_PORT` | `127.0.0.1`、`8090` | 监听其他地址时必须设置 `API_TOKEN` |

## 接入异常诊断

二选一，也可以同时用，重复送来的同一次运行只处理一次：

- **立即触发**：在业务流程定义里写 `"failureWorkflow": "cmaster_incident_rca"`。
- **巡检**：不改业务流程，服务定时查找失败和超时的运行。

人工终止的运行不算故障。

## 在流程里使用 AI 任务

```json
{
  "name": "cmaster_ai", "taskReferenceName": "triage", "type": "SIMPLE",
  "inputParameters": {
    "goal": "判断工单属于哪一类",
    "input": { "ticket": "${workflow.input.ticket}" },
    "output": { "category": "网络|存储|其他", "host": "string? — 主机名" },
    "reviewWhen": ["category = 其他 — 分不清类别"],
    "cite": true
  }
}
```

也可以引用任务卡：`{ "card": "ticket.triage@1", "input": { … } }`。下游用 `${triage.output.result.category}` 取结果，用 `${triage.output.decision}` 分流：
`auto` 可直接采用，`review` 需要人看，`fallback` 是模型不可用时的保底结果。

## 测试

```bash
npm run typecheck && npm test        # 不需要 Conductor
CONDUCTOR_E2E_URL=http://127.0.0.1:18080/api npm test    # 加上端到端用例，模型是假的
CONDUCTOR_URL=http://127.0.0.1:18080/api npm run eval    # 注入 10 种故障评测诊断；再配 AI_* 才评测模型
```

端到端用例需要一个空闲的 Conductor 3.21.20，可以用官方的 `conductor-server-lite` 单文件包：

```bash
java -jar conductor-server-lite-3.21.20-standalone.jar --server.port=18080 --server.address=127.0.0.1 \
  --conductor.grpc-server.enabled=false --spring.datasource.hikari.maximum-pool-size=1
```

它用 SQLite，并发写入会报 `SQLITE_BUSY`，所以连接数设为 1。跑测试前先停掉连着同一个 Conductor 的其他 worker，否则会互相抢任务。

## 限制

- 故障记录是单机文件，只能运行一个实例；多实例要把 `src/store.ts` 换成数据库实现。
- 还没有用真实模型评测过诊断质量，上线前先跑 `npm run eval`，重点看「自动采用但结论错误」的数量。
- 任务定义没有注册时，Conductor 会忽略流程里写的 `retryCount`，按 0 处理；本服务启动时会注册自己用到的任务。
