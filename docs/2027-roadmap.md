# CMASTER (`@yiyi_zhang/reactflow-ui`) 2027 年度方向规划与架构重构蓝图

> 状态：草案（待评审 · 已按首轮评审修订） · 起草：2026-12-23 · 修订：2026-12-27
> 基线版本：`v1.4.0`（2026-12-17 发布，约 70,500 行源码 + [`services/cmaster-mcp`](../services/cmaster-mcp/README.md) 服务端）
> 关联文档：现行排期见 [`docs/roadmap.md`](./roadmap.md)；双组件历史审查见 [`docs/design/双IDE组件架构审查.md`](./design/%E5%8F%8CIDE%E7%BB%84%E4%BB%B6%E6%9E%B6%E6%9E%84%E5%AE%A1%E6%9F%A5.md)；早期 AI 愿景见 [`docs/AI_ORCHESTRATOR_VISION.md`](./AI_ORCHESTRATOR_VISION.md)

**年度总目标**：把 CMASTER 从「两套割裂的前端流程图组件包」重塑为 **企业级确定性 × 智能体混合编排工作台与 Headless 工程引擎（CMASTER 2.0）** —— 让工具好用到直觉化、体验零断层、AI 从「盲写 JSON」跃迁为「沙箱自证闭环」。

---

## 一、深度诊断：2026 年底的家底与六大结构性天花板

在 `v1.0.0` 至 `v1.4.0` 期间，项目已经沉淀出四项核心护城河：**浏览器确定性沙箱引擎**、**W-LSP 数据血缘与祖先推导**、**StepModel 业务 / DAG 双向编译器**，以及 **CMASTER 设计令牌系统与 MCP 权限治理闭环**。

通过对当前 7 万行代码库的全面审计，现有架构已触及 **6 个无法靠局部修补突破的结构性天花板**：

| 编号 | 核心瓶颈 | 代码库真实现状与证据 | 对 2027 目标的制约 |
| --- | --- | --- | --- |
| **瓶颈 1** | **双外壳人格分裂与状态半单例化** | [`src/WorkflowIDE.tsx`](../src/WorkflowIDE.tsx)（890 行）与 [`src/AiWorkflowIDE.tsx`](../src/AiWorkflowIDE.tsx)（1092 行）各自维护一套外壳同步逻辑；[`src/store/ideStoresContext.tsx`](../src/store/ideStoresContext.tsx#L13-L16) 明确遗留 [`src/store/workflowStore.ts`](../src/store/workflowStore.ts)（1244 行）、[`src/services/ai/ruleEngine.ts`](../src/services/ai/ruleEngine.ts)、[`src/services/ai/schemaRegistry.ts`](../src/services/ai/schemaRegistry.ts) 为模块级全局单例 | 用户被迫在「传统画布」与「AI 对话框」间二选一；同页多标签编排、微前端多实例并存必发生状态互相覆盖 |
| **瓶颈 2** | **遗留纯文本补全入口尚未完全收口** | 尽管 [`src/services/aiService.ts`](../src/services/aiService.ts) 底层已接入 `protocolAdapter.streamChat` 多协议适配与 `redactForModel` 打码，且 `Cmd+K` [`InlineCanvasCopilot.tsx`](../src/components/AiNative/InlineCanvasCopilot.tsx) 已迁入 [`agentRunner.ts`](../src/services/ai/agentRunner.ts)，但专业模式侧栏 [`AIChatPanel.tsx`](../src/components/AICopilot/AIChatPanel.tsx) 与节点抽屉 [`TaskDetailPanel.tsx`](../src/components/TaskDetailPanel.tsx) 仍走 `aiService.ts` 无工具链的纯文本补全与正则提取 Diff | 专业模式侧栏对话与节点参数 AI 填充无法复用 `AgentRunner` 的多步工具链、分层会话记忆及结构化提案校验闭环，已标 `@deprecated` 的 `aiService.ts` 仍无法下线 |
| **瓶颈 3** | **AI 未接入沙箱，且缺乏主动查询 W-LSP 字段契约的工具** | [`src/services/ai/toolDefs.ts`](../src/services/ai/toolDefs.ts) 全部 16 个工具均未调用 [`localSandboxEngine.ts`](../src/utils/localSandboxEngine.ts)；[`workflowLsp.ts`](../src/services/wlsp/workflowLsp.ts) 仅经 [`validator.ts`](../src/utils/validator.ts#L185) 的 `buildDataFlowGraph` 间接检查「任务引用名是否存在（`undefined_ref`）」，没有供 AI 主动查询上游精确输出字段契约的工具 | AI 无法在提交提案前自主查询上游字段路径与类型，也**不会运行沙箱验证分支与脚本**，导致生成的 `SWITCH` 条件、`JQ` 表达式与字段引用容易「静态校验通过、运行时报错」 |
| **瓶颈 4** | **渲染与代码编辑停留在上一代** | 锁定 `reactflow@11.11.4` 与停更多年的 `dagre@0.8.5`；[`TaskDetailPanel.tsx`](../src/components/TaskDetailPanel.tsx)（1259 行）、[`DraftCodeField.tsx`](../src/components/DraftCodeField.tsx)、[`JsonPreviewPanel.tsx`](../src/components/JsonPreviewPanel.tsx) 全用原生 `<textarea>` 裸写脚本与 JSON | 复杂嵌套容器（`SWITCH` / `FORK_JOIN` / `DO_WHILE`）连线易穿模；写 ES5.1 JS / JQ / `${...}` 无语法高亮、无行内红线报错、无悬浮类型与真值预览 |
| **瓶颈 5** | **业务视图 `isProFallback` 黑盒断层与存量缺 Schema** | [`src/stepmodel/decompile.ts`](../src/stepmodel/decompile.ts#L104-L149) 对动态并行、脚本聚合与未注册任务一律降级为专业黑盒；同时企业多数存量 Conductor 任务未声明 `outputSchema` | 真实生产流程切到业务模式会出现不可读的「专业步骤」黑盒；缺少 Schema 时 W-LSP 补全与 AI 参数绑定退化为猜测 |
| **瓶颈 6** | **单次手工试跑，缺乏回归测试与双向 AI 节点编排** | [`SandboxConfigModal.tsx`](../src/components/SandboxConfigModal.tsx)（1155 行）仅支持单次手工试跑，无断言与回归用例集；`v1.4.0` 仅支持外部 AI 经 MCP 调用流程，尚未一等支持流程内编排 LLM / Agent 节点 | 改一个节点缺少自动化回归保护；尚未承接企业「确定性微服务 + 受控大模型节点」混合编排需求 |

---

## 二、推倒重构裁决：外科手术式换心，保留并放大领域护城河

> [!IMPORTANT]
> **核心架构决策：拒绝「全盘推倒重写领域逻辑」，执行「外壳与状态层推倒重塑 + 渲染编辑层代际升级 + 领域引擎无头化剥离」。**
> `v1.3.1` 至 `v1.3.3` 打磨出的 Conductor OSS 3.21 对齐规则、ES5.1 语法检查、沙箱 CSP Worker 隔离求值、`_cmaster` 安全上下文与 StepModel 往返语义，是高价值的领域壁垒，推倒重写只会重踩边界缺陷。真正应当推倒重来的是**耦合的 UI 壳层、全局单例状态和陈旧的编辑交互基建**。

```mermaid
flowchart TB
    subgraph Rebuild["坚决推倒重塑 (2027 架构换心)"]
        R1["废除 WorkflowIDE / AiWorkflowIDE 双外壳分裂<br/>重构为单一自适应工作台 CmasterWorkbench"]
        R2["废除全局单例 workflowStore 与遗留 aiService.ts<br/>100% Context 实例隔离 + 全入口收敛至 AgentRunner"]
        R3["淘汰 reactflow v11 + dagre + 原生 textarea<br/>升级 XYFlow v12 + ELK.js Worker + CodeMirror 6"]
        R4["拆分千行巨石组件与 4442 行 AiNative.css<br/>建立基于 Schema 驱动的插件化 Inspector"]
    end

    subgraph Preserve["保留并无头化放大 (核心资产下沉为 Headless SDK)"]
        P1["确定性沙箱引擎 localSandboxEngine + 强隔离脚本执行器 + JQ"]
        P2["W-LSP 语言服务 workflowLsp (升级 2.0 静态类型推断)"]
        P3["StepModel 双向无损编译器 + Conductor 3.21 规则集"]
        P4["CMASTER 设计令牌系统 + MCP 能力治理与审计协议"]
    end

    Preserve -->|"下沉为纯 TypeScript 无 DOM 依赖内核"| Core["@cmaster/core & @cmaster/sandbox"]
    Core -->|"赋能浏览器 IDE / CLI / CI 门禁 / MCP 服务"| Rebuild
```

### 包架构重组方案（四层解耦，一套源码多端运行）

将当前单一耦合的前端库重构为职责分明的四层模块（采用 Workspace 多子包或多子路径导出由待决事项 2 敲定）：

1. **`@cmaster/core`（零 React / 零 DOM 依赖）**：包含 Conductor 类型与目标引擎配置（[`conductorTarget.ts`](../src/utils/conductorTarget.ts)）、静态校验器与规则引擎、W-LSP 2.0 语言服务与类型图谱、StepModel 双向编译器、OpenAPI / Protobuf / curl 导入转换器、`_cmaster` 静态安全分析器。**可直接运行在 Node.js、`services/cmaster-mcp`、Git CI 门禁与 IDE 插件中。**
2. **`@cmaster/sandbox`（确定性仿真与强隔离测试断言引擎）**：包含本地沙箱编排执行器、跨端强隔离脚本执行器、`.wftest.json` 批量回归测试执行器与分支覆盖率计算器。
   - **不可信脚本安全红线**：浏览器端保持现有 CSP `sandbox` iframe + 独立 Web Worker 隔离；**Node 端严禁使用 `node:vm`（非安全边界，存在逃逸读取 CI 密钥与宿主凭据的风险）**，必须采用**禁外网、不挂载宿主环境变量与凭据、无宿主文件系统权限、显式限时限内存的受限隔离进程 / 容器（或独立 WASM / V8 Isolate 沙箱子进程）**，确保 Node 端隔离强度不低于浏览器端。
3. **`@cmaster/ai-runtime`（沙箱闭环智能体运行时）**：统一传输协议层（OpenAI / Anthropic / Gemini / 企业网关）、分层会话记忆、凭据打码还原、能力库混合检索引擎，以及集成沙箱自验证闭环的 `OrchestratorAgent`。
4. **`@yiyi_zhang/reactflow-ui`（统一可视化工作台 UI）**：全新单一旗舰入口 `<CmasterIDE>`；原 `<WorkflowIDE>` 与 `<AiWorkflowIDE>` 退化为预设布局属性的兼容薄包装，**保持组件 Props 与命令式 Ref API 兼容**（宿主是否需在大版本升级时同步更新画布 `peerDependencies` 取决于待决事项 3：若采用 SDK 内部封装画布引擎则无需改依赖，若作为 Peer 依赖暴露则需随 `v2.0` 升级依赖声明）。

---

## 三、2027 四大核心战略方向（工具好用 × 体验跃迁 × AI 质变）

### 方向一：工具更好用 —— 全角色零摩擦编排与工程化测试闭环

#### 1. 历史执行样本反推契约（Schema Harvester）：隐私安全地解决存量缺 Schema 痛点
- **问题**：W-LSP 补全和业务胶囊高度依赖上游任务的 `outputSchema`，但企业存量微服务普遍缺乏手工维护的 Schema。
- **方案与数据防泄漏护栏**：落地 `ExecutionSampleProvider` + 本地沙箱 / 接口试跑采样，所有采样源（**同时覆盖历史运行实例、本地沙箱输出及接口试跑的真实响应**）一律按敏感不可信数据处理：
  - **默认仅提取结构签名**：自动聚合推断时，**默认只保留字段名、基础数据类型与可选性**；写入 `outputSchema` 并经 [`schemaRegistry.ts`](../src/services/ai/schemaRegistry.ts) 注入大模型系统提示词的**仅限结构与类型定义，严禁将任何真实枚举值或样本示例值拼入模型提示词**；
  - **枚举与示例值的强管控隔离**：若需在本地 IDE 补全浮层辅助展示候选枚举或示例值，必须先经 [`redact.ts`](../src/services/ai/redact.ts) 与脱敏规则打码、施加严格低基数上限过滤（防止把订单号、令牌、手机号误识为枚举），并由**用户逐项显式确认**后仅存于本地 UI 提示元数据，不进入发给模型的上下文。

#### 2. 工作流单元测试与回归套件（Workflow Test Suite & Branch Coverage）
- **问题**：当前 [`SandboxConfigModal.tsx`](../src/components/SandboxConfigModal.tsx) 只能单次临时试跑，多分支流程每次修改都要人工反复改入参验证。
- **方案**：
  - 将沙箱升级为 **测试用例集（Test Suites）**：支持保存多组场景用例（如正常开通、库存不足降级、网关 502 触发回滚、越权调用人被拦截）。
  - **可视化断言构建器**：无需编写测试脚本，点选节点即可添加路径与输出断言（例如断言必走 `refund_task`、断言 `workflow.output.status === 'REJECTED'`、断言总模拟耗时 `< 5000ms`）。
  - **一键全量回归与画布覆盖率染色**：并发跑完所有用例后，在画布直观展示分支覆盖率，对未覆盖的死路分支用虚线高亮提醒。

#### 3. 存量资产快速迁入与「流程即代码（Workflow-as-Code）」
- **多源导入全覆盖**：在现有 JSON 格式 OpenAPI / Postman / curl 基础上，补齐 **OpenAPI YAML 直导**、**浏览器 HAR 抓包录制一键转流程**（自动脱敏提炼多步 HTTP 编排流），以及 **跨平台迁移导入器（n8n / Dify / Temporal DSL 转换器）**。
- **`cmaster` CLI 与 GitOps 门禁**：基于 `@cmaster/core` 与 `@cmaster/sandbox` 提供命令行工具，支持在 CI 流水线中运行 `cmaster check ./workflows/*.json`（静态规范 + ES5.1 语法 + `_cmaster` 权限逃逸检查）和 `cmaster test`（在无凭据禁网隔离沙箱进程中执行批量回归断言，通过后才允许合并上线）。

---

### 方向二：体验深度优化 —— 大一统工作台、CodeMirror 6 × W-LSP 2.0 与工业级画布

#### 1. 终结双 IDE 割裂：单一自适应工作台（One Unified Workbench）
将 `WorkflowIDE` 与 `AiWorkflowIDE` 融合为同一工作台的三种无缝布局态（快捷键一键切换，状态、撤销栈、运行实例 100% 共享，零重新挂载）：
- **Focus Canvas（专注画布态）**：AI 收敛为画布浮层 `Cmd+K` 与底部微型指令栏，最大化拓扑可视面积。
- **Co-Pilot Split（结对分屏态）**：左侧对话时间线 + 右侧画布 / 业务卡片双视图 + Shadow Diff 逐节点审阅。
- **Ops & Replay（运维诊断态）**：时间旅行瀑布流 + 运行故事线 + 线上故障沙箱复现台 + AI SRE 修复面板。

#### 2. CodeMirror 6 × W-LSP 2.0 内联代码与表达式引擎（替代原生 `<textarea>`）
引入模块化 **CodeMirror 6**（gzipped 约 120KB，远小于 Monaco 的 3MB+，符合 SDK 体积预算，原生适配明暗双主题 `--cm-*` 令牌）：
- **混合语法高亮与精确补全**：在 JSON、HTTP 请求体、URL 输入框中高亮内嵌的 `${workflow.input.*}` 与 `${taskRef.output.*}` 表达式。
- **W-LSP 2.0 静态类型不匹配红线诊断**：上游字段推断为 `number` 而下游要求 `array`（如 `FORK_JOIN_DYNAMIC` 的 `dynamicForkTasksParam`），或引用了拼写错误的不存在字段时，**输入即时标红波浪线并提供一键修正（Quick Fix）**。
- **Hover 悬浮透视真值**：鼠标悬停在任意 `${...}` 变量或 `$.ref` 脚本变量上，直接展示该字段在最近一次沙箱 / 真实运行中的实际值、数据类型与血缘来源节点（点击一键定位上游节点）。
- **内联脚本与 JQ 实时求值窗（Live Eval Gutter）**：编辑 `INLINE` JS 或 `JQ_TRANSFORM` 时，基于上游 Mock / 历史快照实时显示求值结果，无需反复开关抽屉触发整图试跑。

#### 3. XYFlow v12 + ELK.js 嵌套子图引擎 + 语义折叠（Semantic Sub-flow）
- **升级 `@xyflow/react` (v12) + Web Worker `elkjs`**：
  - 解决多层嵌套 `SWITCH` / `FORK_JOIN` / `DO_WHILE` 连线交叉穿模问题，实现端口级正交折线（Orthogonal Routing）与 500+ 节点大图视口虚拟化 60fps 交互。
  - **容器原位折叠与展开**：画布上的并行泳道、分支块、循环体支持双击折叠为摘要胶囊（显示内部步骤数与聚合耗时），降低百节点流程的认知负荷。
- **消除业务模式 `isProFallback` 黑盒 —— 引入「语义步骤组（Semantic Group）」**：
  - 支持开发者（或由 AI 自动聚类）将画布上连续的若干底层技术节点（如「构造签名 INLINE -> 调用接口 HTTP -> JQ 提取状态 -> SWITCH 判断返回码」）折叠打包为一个 **语义步骤组**，对外暴露简洁的中文入参表单。切到业务模式时，业务人员看到的是清晰的「调用风控中心核验额度」卡片，而非四个不可读的技术黑盒。

---

### 方向三：AI 能力代际提升 ——「沙箱自证闭环 Agent」与「确定性 × 大模型混合编排」

> [!TIP]
> **2027 AI 核心范式升级**：通用大模型直接生成工作流 JSON 的痛点在于不可靠。CMASTER 已拥有浏览器确定性沙箱与 W-LSP，将两者作为主动工具接入 Agent 循环，即可建立 **「生成 -> 静态字段契约校验 -> 沙箱多分支试跑自证 -> 自动修复 -> 交付可运行提案」** 的工程级壁垒。

```mermaid
sequenceDiagram
    participant User as 用户 (自然语言 / 框选画布 / 截图 / SOP)
    participant Agent as OrchestratorAgent (@cmaster/ai-runtime)
    participant RAG as LibraryProvider.search + 契约图谱
    participant WLSP as W-LSP 2.0 字段契约与类型检查
    participant Sandbox as localSandboxEngine 沙箱测试套件

    User->>Agent: "把退款流程加上分级审批：金额大于 5000 元或风控分 >= 80 走双人审批，超时自动降级告警"
    Agent->>RAG: 经 LibraryProvider.search + 出入参类型兼容性检索 L1/L2 能力库
    RAG-->>Agent: 命中 L2 风控评估、L1 双人审批、L1 企微告警 (附结构化类型 Schema)
    Agent->>WLSP: 调用 query_wlsp_contract 核验全部上游输出字段存在性与类型
    WLSP-->>Agent: 诊断：退款单金额字段为 refundAmount (number) 非 amount；风控输出为 riskScore (number) 非 riskLevel
    Agent->>Agent: 自动修正 SWITCH 表达式为 $.refundAmount > 5000 || $.riskScore >= 80
    Agent->>Sandbox: 调用 run_sandbox_verification 自动构造 3 组边界用例试跑
    Sandbox-->>Agent: 用例 3 (审批超时分支) 告警节点缺必填 channel 参数 -> FAILED
    Agent->>Agent: 自动补全参数并重跑沙箱 -> 3/3 用例 100% 分支通过
    Agent-->>User: 推送 Shadow Diff 提案 + 「已通过 3 组沙箱分支自证」可回放报告
```

#### 1. Execution-Grounded Agent（沙箱自证闭环智能体）
为 [`agentRunner.ts`](../src/services/ai/agentRunner.ts) 新增三项确定性核心工具：
- `query_wlsp_contract`：主动查询任意任务位置处所有合法上游祖先的输出字段精确路径与类型（补齐目前仅靠 `validator.ts` 间接检查任务名是否存在的短板），消除 AI 幻觉编造字段路径。
- `run_sandbox_verification`：AI 向用户展示提案前，自动针对新流程合成覆盖各 `SWITCH` 分支与异常补偿链路的 Mock 输入，在后台调用 `executeLocalSandboxDryRunAsync` 验证。运行时空指针、ES5.1 脚本报错、循环不收敛均在后台完成自我修复。
- `persist_test_suite`：用户点击「采纳提案」时，AI 自证生成的边界沙箱用例可一键沉淀为该工作流的永久回归测试用例集。

#### 2. 画布即提示词（Spatial & Multimodal Co-Pilot）
- **收口遗留纯文本 AI 入口**：在 `Cmd+K`（[`InlineCanvasCopilot.tsx`](../src/components/AiNative/InlineCanvasCopilot.tsx)）已接入 `AgentRunner` 的基础上，将剩余的 [`AIChatPanel.tsx`](../src/components/AICopilot/AIChatPanel.tsx) 与 [`TaskDetailPanel.tsx`](../src/components/TaskDetailPanel.tsx)（节点级「AI 填充」）全量迁入结构化工具链与会话记忆，连同画布连线「推荐下一步」统一收口后正式移除 `@deprecated` 的 [`src/services/aiService.ts`](../src/services/aiService.ts)。
- **空间框选局部重构**：框选画布上任意局部子图（如 4 个串行查询节点）按 `Cmd+K` 输入「改为并发查询并汇总结果」，AI 仅针对框选子图生成 `FORK_JOIN` + `JOIN` + 聚合节点的局部 Shadow Diff，不影响画布其余区域。
- **多模态一步成流**：支持拖入 **白板手绘图 / Visio 流程图截图 / Markdown 运维 SOP 文档 / 抓包 curl 清单**，提取逻辑骨架后自动匹配绑定 `LibraryCatalog` 中的企业真实 L1 / L2 标准子流程。

#### 3. 千级能力库混合检索增强（沿用 `LibraryProvider.search` + 客户端契约重排）
- **沿用现有服务端扩展点，不重复造轮子**：[`LibraryProvider.search`](../src/library/types.ts#L62) 已提供服务端检索契约且 [`agentRunner.ts`](../src/services/ai/agentRunner.ts#L383) 已优先调用。向量语义检索直接沿用 `LibraryProvider.search` 由宿主服务端实现，不新增重叠的 `LibrarySearchProvider`；仅在 [`LibrarySearchOptions`](../src/library/types.ts#L49-L54) 中新增可选的上下游契约提示字段（如 `availableOutputTypes` / `expectedInputTypes`），向后兼容现有 Provider。
- **明确双层检索优先级与回退机制**：
  1. 宿主实现了 `LibraryProvider.search` 时，优先走服务端（向量 + 关键词）召回候选集，再由 SDK 客户端结合当前节点上下文的**出入参类型兼容图（Type Compatibility Graph）**做契约匹配度重排与自动字段映射推荐；
  2. 宿主未实现 `LibraryProvider.search` 时，将 SDK 内置客户端回退逻辑从现有的纯空格分词命中计数升级为**本地轻量倒排索引 + 出入参契约兼容度加权排序**。

#### 4. 双向 AI 编排闭环：流程内一等支持 AI / Agent 节点（Outbound AI，排期取决于待决事项 4）
`v1.4.0` 完成了 **Inbound AI**（外部 Agent 经 MCP 安全调用 CMASTER 流程）；后续拟补齐 **Outbound AI**（在 CMASTER 确定性流程中编排受控 AI 节点）：
- **内置 AI 原生任务动作**：支持 Conductor AI 任务与企业模型网关动作 —— `LLM_STRUCTURED_EXTRACT`（强 JSON Schema 结构化提取）、`LLM_ROUTER`（语义分类路由 + 确定性 `SWITCH` 兜底）、`MCP_TOOL_CALL`（步骤内安全调用企业其他 MCP 工具）、`HUMAN_IN_THE_LOOP`（高置信度自动放行、低置信度挂起转人工审批）。
- **AI 节点的确定性护栏**：沙箱支持对 LLM 节点进行 **Fixture 录制回放与 Schema 变异测试**（验证大模型输出波动时下游保护分支是否生效）；瀑布流面板新增 **Token 消耗、首字延迟与成本剖析视图**。

#### 5. AI SRE 运行态故障沙箱复现与热修（Time-Travel Replay -> Auto-Fix）
线上流程失败时，在运行视图点击 **「拉入沙箱复现诊断」**：基于 [`executionImport.ts`](../src/utils/executionImport.ts) 将线上真实已执行上游的 Output 自动冻结为沙箱 Mock，精准停在故障节点前一帧。AI 定位根因（如上游新增 `null` 字段导致脚本异常），生成补丁并在沙箱用线上真实快照跑通验证后，衔接 `rerunFromTask` 或提交变更审核。

---

### 方向四：放心上线与平台级治理 —— 衔接 `v1.5.0` / `v1.6.0` 既有承诺并升级 DevOps 闭环

完整承接 [`docs/roadmap.md`](./roadmap.md) 中顺延的 `v1.5.0`（放心上线）与 `v1.6.0`（持续好用）全部承诺，并扩展为 **Workflow DevOps 治理层**：

1. **跨流程依赖爆炸半径分析与一键回滚（Blast Radius & Instant Rollback）**：修改任一已发布 L1 / L2 流程或已登记的 MCP 开放能力时，自动对比新旧版本 `inputSchema` / `outputSchema` / `_cmaster` 权限要求，列出受影响的下游父流程与已授权智能体客户端清单；支持发布前**影子运行对比**与异常后**一键版本回滚**。
2. **分级发布审核流、默认可靠性模板与系统价值报告**：落地 `ReviewProvider` 与 `ApprovalProvider`，自动汇总 AI 产出体检单（规范合规项、沙箱回归测试通过率、凭据与权限扫描结果、副作用等级），支持 **L3 双人审批**与 **AI 草稿审核发布**；内置**默认可靠性模板**（按企业规范默认补齐超时、重试退避与容错配置）与**系统价值报告**（汇总接入漏斗、能力复用率与自动化收益）。
3. **组织模板源、新手引导与生产遥测热力图层**：落地 `TemplateProvider` 接入组织级公共模板存取，补齐**新手引导与「解释这个流程」**辅助上手能力；扩展 `ExecutionSampleProvider` 聚合统计契约，在画布一键叠加近 7 天调用频次、P95 / P99 耗时瓶颈与失败重试热点色温。

#### 与现行 [`docs/roadmap.md`](./roadmap.md) 既有承诺的逐项对照表

为确保已向内部宿主与推广计划承诺的事项无遗漏，原 `v1.5.0` / `v1.6.0` 全部条目的去向明确如下：

| 原路线图版本与条目（`docs/roadmap.md`） | 2027 规划处置决定 | 归属里程碑与说明 |
| --- | --- | --- |
| `v1.5.0` 发布审核流（`ReviewProvider`）与 AI 草稿审核发布 | **保留** | **2027 Q2（`v1.5.0`）**：按原建议周期（2027-04-22）交付，汇总合规检查、权限分析与沙箱体检结果 |
| `v1.5.0` L3 双人审批（`ApprovalProvider`） | **保留** | **2027 Q2（`v1.5.0`）**：复用 `v1.4.0` 审批基础设施，对 L3 高危能力与生产变更执行双人审批 |
| `v1.5.0` 影子运行与一键回滚 | **保留** | **2027 Q2（`v1.5.0`）**：新旧版本并跑对比结果差异，线上异常支持一键切回上一稳定版本 |
| `v1.5.0` AI 产出体检报告与默认可靠性模板 | **保留** | **2027 Q2（`v1.5.0`）**：新建 / AI 生成任务默认注入超时与退避重试模板，发布前输出结构化体检单 |
| `v1.5.0` 系统价值报告 | **保留** | **2027 Q2（`v1.5.0`）**：基于 `TelemetrySink` 与治理服务运行统计生成团队接入与复用价值报告 |
| `v1.5.0` 评估是否启用领域调用代理 | **保留（评估项）** | **2027 Q2（`v1.5.0`）**：结合 Q1 `services/cmaster-mcp` 首批生产开放运行反馈完成评估裁决 |
| `v1.6.0` Schema 助手（`ExecutionSampleProvider`） | **保留并强化隐私护栏** | **2027 Q2（`v1.6.0`）**：按原建议周期（2027-06-03）交付，默认仅提取结构类型，枚举 / 示例值打码且不入提示词 |
| `v1.6.0` 模板中心接入组织模板源（`TemplateProvider`） | **保留** | **2027 Q2（`v1.6.0`）**：对接治理服务模板接口，支持跨团队沉淀与共享脱敏模板 |
| `v1.6.0` 新手引导与「解释这个流程」 | **保留** | **2027 Q2（`v1.6.0`）**：支持一键生成存量复杂流程的业务语言分段解读与交互式新手引导 |

---

## 四、2027 季度演进路线图（Q1 – Q4 里程碑规划）

对齐 [`docs/roadmap.md`](./roadmap.md) 现行排期（`v1.5.0` 建议 `2027-04-22`、`v1.6.0` 建议 `2027-06-03` 均在 **Q2**，Q1 聚焦 `v1.4.0` MCP 生产迁移上线与 SDK 内部非破坏性清债），采用 **「Q1 生产落地与清债筑基 -> Q2 兑现 v1.5/v1.6 治理承诺并启动 Labs 预研 -> Q3 v2.0 内核换代与沙箱自证 -> Q4 v2.0 GA 大一统与流程即代码生态」** 的节奏推进：

| 季度 / 版本 | 战略主题 | 核心架构与功能交付物 | 关键验收标志 |
| --- | --- | --- | --- |
| **2027 Q1**<br/>`v1.4.x` 生产开放与内部清债 | **MCP 生产落地与 SDK 非破坏性清债** | 1. **MCP 生产开放协同**：跟进治理服务与认证服务改造、[`services/cmaster-mcp`](../services/cmaster-mcp/README.md) 生产部署与首批流程上线<br/>2. **状态彻底去单例化**：`workflowStore` / `ruleEngine` / `schemaRegistry` 全部迁入 Context 工厂实例（解决 `v1.3.2` 顺延的实例隔离遗留）<br/>3. **遗留 AI 入口收口**：将 [`AIChatPanel.tsx`](../src/components/AICopilot/AIChatPanel.tsx) 与 [`TaskDetailPanel.tsx`](../src/components/TaskDetailPanel.tsx) 参数填充迁入 `AgentRunner` 工具链，正式移除 `@deprecated` 的 `aiService.ts`<br/>4. 清零 764 条历史 ESLint 警告 | 首批 MCP 开放流程在生产稳定运行；同页挂载多 IDE 实例零状态串扰；ESLint `--max-warnings=0`；1.x 公开接口完全兼容 |
| **2027 Q2**<br/>`v1.5.0`（04-22）<br/>`v1.6.0`（06-03）<br/>+ `/labs` 预研 | **放心上线、持续好用与 2.0 Labs 原型** | 1. **兑现 `v1.5.0` 放心上线**：`ReviewProvider` / `ApprovalProvider`（含 L3 双人审批与 AI 草稿审核）、变更爆炸半径分析、影子运行与一键回滚、AI 产出体检报告、默认可靠性模板、系统价值报告、领域调用代理评估<br/>2. **兑现 `v1.6.0` 持续好用**：隐私安全的 `ExecutionSampleProvider` Schema Harvester、`TemplateProvider` 组织模板源、新手引导与「解释这个流程」<br/>3. **`/labs` 实验线并行预研**：验证 `@cmaster/core` 无头剥离与 `Execution-Grounded Agent`（`query_wlsp_contract` + `run_sandbox_verification`）原型 | 完整兑现 `docs/roadmap.md` 既有排期承诺；存量无 Schema 流程提取结构后 W-LSP 补全覆盖率 `> 90%` 且模型提示词零样本真值泄露 |
| **2027 Q3**<br/>`v2.0-alpha` / `beta` | **内核无头化、编辑器换代、沙箱自证与测试套件** | 1. **剥离 `@cmaster/core` 与 `@cmaster/sandbox`**：零 DOM 依赖；Node 端采用禁网、无凭据、限时限内存的受限隔离进程 / 容器执行脚本（禁用 `node:vm`）<br/>2. **画布与代码编辑器换代**：升级 `@xyflow/react` v12 + Worker `elkjs` 嵌套正交布局；上线 **CodeMirror 6 × W-LSP 2.0**（类型红线、Hover 真值、JQ / JS 实时求值）<br/>3. **Execution-Grounded Agent 毕业与测试套件**：沙箱多分支自证闭环并入主线；上线 `.wftest.json` 多用例回归与画布分支覆盖率染色<br/>4. 推出统一工作台 `<CmasterIDE>` 公测版与 `LibraryProvider.search` 契约重排增强 | **Node 端沙箱隔离强度验收不低于浏览器端 CSP Worker**；500 节点含嵌套容器流程图 60fps 渲染零穿模；AI 提案一次沙箱运行通过率提升至 **`> 90%`** |
| **2027 Q4**<br/>`v2.0.0 GA` & `v2.1.0` | **大一统工作台正式版、流程即代码与生产热力洞察** | 1. **发布 `<CmasterIDE>` `v2.0.0 GA`**：Focus / Split / Ops 三态无缝流转 + 业务视图「语义步骤组」消除 `isProFallback` 黑盒 + 空间框选重构与多模态输入（截图 / SOP 文档成流）<br/>2. **Outbound AI 混合编排**（**并入 `v2.0.0 GA` 稳定主线或保留在 `/labs` 孵化，取决于待决事项 4**）：LLM / MCP 调用 / 人工审批节点、沙箱 Fixture 录制与 Token 瀑布流<br/>3. **`@cmaster/cli` GitOps 门禁与多源导入**：CI 静态与沙箱回归门禁；OpenAPI YAML / HAR 抓包 / 外部平台迁移导入器<br/>4. **AI SRE 线上故障入沙箱复现 & 生产遥测热力图（P95 / P99 耗时与失败热点）** + 画布锚点评审批注 | 老宿主通过兼容包装层保持组件 API 兼容升级（Peer 依赖策略按待决事项 3 执行）；打通「IDE 编排 <-> Git CI 沙箱门禁 <-> 审核上线 <-> 生产热力观测 <-> 故障沙箱自愈」研发闭环 |

---

## 五、2027 年度北极星指标体系（North Star Metrics）

所有架构重构与功能迭代围绕以下 5 个可量化指标考核（复用并扩展 `TelemetrySink` 隐私安全埋点，不采集业务明文数据）：

1. **AI 提案沙箱一次可运行率（Zero-Edit Runnable Rate）**：AI 生成的提案采纳后无需人工修改表达式或脚本即可跑通沙箱全分支的比例 —— 目标 **`>= 90%`**。
2. **复杂流程构建耗时（Time-to-Verified-Workflow）**：创建含分支 / 并行 / 子流程引用且通过至少 3 组边界测试的流程所需中位时间 —— 目标从 **45 分钟降至 `< 8 分钟`**。
3. **非研发角色独立完成率（Citizen Builder Completion Rate）**：业务与运维人员在包含底层逻辑的流程中，借助「语义步骤组 + 自然语言微调 + 回归用例」独立完成变更而无需切回裸 JSON 的比例 —— 目标 **`>= 75%`**。
4. **线上故障诊断至验证修复时长（Workflow MTTR）**：从发现运行失败，到在沙箱复现根因并验证通过修复方案的中位时长 —— 目标 **缩短 70%（`< 5 分钟`）**。
5. **SDK 工程健康度（Engineering Excellence）**：CodeMirror 6 / ELK 按需懒加载控制首屏包体积、**500 节点画布交互帧率 `>= 55fps`**、跨实例状态隔离泄漏数 **`0`**、Node 端沙箱逃逸与提示词敏感样本泄漏数 **`0`**、ESLint 警告数 **`0`**。

---

## 六、评审待决事项（Open Decisions for Review）

1. **双组件收敛策略**：是否在 `v2.0` 正式以单一 `<CmasterIDE>` 作为主推入口，并将现有 `<WorkflowIDE>` 与 `<AiWorkflowIDE>` 保留为向后兼容 Props / Ref API 的薄封装（内部共用同一套实例隔离 Store 与统一壳层）？
2. **包架构拆分粒度**：升级为 **Workspaces Monorepo 多包发布**（独立发布 `@cmaster/core`、`@cmaster/sandbox`、`@cmaster/cli` 与 `@yiyi_zhang/reactflow-ui`），还是保持 **单包多子路径导出**（`/core`、`/sandbox`、`/ai`）以简化内部宿主依赖管理？
3. **画布引擎大版本升级与 Peer 依赖承诺**：升级 `@xyflow/react` (v12) 若直接变更 `peerDependencies`（`reactflow@11` -> `@xyflow/react@12`），宿主升级 `v2.0` 时虽然组件 API 兼容但必须同步更换依赖包。内部宿主在 2027 下半年是否具备配合 `v2.0` 更换 Peer 依赖的窗口，还是要求 SDK 内部打包封装画布引擎以兑现宿主「零依赖改动」升级？
4. **流程内编排 AI 节点（Outbound AI）的孵化路径**：2027 年业务侧对在 Conductor 流程内部编排 LLM / MCP 工具调用 / 人工协同审批节点的需求迫切度如何？决定其在 **Q3–Q4 直接并入 `v2.0.0 GA` 稳定主线**，还是先在 `@yiyi_zhang/reactflow-ui/labs` 实验线孵化（满足 `docs/roadmap.md` 约定的「至少一个内部项目试用、接口稳定两个小版本」毕业条件后再并入稳定线）。
