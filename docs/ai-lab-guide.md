# 实验能力使用指南

三个围绕 Conductor OSS 3.21 的原型能力：

| 我想…… | 看哪一节 |
| --- | --- |
| 用文字快速写出一个流程，或看懂一个复杂流程 | [流程速写与线路图](#2-流程速写与线路图) |
| 在流程里让 AI 做一次判断或提取 | [AI 任务](#3-ai-任务) |
| 流程失败时自动得到原因和处理建议 | [异常诊断](#4-异常诊断) |

> 目前是原型，不在 npm 包内。AI 部分还没有用真实模型评测过质量，正式使用前先看[限制](#5-限制)。

## 1. 打开演示页

最快的方式是打开[在线演示](https://yiyisf.github.io/reactflow-ui/lab.html)。流程速写可以完整使用，编辑的内容只留在浏览器里；异常值班显示样本数据；AI 相关的试跑不可用。

在本机打开：

```bash
npm install
npm run dev
```

打开 `http://localhost:5173/lab.html`。这时和在线演示一样，「试跑」和「让 AI 写」要连接服务后才能用。

连接真实的 Conductor 和模型，另开一个终端启动服务（需要 Node.js 22.12 以上）：

```bash
cd services/cmaster-ai-worker
npm ci && npm run build
CONDUCTOR_URL=http://127.0.0.1:8080/api OWNER_EMAIL=ops@example.com \
AI_BASE_URL=https://模型服务地址/v1 AI_MODEL=模型名 AI_API_KEY=密钥 npm start
```

模型服务要兼容 OpenAI 的 Chat Completions 接口。刷新演示页，右上角显示「已连接」和模型名就可以了。全部配置见[服务的 README](../services/cmaster-ai-worker/README.md)。

## 2. 流程速写与线路图

### 写第一个流程

一行一个步骤，写法是「动词 标题 @引用名 细节」，缩进表示从属。把下面的内容粘贴到「流程速写」：

```text
流程 告警处理 @alert_handle
输入 alert, owner

AI 判断这条告警是否需要立即处理 @judge
  材料 alert = 输入.alert
  得到 level = 立即|今天内|可忽略
  得到 reason = string(80) — 判断理由
  转人工 level = 立即 — 需要立即处理的先给人看
  引用原文

判断 judge.decision
  auto:
    调用 登记待办 @todo POST https://ops.example.com/todo
      level = judge.level
      content = 告警待处理：{judge.reason}
  其余:
    人工 确认告警级别 @confirm
      建议 = judge.level
      原因 = judge.reasons
    调用 通知负责人 @notify POST https://ops.example.com/notify
      to = 输入.owner
      level = confirm.level
```

右侧会同步画出线路图。写错的行在编辑器下方列出，点击可以跳过去。

### 放到 Conductor 上运行

1. 点「复制定义」，得到标准的 Conductor 流程 JSON。有错误时按钮不可用。
2. 注册并启动：

```bash
curl -X POST http://127.0.0.1:8080/api/metadata/workflow -H 'Content-Type: application/json' -d @alert_handle.json
curl -X POST http://127.0.0.1:8080/api/workflow/alert_handle -H 'Content-Type: application/json' \
  -d '{"alert": "磁盘 /data 使用率 91%，每天增长约 0.3%", "owner": "值班组"}'
```

第二条命令返回运行 ID。流程里有 AI 步骤时，要先启动上一节的服务，否则会一直停在这一步。

流程停在「人工」步骤时，用接口提交结果。提交的字段就是后面能引用的内容，例如这里的 `confirm.level`：

```bash
curl -X POST http://127.0.0.1:8080/api/tasks/运行ID/confirm/COMPLETED -H 'Content-Type: application/json' -d '{"level": "立即"}'
```

### 语法速查

| 写法 | 作用 | 下面可以写 |
| --- | --- | --- |
| `流程 描述 @流程名` | 流程的描述和名称 | |
| `输入 参数1, 参数2` | 启动参数 | |
| `调用 标题 @ref POST https://地址` | 调用 HTTP 接口 | `参数 = 值` 是请求体，`头 名称 = 值` 是请求头 |
| `任务 标题 @ref = worker任务名` | 执行已有的 worker | `参数 = 值` |
| `子流程 标题 @ref = 流程名@版本` | 运行另一个流程 | `参数 = 值` |
| `AI 标题 @ref` | AI 任务，见[第 3 节](#3-ai-任务) | `材料`、`得到`、`转人工` 等 |
| `人工 标题 @ref` | 暂停，等人处理 | `参数 = 值`，给处理人看的信息 |
| `等待 5 分钟` | 单位可用秒、分钟、小时、天 | |
| `判断 ref.字段` | 按值分支 | `值:`，其他情况写 `其余:` |
| `判断 输入.金额 > 1000` | 按比较结果分支 | `是:` 和 `否:` |
| `并行` | 同时执行 | 每个步骤一路；一路有多步时写 `名称:` 再缩进 |
| `循环 3 次` | 重复执行 | 要重复的步骤 |
| `结束 失败 原因` | 提前结束，也可以写 `结束 成功` | |

以 `#` 开头的行是注释，只留在速写里，不会写进流程定义。

引用数据：

- 流程输入写 `输入.参数`，步骤结果写 `引用名.字段`。
- 夹在文字里时加大括号：`云主机 {vm.instanceId} 已就绪`。
- `调用` 的字段取自响应体；要状态码写 `引用名.状态码`。
- `AI` 的字段取自结果；另外可以引用 `decision`、`reasons`、`citations`、`trace`。
- 引用名只能用英文、数字和下划线。

### 修改已有流程

点「导入流程」，粘贴流程定义 JSON，会转成速写。改完再复制出来，重试策略、超时等速写里没有显示的配置都会保留。

速写表达不了的步骤显示为「原样」：可以移动、删除，也可以改列出来的参数，但不能新写。移动步骤时不要改引用名，保留配置靠的就是它。

### 看线路图

- 一站是一个步骤，一条线是一种走法。下方列出所有线，合起来覆盖全部分支。
- 「主线」是默认走法：优先选能走完、不需要人处理的分支。它不代表实际最常走的路线。
- 每条线标出最后成功还是失败、要等人处理几次、可能写入几处。站点右上角的圆点表示可能改变外部系统；判断不了时按「会」处理。
- 点站点跳到对应的文字，点线查看它经过哪些步骤。

### 让 AI 起草

在「用一句话描述要做的事」里写需求，点「让 AI 写」。已有内容时，AI 会在它的基础上修改，**并直接替换编辑器里的内容**，需要的话先另存一份。生成后检查列出的假设和标着 `[待填写]` 的位置。

## 3. AI 任务

让流程里的一步由 AI 完成，适合分类、提取、预审这类「看材料，填几个字段」的工作。它不会调用工具，也不会自己决定下一步做什么；需要的数据由前面的步骤准备好。

### 在流程里使用

有三种写法，效果相同：

- 演示页的「AI 任务」：选任务卡或「自己写一个」，试跑满意后点「复制任务定义」；
- 流程速写里的 `AI` 步骤，见上一节的例子；
- 直接写 Conductor 任务：

```json
{
  "name": "cmaster_ai",
  "taskReferenceName": "judge",
  "type": "SIMPLE",
  "inputParameters": {
    "goal": "判断这条告警是否需要立即处理",
    "rules": ["只看材料里的事实，不看语气"],
    "input": { "alert": "${workflow.input.alert}" },
    "output": { "level": "立即|今天内|可忽略", "reason": "string(80) — 判断理由" },
    "reviewWhen": ["level = 立即 — 需要立即处理的先给人看"],
    "cite": true,
    "fallback": { "level": "立即", "reason": "模型不可用，按最高级别处理" }
  }
}
```

| 参数 | 速写里的写法 | 说明 |
| --- | --- | --- |
| `goal` | `目标` | 要判断什么。速写里不写时用标题 |
| `rules` | `要点` | 判断要点，每条一行 |
| `input` | `材料` | 给 AI 看的数据。发给模型前会隐藏密钥等敏感内容。名称以 `_` 开头的不发给模型，只供条件引用 |
| `output` | `得到` | 要得到的字段 |
| `must` | `必须` | 结果必须满足的条件，不满足会让 AI 重答 |
| `reviewWhen` | `转人工` | 命中任意一条就转人工 |
| `cite` | `引用原文` | 要求引用材料原文；没有引用或对不上时转人工 |
| `card` | `卡片` | 使用任务卡，代替 `goal` 和 `output` |
| `fallback` | 不支持 | AI 不可用时的保底结果，要符合 `output` |
| `budget` | 不支持 | 上限，默认 `maxCalls` 2 次、`maxInputChars` 24000 字符、`maxOutputTokens` 2000、`timeoutMs` 60000 |

### 字段类型

`string`、`string(80)`（最多 80 字）、`number`、`integer`、`boolean`、`string[]`，或用 `|` 列出可选值。

- 后面加 `?` 表示可以为空，例如 `integer?`。
- 用 ` — ` 接说明，说明会告诉 AI，例如 `string(80) — 判断理由`。

### 条件

用在 `must` 和 `reviewWhen` 里，左边是输出字段：

| 写法 | 例子 |
| --- | --- |
| `=`、`!=`、`>`、`>=`、`<`、`<=` | `count > 10` |
| `属于`、`不属于` | `risk 属于 高,中` |
| `包含` | `reason 包含 生产` |
| `为空`、`不为空` | `missing 不为空` |

- 右边写 `@名称` 表示和输入比较，例如 `rootStep 属于 @steps`。这项输入为空时，条件不会命中。
- 可选值、输入名或数字写错时，任务会直接失败并指出哪一条，不会悄悄放行。大小比较只能用于数字字段。
- 可以用 ` — ` 接一句说明，转人工时显示这句话。
- 一条只写一个条件；`reviewWhen` 写多条表示「任意一条」，`must` 写多条表示「全部满足」。

### 使用结果

先看 `decision`，再用结果：

| `decision` | 含义 | 建议 |
| --- | --- | --- |
| `auto` | 格式正确，没有命中任何转人工的情况 | 直接往下走 |
| `review` | 需要人看，原因在 `reasons` | 接「人工」步骤。`result` 可能为空 |
| `fallback` | 用了保底结果 | 按业务决定，拿不准就和 `review` 一样处理 |

在 Conductor 里写 `${judge.output.decision}`、`${judge.output.result.level}`；在速写里写 `judge.decision`、`judge.level`。

**`auto` 不等于结论一定正确**，只表示通过了你声明的检查。重要的判断要多写几条 `转人工`。人工确认后，后面的步骤要引用人工步骤提交的值，不要再用 AI 的结果。

模型暂时出错时会自动重试；重试后仍失败，有 `fallback` 就用保底结果，没有则这一步失败。字段或条件写错会直接失败，不重试。

### 内置任务卡

| 卡片 | 材料 | 得到 |
| --- | --- | --- |
| `ticket.triage@1` 工单分诊 | `ticket` | `category`、`priority`、`resources`、`summary` |
| `request.extract@1` 申请单转参数 | `text` | `environment`、`count`、`cpu`、`memoryGb`、`purpose` |
| `change.review@1` 变更风险预审 | `plan`、`target`（可不填） | `risk`、`reason`、`missing` |
| `incident.diagnose@1` 流程异常诊断 | `workflow`、`steps`、`evidence` | 供异常诊断使用，一般不用直接调用 |
| `workflow.sketch@1` 起草流程速写 | `need`、`syntax`、`current`（可不填） | 供「让 AI 写」使用 |

使用卡片时可以追加 `rules`、`must`、`reviewWhen`，不能去掉卡片自带的要求。

### 添加自己的任务卡

同一种判断要在多个流程里用时，写成任务卡。新建 `cards.json`：

```json
[
  {
    "id": "log.classify",
    "version": 1,
    "title": "日志分类",
    "goal": "判断这段日志反映的是哪一类问题",
    "rules": ["只有启动日志、没有报错时选「正常」"],
    "input": { "log": { "description": "日志片段" }, "service": { "description": "服务名", "optional": true } },
    "output": { "kind": "正常|应用错误|资源不足|网络问题", "summary": "string(60) — 一句话概括" },
    "reviewWhen": ["kind = 资源不足 — 涉及扩容，请人确认"],
    "cite": true
  }
]
```

启动服务时加上 `CARDS_FILE=./cards.json`，流程里用 `"card": "log.classify@1"`。卡片写错时服务不会启动，并指出原因。

- 修改已经在用的卡片时，新增一个版本，不要改旧版本，已有流程才不受影响。
- 演示页的「AI 任务」只列出内置卡。流程速写可以引用自己的卡，会提醒你确认服务里有它。

## 4. 异常诊断

### 接入

先启动服务，首次启动会自动注册值班流程 `cmaster_incident_rca`。不配置模型也能用，这时由规则给出诊断。

默认每 60 秒巡检一次，不改业务流程就能发现失败和超时的运行；服务停机期间的失败，重启后会补查，最多往回查 24 小时。想在失败时立即诊断，在业务流程定义里加一行：

```text
"failureWorkflow": "cmaster_incident_rca"
```

两种方式可以同时用，同一次运行不会重复诊断。人工终止的运行不算故障。

### 配置通知

用 `NOTIFY_ROUTES` 指定哪个流程通知到哪里，按顺序取第一条匹配的：

```json
[
  { "match": "order_*", "kind": "dingtalk", "url": "https://订单组的机器人地址" },
  { "match": "*", "kind": "wecom", "url": "https://值班组的机器人地址" }
]
```

`kind` 可以是 `dingtalk`、`wecom`、`feishu` 或 `json`（通用 webhook）。`match` 里的 `*` 只能写在末尾。没有匹配的路由时不发通知，记录仍会保存。

同类故障在 30 分钟内只诊断、通知一次，后面的计入次数，用 `MERGE_WINDOW_MINUTES` 调整。

### 收到通知后

1. **先看结论来自哪里**，写在通知末尾：
   - 「AI 诊断，引用已核对」：引用的原文确实存在，类别也没有和规则诊断冲突。仍可能有错，动手前看一眼依据。
   - 「AI 诊断，待人工确认」：括号里是原因，例如 AI 与规则判断的类别不一致。先核对再处理。
   - 「规则诊断，未使用 AI」：没有配置模型，或模型不可用。
   - 「规则诊断，AI 没有给出合格结论」：AI 的回答不合要求，显示的是规则结论。
2. **看「注意」**。它列出失败前已经执行过、可能有写入的步骤，重试前先确认不会重复创建或扣减。
3. **看根因步骤**。它可能不是报错的那一步，例如上游少返回一个字段，会让下游报错。
4. **按「下一步」处理**：从失败步骤重试、改入参后重新运行、修改流程定义、联系负责人，或等依赖恢复。系统只给建议，不会自动重试或修改。

在演示页的「异常值班」可以看到完整依据，AI 引用过的会标出来；点线路图上的步骤，会突出与它有关的依据。

### 反馈

点「诊断正确」或「诊断有误」。也可以用接口补上正确的类别：

```bash
curl -X POST http://127.0.0.1:8090/incidents/记录ID/feedback -H 'Content-Type: application/json' \
  -d '{"verdict": "wrong", "category": "auth", "note": "是令牌过期"}'
```

`category` 可选 `dependency`、`data`、`auth`、`timeout`、`config`、`quota`、`script`、`unknown`。反馈目前只保存，还不会自动改进诊断。

## 5. 限制

- 没有用真实模型评测过诊断和起草的质量。换模型或上线前先跑 `npm run eval`，方法见[服务的 README](../services/cmaster-ai-worker/README.md)。
- 钉钉、企业微信、飞书通知还没有实际发送验证过，配置后先用一个测试流程试一次。
- 故障记录保存在单机文件里，服务只能运行一个实例。
- 敏感内容按规则识别后隐藏，不保证覆盖所有格式，不要把密钥写进材料。
- 演示页只有在本机打开时才能连接服务：从其他电脑打开时只能看样本数据，服务设置了 `API_TOKEN` 时也连接不上。

## 6. 常见问题

**AI 步骤一直没有执行。** 服务没有启动，或连的不是同一个 Conductor。

**提示「没有配置模型，也没有保底结果」。** 配置 `AI_BASE_URL` 和 `AI_MODEL`，或给任务加 `fallback`。

**模型服务报错，提到 `response_format` 或 `json_schema`。** 模型不支持严格的结构化输出，把 `AI_STRUCTURED` 设为 `json_object` 或 `none`。

**提示「必填输入为空」。** 上游步骤没有输出这个字段。在运行记录里对照上游的实际输出，检查引用路径。

**总是转人工。** 看 `reasons`。常见原因是条件太宽，或材料里没有可以引用的原文。

**写了 `retryCount` 却没有重试。** Conductor 3.21 里，任务定义没有注册时这个值不生效，先注册对应的任务定义。
