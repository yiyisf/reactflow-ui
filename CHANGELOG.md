# Changelog

All notable changes to `@yiyi_zhang/reactflow-ui` are documented in this file.

---

## [Unreleased]

### Added · 同页多实例全栈状态与交互隔离（2027 Q1 批次 1）
- **按实例 Store 与注册表工厂**：主入口 `@yiyi_zhang/reactflow-ui` 与 `@yiyi_zhang/reactflow-ui/ai` 新增导出 `createWorkflowStore`、`WorkflowStoreInstance`、`WorkflowStoreOptions`、`RuleEngine`、`SchemaRegistry`。每次挂载 `<WorkflowIDE>` 或 `<AiWorkflowIDE>` 默认拥有独立的画布 Store、撤销历史栈（`zundo`）、输入合并状态、规则引擎、任务 Schema 注册表、流程库目录与内部事件总线。
- **新增组件属性与命令式方法**：
  - `WorkflowIDE` 与 `AiWorkflowIDE` 新增可选 `prefsStorageKey?: string | false`（控制 UI 偏好在 `localStorage` 中的键名，传 `false` 则不写本地存储）与 `workflowStore?: WorkflowStoreInstance`（支持宿主预创建并注入 Store：未传 `validationRules` 时完整保留注入 Store 自带 `RuleEngine` 的规则；显式传入 `validationRules` 时在挂载期间优先应用组件属性规则且不篡改宿主原引擎，卸载时自动恢复原引擎）。
  - `WorkflowIDE` 新增可选 `validationRules` 与 `taskSchemas` 属性，与 `AiWorkflowIDE` 对齐；`WorkflowIDERef` 新增 `openAiChat()` 方法，用于精确打开当前实例内置的 AI 对话面板。
  - 独立导出的弹窗组件 `TemplateGallery`、`TemplateSetupWizard`、`TemplateExtractor`、`ApiImportDialog`、`OnboardingWizard`、`PromotionPanel` 新增可选 `theme` 与 `themeColor` 属性（在 IDE 外独立挂载时由宿主显式传入）。
- **多实例快捷键与画布事件隔离**：
  - 全局快捷键（`useShortcuts` 的 `⌘Z` / `⌘Shift+Z` / `⌘Y` / `Delete` / `⌘C` / `⌘V` / `⌘S`、`InlineCanvasCopilot` 的 `⌘K` / `Esc` 以及 `StepFlowEditor` 的 `⌘S` / `⌘Z`）均按当前焦点容器或最近交互的实例精确路由，解除 `v1.3.3` 同页多实例快捷键串扰限制。
  - 画布连线加号（`edgeAddNode`）与空画布「AI 生成」按钮改为实例内部 `IdeEventBus` 通信；旧版 `window` `'open-ai-chat'` 全局事件保留为已弃用的兼容入口，同页多实例下仅由当前激活实例响应（推荐改用 `ref.openAiChat()`）。
  - `sandboxRunObserver` 支持按 Store 实例作用域投递埋点事件，防止同页多实例间误报 `sandbox_run` / `step_added`。

### Changed · 全入口统一至结构化 AI 工具链并退役遗留纯文本补全实现（2027 Q1 批次 2）
- **专业模式侧栏 `AIChatPanel` 迁入按需懒加载 `AgentRunner`**：
  - `WorkflowIDE` 内置的侧栏 AI 对话面板不再使用正则提取 `diff-json` 代码块的纯文本补全链路，统一改为按需动态加载（`import()`）本实例作用域的 `AgentRunner`，复用原生 `patch_workflow` / `replace_workflow` 工具调用、`validateWorkflow` 语义自愈闭环、自定义 `RuleEngine` / `SchemaRegistry` / `LibraryCatalog` 上下文及分层会话记忆。
  - 侧栏 `DiffCard`（「应用更改」/「撤销」）与画布顶部 Shadow Graph 提案预览浮条共享同一实例 `aiStore`，支持双向采纳同步，并修复空白画布（`workflowDef === null`）下侧栏卡片点击「应用更改」不生效的问题。
- **节点抽屉 `TaskDetailPanel`「AI 填充」与参数提示迁入结构化工具调用**：
  - 新增 `services/ai/taskParamAssistant`，基于 `protocolAdapter.streamChat` 双协议（OpenAI / Anthropic）与传输层反转（`endpoint` / `custom`）发送 `fill_task_parameters` 与 `suggest_parameter_hints` 结构化工具定义，同时向后兼容解析纯 JSON 文本回退。
  - 结合 W-LSP `getUpstreamAncestorsWithMeta`、`inferTaskOutputSchema` 与实例级 `SchemaRegistry`，将真实上游任务输出字段表达式（`${taskRef.output.xxx}`）、类型及任务注册输入契约注入上下文，完整保留 `redactForModel` / `restoreRedacted` 敏感凭据保护（A24）与跨任务防误覆盖锁（E28）。
- **退役遗留内部模块并保持公开类型 100% 兼容**：
  - 移除内部 `@deprecated` 的 `src/services/aiService.ts`、`src/services/promptTemplates.ts` 与 `src/utils/workflowDiff.ts`。
  - 主入口 `@yiyi_zhang/reactflow-ui` 继续公开导出 `AIServiceConfig`（同 `AiConfig`），`@yiyi_zhang/reactflow-ui/ai` 新增导出 `isAiConfigured`、`AI_NOT_CONFIGURED_MESSAGE` 与 `AIServiceConfig`，既有宿主集成代码无需修改。

### Fixed
- 修复 `<AiWorkflowIDE>` 在挂载后不响应宿主受控切换 `theme`、`themeColor`、`layoutDirection`、`viewMode` 属性的问题。
- 修复 `<WorkflowIDE>` 未将 `aiConfig` 同步至本实例 `aiStore` 导致画布 `⌘K` 内联指令始终提示未配置 AI 服务的问题。
- 修复同页多实例配置不同 `validationRules` 时的全局规则引擎串扰（E27）。

### Added · 业务系统用 OpenAPI 账号调用 MCP（设计 4.9）
- 契约：`ClientRegistration` 新增 `system`；`OpenListEntry`、`OpenListPatch` 新增可选字段 `allowedSystemAccounts`；`_cmaster.caller` 新增可选字段 `type`。旧数据不受影响；宿主代码对 `ClientRegistration` 做穷举判断时要补上 `system`。
- 界面：授权管理里业务系统的注册方式显示「业务系统」；运行视图显示「<系统名>（业务系统） · 通过 MCP」；开放清单的修改记录能显示系统账号的变化。
- CMASTER MCP 服务（不在 npm 包内）：新增业务系统入口，默认关闭。

### 升级须知（同页多实例与按实例生命周期）
- **画布状态随组件卸载回收**：每个 `<WorkflowIDE>` / `<AiWorkflowIDE>` 实例现在持有各自独立的 `workflowStore`，组件卸载后内存自动释放。若宿主此前依赖「不保存状态直接卸载再重新挂载后画布上未保存的修改仍在」（原模块级单例残留行为），请改为通过 `onWorkflowChange` 受控持有 `workflowDef`，或使用 `const store = createWorkflowStore()` 预创建实例并通过 `workflowStore={store}` 传入。
- **同页多实例的 UI 偏好键名**：为保持单实例升级兼容，`prefsStorageKey` 缺省仍为 `'conductor-ui-prefs'`。同页同时挂载多个需要独立保存主题 / 布局偏好的 IDE 实例时，请为各实例传入不同的 `prefsStorageKey`（或传 `prefsStorageKey={false}` 关闭本地偏好写入），否则后修改偏好的实例会覆盖同一 `localStorage` 键。
- **IDE 外单独挂载的导出弹窗主题**：`TemplateGallery`、`TemplateSetupWizard`、`TemplateExtractor`、`ApiImportDialog`、`OnboardingWizard`、`PromotionPanel` 在 IDE 内部渲染时自动跟随所属实例主题；若宿主将它们挂载在 `<WorkflowIDE>` / `<AiWorkflowIDE>` 之外，不再通过共享单例隐式跟随旁边的 IDE 主题，请显式传入 `theme`（及可选 `themeColor`）属性。

---

## [1.4.0] - 2026-12-17

> 主题：**AI 能力开放**与 **AI IDE 会话记忆**。这是 1.3.3 之后的正式版，npm `latest` 指向本版本。
> - **AI 能力开放（MCP）**：SDK 交付契约、`_cmaster` 编辑支持与四个管理界面（内容同 1.4.0-beta.0 / beta.1，本版无新增）；仓库同时交付可部署的 CMASTER MCP 服务与参考客户端（不在 npm 包内）。**生产环境开放随内部系统迁移另行上线**，分工见 `docs/v1.4.0-mcp-migration.md`。
> - **AI IDE**：长对话分层记忆、多会话与多标签页独立会话、对话交互升级（#115）。
>
> 从 1.3.3 升级先看文末「升级须知」。

### Added · AI 能力开放（自 1.4.0-beta.0 / beta.1，明细见下方对应条目）
- 两个新扩展点 `capabilities`（`CapabilityExposureProvider`）与 `agentGrants`（`AgentGrantProvider`），含副作用与回滚、急停、管理员授权明细等可选方法；演示站提供模拟实现。
- 操作用户标准字段 `_cmaster`（v1）：工具函数、校验与快速修复、表达式补全、沙箱模拟操作用户、AI 提示说明。
- 界面：「登记为 AI 能力」面板、开放清单管理 `CapabilityOpenListManager`、智能体授权管理 `AgentGrantManager`、MCP 急停 `McpKillSwitchPanel`、运行视图调用链 `RunCallerChip`；演示站 `admin.html`。
- 能力开放埋点：`capability_submitted`、`capability_withdrawn`、`open_list_changed`、`kill_switch_changed`。

### Added · AI IDE 会话记忆（#115）
- **分层记忆**：
  - 最近原文按模型上下文窗口分配预算，并按模型服务商返回的 `promptTokens` 校准估算；失败与中止的占位回复不再进入后续上下文。
  - 历史超过阈值后在后台增量生成结构化摘要；未归档部分按规则、前缀、阈值与助手结论优先保留。
  - 新增 AI 工具 `remember_session_fact`（固定事实，同 `key` 覆盖更新）与只读工具 `search_conversation`（按关键词从完整对话记录取回原文）。
  - 系统提示词设总预算，超出时按「目录 → Schema → 全量 JSON」降级；静态前缀在前，便于模型服务商缓存。多步工具调用的中间分析与工具痕迹会保留下来。
- **多会话与多标签页**：
  - 新增 `AiWorkflowIDE` 属性 `sessionPersist`、`sessionProvider`、`defaultSessionId`、`onSessionChange`、`memory`，以及扩展点 `IdeProviders.sessions`（`SessionStorageProvider`）。开启后对话与会话记忆存入浏览器 IndexedDB，或宿主提供的服务端存储。
  - 新开或复制浏览器标签页时自动开启独立会话；当前标签刷新恢复本标签的会话；会话列表跨标签实时刷新；同一会话同一时刻只有一个标签页能生成回复。
  - 保存使用乐观并发：两个标签页同时修改同一会话时合并双方内容；保存失败（如浏览器存储已满）会提示，不再静默丢失。
  - `@yiyi_zhang/reactflow-ui/ai` 新导出 `createBrowserSessionStorageProvider`、`createMemorySessionStorageProvider`、`SessionManager`、`mergeConflictedSession` 等。
- **对话交互**：
  - 会话管理（新建、切换、重命名、删除、搜索、只看当前流程）与会话记忆面板（上下文占用、长期约定的增删改、早期摘要、「整理早期对话」）。
  - 生成中可继续输入，排队自动发送；`@节点` / `@能力` 引用；斜杠命令 `/new`、`/compact`、`/memory`、`/clear`。
  - 消息可「记住」「编辑后重发」「重新生成」；中间推理默认折叠；生成时不再强行拉回底部，提供「回到底部」；超长会话分段加载。

### Fixed
- 发送按钮被宿主页面的全局 `button` 内边距挤压时图标不可见。
- 「整理早期对话」的分界点只取会进入上下文的消息，摘要不再因分界点落在失败消息上而失效。

### 服务端（不在 npm 包内）
- **CMASTER MCP 服务** `services/cmaster-mcp`：MCP 端点（6 个工具：检索、说明、生成计划、执行计划、查看运行、取消运行）、授权服务器与授权确认页、计划与幂等、只追加的审计哈希链，过期清理、审计分区维护与巡检等定时任务内置在服务里；附 Dockerfile 与部署说明 `services/cmaster-mcp/docs/deploy.md`。
- TypeScript 与 Python 参考客户端，兼容性矩阵见 `docs/v1.4.0-mcp-compatibility-matrix.md`。
- 治理服务与认证服务的配合改造说明：`docs/design/v1.4.0-治理服务配合改造.md`、`docs/design/v1.4.0-认证服务配合改造.md`；迁移到内部系统的分工与清单：`docs/v1.4.0-mcp-migration.md`。

### 升级须知（从 1.3.3）
- **`_cmaster` 成为保留名称**：流程不能再把它声明为输入参数（校验报错），运行对话框会去掉手填的 `_cmaster`。已有流程若声明过同名参数，需要改名。
- **`IdeEvent.ide` 新增取值 `admin`**：只有给管理组件传了 `telemetry` 才会出现；如果你的 `TelemetrySink` 按 `ide` 穷举判断，需要补上。
- **会话持久化默认关闭**：`sessionPersist` 默认 `false`，不传时与 1.3.3 一样只在内存中保存对话。传入 `sessionProvider`（或 `providers.sessions`）时自动开启。开启后，未受控画布（没传 `workflowDef`）在恢复会话时会一并恢复会话里保存的流程草稿；不需要时传 `sessionPersist={{ restoreWorkflow: false }}`。
- **`draftPersist` 的恢复改由会话管理统一处理**：恢复条件不变（只在没传 `workflowDef` 时恢复），「已恢复编辑」提示照常出现。开启 `sessionPersist` 时，旧草稿会一次性迁移为一个会话。
- **AI 多了两个工具**：`remember_session_fact` 与 `search_conversation` 只读写当前会话的记忆，不访问宿主后端；如果你在 `onAiEvent` 里按工具名做了白名单，需要补上。
- 不接新扩展点、不开会话持久化时，其余界面与行为不变。

---

## [1.4.0-beta.2] - 2026-12-16

> 主题：v1.4.0 正式版预告页。**npm 包里的组件与 API 与 1.4.0-beta.1 相同**，升级不需要改代码。发布在 npm 的 `beta` 标签，`latest` 仍为 1.3.3。

### Added · 演示站
- **v1.4.0 预告页 `v1-4-preview.html`**（活动主题色 Nebula）：介绍 AI 能力开放，含可交互的 MCP 演示（重启服务、能力没有开放、参数写错三个场景：检索 → 说明 → 生成计划 → 确认后执行 → 查看运行，右侧同步显示 CMASTER 每一步的检查）。页面顶部写明正式版尚未发布，演示标「模拟数据」、不连接任何服务；已在 beta 提供的管理界面链接到管理页演示。
- 首页的版本菜单新增「v1.4.0 预告（beta）」。

### Changed · 规则
- `CLAUDE.md` 规则 12 与 `design/guidelines/marketing.md` 新增 beta 预告页例外及其条件；`src/styles/releasePages.test.ts` 检查预告页写明未发布、演示标模拟数据、未发布部分不写日期。

### 服务端进展（不在 npm 包内）
- CMASTER MCP 服务（`services/cmaster-mcp`）：计划与幂等移入 MCP 服务，治理服务改为 Conductor 原生运行接口与 `X-User-Info`；治理服务与认证服务配合改造说明同步更新（#112）。

---

## [1.4.0-beta.1] - 2026-12-13

> 主题：补齐 beta.0 发布前检查时发现、设计里有而界面没做的三项：能力的副作用与回滚、急停、管理员查看授权明细；另加能力开放的埋点。发布在 npm 的 `beta` 标签。实施计划与编号见 `docs/v1.4.0-beta.1-release-plan.md`，宿主接法见 `docs/integration-guide.md` 4.8。

### Added · 契约（批次 1，均为可选字段与可选方法）
- **C5 副作用声明 `CapabilitySideEffects`**：内容为读 / 写 / 删除、是否可逆、回滚能力 ID、说明。`CapabilityExposureDraft`、`CapabilityExposure`、`OpenListEntry` 都新增可选的 `sideEffects`。
- **C6 急停**：`CapabilityExposureProvider` 新增 `listKillSwitches` / `activateKillSwitch` / `releaseKillSwitch`。`KillSwitchTarget` 覆盖四个粒度：
  - 全局，可选是否保留只读；
  - 客户端；
  - 能力，可选是否终止运行中的实例；
  - 用户。
- **C7 授权明细**：`AgentGrantProvider` 新增 `listGrants`（结果带授权人，类型 `AdminAgentGrant`）与 `revokeGrantAsAdmin`。
- **C8 模拟实现**：两个模拟实现共用授权数据（`createMockGrantState`）。急停的客户端、用户粒度会同步改动授权；删除且不可逆的能力判为 L3。
- 新增契约兼容测试：只实现 beta.0 方法的 provider 仍满足契约。

### Added · 界面（批次 2、3）
- **U5 登记面板「副作用与回滚」**：选择只读 / 会修改 / 会删除；修改或删除时选择是否可逆，可逆时可选回滚能力，并可补充说明。删除且不可逆时提示「将判为 L3」并禁止提交。
- **U6 开放清单「副作用」列**：显示只读 / 会修改 · 可逆 / 会删除 · 不可逆，不可逆用警告色；没声明的显示「未声明」。
- **U7「全部客户端」授权明细**：展开客户端可以看到授权人、范围、最近使用、到期；管理员撤销需填原因。新增「按用户查找授权」。
- **U8 急停面板 `McpKillSwitchPanel`**：独立组件，包括：
  - 当前状态（正常 / 生效中，含原因与生效结果）、四个粒度的启用、解除（需原因）、历史记录；
  - 全局急停默认保留只读查询，需输入「停止」确认；
  - 能力急停默认不终止运行中的实例；
  - 已在急停中的对象不能重复启用；
  - 非管理员只读。
- **U9 行内急停**：开放清单每行加急停入口，已急停的标「已急停」。`AgentGrantManager` 新增可选属性 `capabilities`：传入时，「全部客户端」用「急停」代替「停用客户端」。
- **U10 IDE 内提示**：全局急停或当前能力被急停时，登记面板显示提示。
- 演示站 `admin.html` 新增「MCP 急停」页签。

### Added · 埋点（批次 4）
- **T1 新增事件**：`capability_submitted`、`capability_withdrawn`、`open_list_changed`（`fieldCount`）、`kill_switch_changed`（`action`、`scope`）。只带动作、粒度与字段数，不带原因、能力名或对象 ID。
- 三个管理组件新增可选属性 `telemetry`，事件的 `ide` 记为新增取值 `admin`。

### Fixed
- 全局急停在确认框里按回车完成后，同一次按键不再重新打开对话框（焦点回到打开按钮时会被再次点击）。

### 兼容性
- 契约只新增可选字段与可选方法，beta.0 的宿主实现不改也能编译、能运行；宿主没实现新方法时，对应入口不出现。
- **`IdeEvent.ide` 新增取值 `admin`**：只有给管理组件传了 `telemetry` 才会出现。如果你的 `TelemetrySink` 按 `ide` 做了穷举判断，需要补上这个取值。

---

## [1.4.0-beta.0] - 2026-12-11

> 主题：v1.4.0「AI 能力开放」的 SDK 侧预览版，发布在 npm 的 `beta` 标签（`latest` 仍为 1.3.3）。SDK 只交付契约、界面与演示站的模拟实现，不依赖服务端进度。设计见 `docs/design/v1.4.0-MCP能力开放与权限管控设计.md`，实施计划与编号见 `docs/v1.4.0-beta-release-plan.md`，宿主接法见 `docs/integration-guide.md` 4.8。

### Added · 扩展点契约（批次 1）
- **C1 两个新扩展点**：`IdeProviders` 新增 `capabilities`（`CapabilityExposureProvider`：能力登记、开放清单与修改记录、当前用户是否为管理员）和 `agentGrants`（`AgentGrantProvider`：我的授权、撤销、调用记录；管理员查看与停用客户端）。两者与已有扩展点一样逐字段按层解析。类型从包入口导出。
- **C2 操作用户字段 `_cmaster`（v1）**：新增 `src/cmaster/`，治理服务启动运行时把操作用户写入流程输入的保留字段 `_cmaster`。导出的工具函数：
  - `readCmasterContext` / `parseCmasterContext`：格式不对返回 `null`，不抛错；
  - `stripReservedInput`；
  - `describeCaller`：生成「张三 · 通过 opencode」「运维数字人 代 张三」；
  - `resolveRunCaller`；
  - `analyzeCmasterUsage`：静态检查是否读取操作用户、是否误声明为输入参数、哪些子流程没传、条件判断里是否用了未核实的信息。
- **C3 调用链来源**：运行视图优先读 `WorkflowInstance.input._cmaster`；宿主剥掉 `input` 时，可以填新增的可选字段 `WorkflowInstance.delegation`。
- **C4 模拟实现**：演示站的 `createMockProviders()` 补齐两个新扩展点。

### Added · `_cmaster` 编辑支持（批次 2）
- **X1**：流程把 `_cmaster` 声明为输入参数（`inputParameters` / `inputTemplate` / `inputSchema`）时校验报错。
- **X2**：运行对话框与 AI 运行卡片不显示 `_cmaster`，传给 `onTriggerExecution` 的输入里去掉它；JSON 模式手填时提示。
- **X3**：专业模式补全、任务面板快捷片段、业务模式数据胶囊新增「操作用户」字段；平台自报的字段标「未核实」，数据胶囊不提供。
- **X4**：读取了 `_cmaster` 的流程里，子流程没传时警告，体检面板新增「传入 `_cmaster`」快速修复（`ValidationItem` 新增可选字段 `fix`）；条件判断里用了 `_cmaster.untrusted` 时警告。
- **X5**：沙箱在流程读取 `_cmaster` 时注入模拟操作用户（`simulated: true`），手填的值一律替换。沙箱配置新增「模拟操作用户」，可以换人、模拟经智能体或团队数字人调用；默认取 `OnboardingProvider` 的当前用户。`StepFlowEditor` 新增可选属性 `sandboxCaller`。
- **X6**：AI 系统提示说明 `_cmaster` 的读法与限制。AI 规范化、接口导入、沙箱默认输入不再把 `_cmaster` 当成普通入参。

### Added · 界面（批次 3）
- **U1「登记为 AI 能力」**：接了 `capabilities` 时出现在工具栏，组件 `CapabilityExposurePanel`。面板包括：
  - 风险级别与依据；
  - 开放条件，以服务端对已发布版本的分析为准，另列当前画布的检查；
  - 给模型看的说明、输出披露、是否允许团队数字人调用；
  - 提交评审、撤回（撤回需填原因）。
- **U2 开放清单管理 `CapabilityOpenListManager`**：独立组件。管理员可以设置经 MCP 开放、团队数字人、客户端类型、风险级别（只能调高）、每分钟配额。保存必须填原因，修改记录用中文写出前后差异；非管理员只读。
- **U3 智能体授权管理 `AgentGrantManager`**：独立组件。
  - 我的授权：DCR 客户端标「名称未核实」，团队数字人标「以你的名义」；显示授权范围与到期时间、调用记录，可以撤销。
  - 全部客户端（管理员）：可以停用客户端，需填原因。
- **U4 运行视图调用链 `RunCallerChip`**：专业模式状态栏与业务模式运行故事显示调用链；流程被 `TERMINATE` 结束（如权限检查不通过）时显示流程级失败原因。
- 演示站新增 `admin.html`，演示两个管理组件，可以切换主题与管理员身份。

### Fixed
- 运行状态栏放不下时换行，不再溢出画布、压住缩放按钮。

### 兼容性
- 不接新扩展点时界面与行为不变。唯一对所有流程生效的变化：`_cmaster` 成为保留名称，流程不能再把它声明为输入参数，运行对话框会去掉手填的 `_cmaster`。

---

## [1.3.3] - 2026-11-30

> 主题：批次 0 补审与 1.3.2 遗留问题，校验与默认值对齐 Conductor OSS v3.21.20。编号与验收见 `docs/v1.3.3-release-plan.md`。

### Fixed · 批次 1（P1：会改错数据或泄露凭据）
- **A20 AI 修改并行分支时同步 joinOn**：`patch_workflow` 在分支末尾加任务、删掉分支末尾任务、或新增分支后，JOIN 的 `joinOn` 按专业编辑器与业务模式的同一规则同步。原来等待的分支跟随新的末尾，原来不等待的分支仍然不等待。`add_fork_branch` 必须带上新分支的第一个任务（`task`），不再插入没有任务定义的 `SIMPLE` 占位。语义检查新增警告：JOIN 等待了某条分支里的任务，却没等它的末尾任务。
- **A21 改动预览如实列出流程属性的变化**：`computeDiff` 比较 `tasks` 以外的全部流程级字段，新增 `changedProps`。AI 改了 `timeoutPolicy`、`inputTemplate`、`inputSchema`、`variables` 等属性时，预览卡片会写出改了哪些字段，不再显示「无实质性变更」。`applyPartialProposal` 使用同一份字段列表。
- **E28 任务面板的 AI 填充建议只作用于生成它的任务**：切换任务时清空建议，并丢弃还没返回的结果。原来在任务 A 生成的建议可以应用到任务 B，把 B 的入参整体覆盖。
- **R24 文本请求体里的凭据不再写进流程定义**：Postman 的 raw 请求体（表单格式、XML、不是合法 JSON 的文本）和 curl 的非表单文本请求体，按敏感字段名把 `"key": "value"`、`<key>value</key>`、`key=value` 的值替换为 `${workflow.input.xxx}` 占位。非表单文本一律提示导入后检查。新增共用函数 `maskTextBodySecrets`。

### Fixed · 批次 2（校验与默认值对齐 Conductor OSS v3.21.20）
- **目标引擎可配置**：新增 `src/utils/conductorTarget.ts`。校验器、沙箱、AI 规范化与提示词都按同一份目标引擎配置判断，默认 Conductor OSS 3.21：求值器只有 `javascript` / `python` / `value-param`，脚本按 ES5.1 执行。服务端开启 `CONDUCTOR_NASHORN_ES6_ENABLED` 后，宿主调用 `setConductorTarget({ scriptEcmaVersion: 2015 })` 即可，不用等 SDK 发版；Nashorn 不支持的 ES6 语法可以写进 `unsupportedScriptSyntax`。用法见 `INTEGRATION.md`「目标 Conductor 引擎」。
- **E29 不再默认用 graaljs**：新建的 INLINE 默认为 `javascript`；面板的求值器选项按目标引擎列出，没填时显示「未设置」，当前值不在可选项中时显示「当前值，不可用」。INLINE / SWITCH 用了未注册的求值器时报错。AI 规范化把 `graaljs` 迁移为 `javascript`。沙箱遇到 `graaljs` 判为失败（原来当作 JS 跑通）；`python` 脚本标为未执行。
- **E30 脚本按 ES5.1 检查**：新增 `checkConductorScript`（基于 `acorn`）。SWITCH 的 javascript 表达式、DECISION 的 `caseExpression`、INLINE、LAMBDA、`loopCondition` 里用了 `const` / `let`、箭头函数、模板字符串等写法时，校验器报错并给出行列位置；顶层 `return`、SWITCH / 循环条件里的 `${...}` 也单独说明怎么改。沙箱同样判为失败，不再用浏览器的现代 JS 跑通后显示成功。AI 提示词按目标引擎写明脚本版本。
- **E31 TERMINATE**：缺少 `terminationStatus` 恢复为错误（1.3.2 的 E24 误降为警告，Conductor 会拒绝保存）；新增「终止任务不能设为可选」。
- **E32 DO_WHILE**：`loopCondition` 必填（`items` 列表迭代是 Orkes 的功能，OSS 不支持），`loopOver` 不能为空。面板去掉「列表迭代」模式，旧定义里有 `items` 时提示并提供删除。`keepLastN` 改写到 `inputParameters.keepLastN`（Conductor 从这里读取），写在任务顶层时给警告。
- **E33 FORK_JOIN_DYNAMIC**：按服务端规则要求 `dynamicForkTasksParam` + `dynamicForkTasksInputParamName`，或只用旧字段 `dynamicForkJoinTasksParam`，两种写法不能混用。只填 `forkTaskName` / `forkTaskWorkflow` 的简单模式，面板提示并提供「补上这两个参数」。
- **E34 其他规则**：`schemaVersion` 只能是 2；INLINE 缺少 `evaluatorType` 由警告改为错误（沙箱也判失败）；DECISION 缺少 `caseValueParam` / `caseExpression`、FORK_JOIN 的 `forkTasks` 为空数组时报错；WAIT 的 `duration` / `until` 按 Conductor 支持的格式检查（`${...}` 跳过）。`ownerEmail` 不进校验结果：由治理服务在保存时补充，只在流程设置里提示。
- 校验规则的 `custom` 检查可以直接返回错误文案（用于带行列位置的脚本错误）。

### Fixed · 批次 3（界面与实际不符、体验问题）
- **A22 重复引用名**：AI 用 `add_task` / `add_fork_branch` 加了与现有任务（含嵌套分支里的）同名的引用名时，作为未生效操作退回，让模型换名重试，不再生成方案。校验器遇到重复引用名时只报重复，不再附带由同名任务引起的「检测到环路」误报（Conductor 的任务是一棵树，同名任务就是重复引用名）。
- **A23 拦截记录事后可查**：「已拒绝调用 …」等警告随助手消息保存，消息下方折叠显示「本轮有 N 条拦截记录」（警告色 + 图标 + 中文）。原来时间线只在生成过程中显示，本轮结束后就看不到了。
- **A24 发给模型的上下文打码**：新增 `services/ai/redact.ts`。系统提示词里的画布 JSON、选中任务、待确认方案，`get_workflow_state`，以及任务面板的 AI 填充和参数提示，发给模型前都会把手写的凭据替换为「[已隐藏]」：判断依据是敏感字段名（与接口导入同一套规则）、`Bearer` / `Basic` 这类值，以及文本里的 `password=…`。`${...}` 引用不受影响。模型写回的方案、草稿和 AI 填充结果，会按任务引用名与字段路径还原成原值，再重算 diff；还原不了的位置记为方案的校验错误，提醒采纳后重新填写。
- **B23 试跑结果过期**：业务模式试跑后再修改流程，卡片上的试跑徽标改为「试跑结果已过期」（灰色 + 图标 + 中文），工具栏提示重新试跑，不再显示旧的成功 / 失败。
- **B24 并行组汇聚提示如实反映 joinOn**：JOIN 只等待部分泳道时，写出「等待 X / N 条泳道」，并点名不被完整等待的泳道；对应泳道标「不等待」或「部分等待」，与画布的虚线一致。新增 `stepmodel/joinStatus.ts`。

### Fixed · 批次 4（质量与收尾）
- **Q1 跨浏览器验证沙箱**：Playwright 新增 Firefox、WebKit 两个项目，运行脚本沙箱用例（正常求值；`import()` / `FontFace` / `fetch` 发不出请求；脚本不能篡改后续结果；死循环被终止；默认求值器端到端；宿主 CSP 不允许沙箱时如实报「未执行」），三个浏览器全部通过。截图基线仍只按 Chromium 维护。
- **Q2 `@types/node`**：新增开发依赖 `@types/node@22`，类型检查不再排除 `transport.test.ts`。
- **Q3 TS/TSX 纳入 lint**：新增开发依赖 `typescript-eslint`，ESLint 开始检查 TS/TSX（规则为警告级别）。`npm run lint` 设 `--max-warnings=764`，存量只能减少不能增加。顺带修掉无效的 eslint-disable 注释与 `prefer-const`。两处原生 `alert` 改为界面内提示：加载示例运行数据失败显示在执行状态栏，发布模板失败显示在提取面板里。
- **D1 版本与文档**：版本 1.3.3；`ROADMAP.md`、`docs/roadmap.md` 补 1.3.3 条目，1.3.2 标为已发布；`docs/v1.3.2-release-plan.md` 的批次 0 指向本版。

### Changed
- 新增运行时依赖 `acorn`（ES5 / ES2015 语法解析），库构建产物增加约 160 KB（未压缩）。`package-lock.json` 同时清掉了 1.0.0 移除 mermaid 后残留的条目。

---

## [1.3.2] - 2026-10-29

> 主题：v1.4.0 之前的补丁版 —— 修数据丢失与越权（P0），让沙箱、校验器、业务模式往返与运行视图如实反映 Conductor 的行为，界面不再"说谎"。不改公开接口（只新增可选属性）。审计结果、编号与验收见 `docs/v1.3.2-release-plan.md`。

### Fixed · P0 数据丢失与越权
- **R19 执行验证不再覆盖本地修改**：运行态轮询拿到的实例定义只用于渲染运行视图（`runWorkflowDef`），编辑中的定义暂存（`editWorkflowDefStash`），离开运行态原样换回，不进撤销历史，也不触发 `onWorkflowChange`。运行态下 ⌘S、`ref.save()`、`ref.getWorkflowDef()` 与 AI 草稿都取编辑中的定义。
- **R19 未保存提示**：画布与已保存版本不同时，执行验证面板（WorkflowIDE）与 AI 运行卡片（AiWorkflowIDE）提示「将运行已保存的版本」（警告色 + 图标 + 中文，共用组件 `UnsavedRunNotice`）。
- **R20 剪贴板不落盘**：复制的任务只放内存，不再写 localStorage；偏好持久化版本 v1 → v2，迁移时删除旧 `copiedTask`，加载时清除 `conductor-clipboard` 残留键。
- **B21 业务模式往返保留 joinOn**：编译以原 JOIN 的 `joinOn` 为准，只同步受泳道增删 / 末尾任务变化影响的项；`syncForkJoinOn` 按内容对应新旧分支，删除中间分支时后面的分支不再错位。
- **A17 工具调用白名单**：AI 执行工具前按当前模式与权限校验，列表外的调用返回失败结果并记时间线警告；模式每步重新读取，会话中途进入运行态后编辑工具与兜底自动提交立即失效。

### Fixed · 沙箱执行引擎
- **S10 脚本隔离**：沙箱脚本改在隐藏的 sandbox iframe（不透明源，CSP `default-src 'none'`）里、每次求值新建的 Worker 中运行。`import()`、`FontFace`、`fetch` 等都发不出请求；脚本不能接管消息伪造后续脚本的结果，也读不到它们的入参。页面不能承载沙箱时仍标为「未执行」并说明原因。
- **S11 可选任务**：`optional: true` 的任务失败或超时记为「带错完成」（`COMPLETED_WITH_ERRORS`），流程继续。
- **S12 TERMINATE**：实例状态取 `terminationStatus`（COMPLETED / FAILED / TERMINATED），流程输出取 `workflowOutput`，原因取 `terminationReason`；TERMINATE 任务本身记为成功。`terminationStatus` 写错时任务失败并列出可选值。
- **S13 入参**：默认模拟入参按 `inputSchema` 的类型、示例与 `inputTemplate` 的默认值生成（数字给数字）；执行前用 `inputTemplate` 补齐没给的入参，`variables` 取定义里的初值。
- **S14 配置台快速路由**：按引擎同一规则识别 SWITCH 判断依据（value-param 读 `inputParameters[expression]`，javascript 只能强制分支）。
- **S15 循环条件**：`$` 包含本轮执行过的全部子任务输出（含嵌套在 SWITCH / FORK 里的），没走的分支不计入。
- **S16 只改耗时**：配置台只设耗时时，INLINE / JQ 等仍真实执行，只调整耗时。

### Fixed · 编辑器与校验器
- **E24** TERMINATE 没填 `terminationStatus` 只给警告（原来 `enum` 规则把空值也判为错误）；填错才报错。
- **E25** SWITCH 只写了 `caseValueParam` / `caseExpression`（DECISION 的字段）时由警告升级为错误，提示给出改法；有 `expression` 没有 `evaluatorType` 时报错。Conductor 的 SWITCH 只读 `evaluatorType` + `expression`，旧写法保存会被拒。AI 规范化自动把旧写法迁移为 `value-param` / `javascript` + `expression`；自然语言向导生成的 SWITCH 也改用规范写法。
- **E26** 新增规则：KAFKA_PUBLISH 的 `kafka_request.topic` 与 `bootStrapServers` 必填；EVENT 的 `sink` 必填；WAIT 不能同时配置 `duration` 与 `until`；INLINE 只认 `expression`，写在 `scriptExpression` 里会提示移过去。业务模式「发送运维通知」动作、内置模板与示例流程补上 `sink`（示例的 KAFKA 改为 `kafka_request` 结构）；AI 规范化补 EVENT 的 `sink`、迁移 INLINE 的脚本字段。

### Fixed · 业务模式
- **B22** 往返不再给没有 `description` / `version` / `schemaVersion` 的定义补出 `"description": ""`、`"version": 1` 等字段；已有字段与键序原样保留。

### Fixed · 运行视图、执行验证、模板中心与 SDK 接入
- **R21 受控用法**：宿主用 `onWorkflowChange` 回写 `workflowDef` 时，内容与画布相同就不再重新加载：不重新布局、不触发 fitView、不清撤销历史，也不把未保存的修改记成已保存。只有换了流程（流程名变了）才清撤销历史。`INTEGRATION.md` 补「受控与非受控用法」。
- **R22** 执行验证面板里必填的数字 / 布尔参数留空时不再被转成 `0` / `false` 发出去；与 AI 运行卡片共用同一套转换，非法数字也会提示。
- **R23** 模板中心选模板时，画布上已有流程会先确认替换哪个流程，替换后可以撤销。
- 导出 JSON、复制 DSL 取编辑中的定义，运行态下不再导出实例定义。

### Fixed · AI 能力
- **A18 发送前先检查配置**：没配 API Key（也没接 transport）时只提示配置问题，不再先清掉上一次暂停的会话断点。有可续跑的断点时，新消息先不发，断点卡片里问「继续上次（把这条作为补充要求）」「放弃断点并发送」还是「暂不发送」，不再静默丢弃断点。
- **A19 失败重试**：重试分开保存展示文本与模型文本。「执行方案」等带整段计划文本的消息失败后重试，时间线里显示的仍是用户原话，模型收到的仍是完整文本。

### Fixed · 界面不说谎与设计规则
- **U1** 模板「试跑演示」按真实状态显示图标 + 中文状态 + 对应颜色，失败时写出失败任务与原因，不再一律「试跑通过」。
- **U2** 模板中心「全部场景」显示实际模板数。
- **U3** 任务列表的模拟状态徽标改为图标 + 中文 + 颜色（共用 `statusMeta`），不再显示英文状态。
- **U4** 标题徽标改为「本地试运行」；启动按钮改为主按钮（品牌色填充，文字 `--color-on-accent`，橙色主题即 `--cm-on-brand`）。失败 / 超时选项说明可选任务会带错完成继续。
- **U5** 没接 `onTriggerExecution` 时不显示「执行验证」；「复制 DSL」复制后提示结果，失败时说明原因并建议改用导出。共用 Toast 改为表面色底 + 状态图标 + 正文色文字，深浅两套主题都清晰。
- **U6** 工具栏、执行验证面板、ActionBar、执行分析 / 任务面板与 AI 改动卡片里手画的 `<svg>` 图标换成 lucide 图标（stroke 1.75）。`designRules.test.ts` 新增检查：UI `.tsx` 文件出现内联 `<svg>` 即失败，Logo 与 Mermaid 图渲染列为例外。

### Docs
- **D1** `docs/v1.3.1-release-plan.md` 标为已发布；`ROADMAP.md` 补 1.3.1、1.3.2 条目；`docs/roadmap.md` 按实际发布节奏更新 1.4.0、1.5.0 目标日期；`docs/v1.3.2-release-plan.md` 补完成情况。

### Added
- `onSave` 可以返回 Promise：resolve 后才把定义记为已保存的版本，reject 时继续提示未保存。同步返回保持原语义。
- `workflowDefSaved` 属性（WorkflowIDE / AiWorkflowIDE，默认 `true`）：传入本地文件、草稿等还没保存的定义时设为 `false`。
- `ref.markSaved(def?)`（WorkflowIDE / AiWorkflowIDE）：宿主用其它方式加载或确认保存了服务端定义后调用。AiWorkflowIDE 的 `ref.setWorkflow` 与新建空白流程会清空旧流程的保存基线。

---

## [1.3.1] - 2026-10-25

> 主题：功能补全与体验修复 —— 浏览器沙箱真实执行 INLINE / JQ / SWITCH / DO_WHILE 等无外部依赖的任务；专业编辑器、业务模式与 AI 生成的 JSON 符合 Conductor 规范；运行视图如实反映执行状态。另含 CMASTER 设计系统落地（见下方「设计系统」部分）。审计结果与修复范围见 `docs/v1.3.1-release-plan.md`。

### Fixed · 沙箱
- **沙箱真实执行无外部依赖的任务**（S1–S8）：新增 `executeLocalSandboxDryRunAsync(def, options)`，IDE 的沙箱试运行、业务模式试跑、模板中心与模板向导都改用它。按 Conductor 语义真实执行：`INLINE` / `LAMBDA`（JavaScript，`$` 为解析后的入参，输出 `{ result }`，抛错则任务失败）；`JSON_JQ_TRANSFORM`（内置 jq 子集：路径、迭代、管道、构造、算术比较、`//`、`if`、`as $x`、`reduce`、字符串插值与常用函数，输出 `{ result, resultList }`；不支持的语法直接报错说明，不再只认 `.path`）；`SWITCH`（`value-param` 取 `expression` 指向的入参，`javascript` / `graaljs` 执行表达式，没有匹配的分支走 `defaultCase`，原来会走第一个分支）；`DECISION`（`caseValueParam` / `caseExpression`）；`DO_WHILE`（每轮后执行 `loopCondition`，`$` 含 `<循环ref>.iteration` 与各子任务输出，"最大轮次"改为安全上限，默认 20，到上限条件仍为真则停止并标为部分完成）；`FORK_JOIN_DYNAMIC`（按 `dynamicForkTasksParam` / `dynamicForkTasksInputParamName` 或 `forkTaskName` + `forkTaskInputs` 生成并行任务，`JOIN` 汇总其输出）；`TERMINATE`、`SET_VARIABLE`、`WAIT`、`NOOP`。HTTP、SIMPLE、HUMAN、EVENT、SUB_WORKFLOW、DYNAMIC 等调用外部系统的任务仍返回模拟数据（可在配置台覆盖）。
- **脚本隔离**：脚本在专用 Web Worker 中运行，移除了 `fetch`、`XMLHttpRequest`、`WebSocket`、`importScripts`、`indexedDB` 等网络与存储接口；单个脚本默认 2 秒超时（`scriptTimeoutMs`），死循环会被终止并使任务失败，不会卡住页面。页面 CSP 不允许 blob: Worker 时，脚本标为未执行并说明原因。宿主可通过 `scriptEvaluator` 注入自己的执行器。
- **引用解析**：`${...}` 支持数组下标（`${a.output.items[0].id}`）与 `${<ref>.input.x}`；取不到值的引用记入任务的 `sandboxWarnings`。默认模拟入参只包含声明的入参与流程实际引用的字段（S9）。
- **结果可区分**：`TaskInstance` 新增可选字段 `sandboxExecution`（`executed` / `mocked` / `not_executed`）与 `sandboxWarnings`，`WorkflowInstance` 新增 `isSandbox`。运行视图工具栏显示"沙箱试运行 · 模拟数据"，任务详情显示"真实执行 / 模拟数据 / 未执行"与提示；沙箱实例不再显示宿主的终止、重试、重启、跳过、从此重跑与 AI 修复动作（R10）。
- 沙箱结果经 `setMode('run')` 进入运行态，画布重新解析，不再残留"+"占位节点（R11）。空流程点击试运行提示"先添加步骤"，不再上报埋点；执行出错时弹出提示（R13）。`store.runLocalSandboxDryRun` 改为返回 `Promise<void>`，运行中按钮显示"试运行中"并禁用。
- 兼容：同步接口 `executeLocalSandboxDryRun` 保留，但不再伪造脚本结果——`INLINE` 标为已跳过（`not_executed`），`javascript` 条件走默认分支并给出提示，`DO_WHILE` 按 `maxLoopIterations`（默认 2）运行。新增导出 `executeLocalSandboxDryRunAsync`、`SandboxAsyncOptions`、`runJq`、`JqError`、`createWorkerScriptEvaluator` 及相关类型。`TERMINATE` 的 `terminationStatus: COMPLETED` 现在让工作流以 `COMPLETED` 结束（与 Conductor 一致）。

### Fixed · 运行视图与 1.3.0 收尾
- **R1** 真实运行或加载示例后执行状态栏不再崩溃（hook 移到提前 return 之前）。
- **R2** 执行轮询可取消：卸载、再次发起、回到编辑态时停止；请求出错或返回空连续 5 次后停止，并在状态栏说明原因与处理方式；不再把正在编辑的用户拉回运行态。新增 `src/utils/executionPoller.ts`。
- **R3 / R5** 循环轮次只作用于节点所在的循环，同一轮内取最后一次尝试；`ref__N` 只登记到所属任务一次，迭代与重试分开计算（`StepInfo` 新增 `iterationCount`，`retryCount` 只表示重试）。新增 `src/utils/executionImport.ts`。
- **R4** 切换节点时清空上一个任务选中的尝试；详情面板只显示属于当前任务的尝试。
- **R6** curl 组合短参数（`-sX POST`、`-sH '…'`、`-sXPOST`）按字母拆分，token 不会再被当成 URL；补充更多带值参数（如 `--cookie-jar`、`-c`），`--oauth2-bearer` 生成 Authorization 占位。
- **R7** 请求体任意层级的敏感字段（如 `credentials.password`）都替换为 `${workflow.input.…}` 占位。
- **R8** 「新建流程」会替换画布上已有流程时先确认，替换可以撤销（只有空画布才清空撤销历史）。
- **R9** 循环里的动态并行按迭代后缀配对 fork / join，能看到每轮的子任务（画布显示最后一轮，`fork__N` 键保存各轮）。
- **R12** 上线进度轮询到「已同步到生产」或「已驳回」才停止（`isTerminalPromotionState('APPROVED')` 现在返回 `false`）；已提交的申请按流程名称与版本保存在控制器里，重新打开面板接着轮询，不会重复提交。`PromotionPanel` 新增可选 `resumeRequest` / `onRequestChange`。
- **R14** 敏感名单补充 access key、signature、subscription key（`Ocp-Apim-Subscription-Key`）、credential、session（只匹配以 session / session_id / session_token / session_key 结尾的名称）；OpenAPI 敏感参数不再用 example 或字面默认值。
- **R15** 启用自助接入时，保存前按命名规范检查流程名称，不合规时在工具栏下方给出可关闭的提示，不阻断保存。
- **R16** 接口导入：只有全部接口都能显示时才默认全选；全选只作用于显示的行；超出显示上限时提示「另有 N 个未显示，请用搜索缩小范围」。
- **R17** 「提取为模板」文案改为只在本页可用；`TemplateStore` 新增 `getVersion()` / `subscribe()`，模板中心在注册新模板后立即刷新；沙箱试运行的结果不再显示「提取为模板」。
- **R18 / B11** 新增共用状态映射 `src/utils/statusMeta.ts`（覆盖全部 Conductor 任务与工作流状态：颜色 token + 图标 + 中文词），用于节点角标、执行状态栏、任务详情、执行分析、瀑布图与运行故事线；故事线不再把运行中、已超时、已跳过、已终止写成「执行完成」。
- **B12** 运行故事线的描述按真实输出生成，缺数据时不写（不再出现固定的「系统运行平稳」「已完成审核批准」、默认 CPU 20%、默认审批人等）。新增 `src/utils/runStory.ts`。
- **B13** 故事线错误卡片的按钮：「查看上游」跳到上一步（需 `onInspectStep`），其他动作交给新的可选 `onErrorAction`；没有处理方时不显示按钮。
- OpenAPI 声明多个 servers 时提示用了哪一个及其他地址；operationId 已带方法前缀时不再重复（`get_item` 不再变成 `get_get_item`；导入生成的动作 id 随之变化）。
- 自助接入向导生成的骨架流程写入 `ownerEmail`（取 `OnboardingContext.user.email`，新增可选字段）；经向导选模板时保留该邮箱。
- 同一页面同时挂载 WorkflowIDE 与 AiWorkflowIDE 时，`sandbox_run` / `step_added` 只上报一次（只通知最近订阅的实例）。
- 专业模式「模拟运行」改名「流转预览」，播放结束后清除高亮；模板向导的沙箱结果提示改为「沙箱试运行结束」并显示中文状态。

---

### Fixed · 业务模式
- **B1 / B19 条件分支判断依据**：新建分支的"判断取值"可绑定数据胶囊（编译为 `inputParameters[caseParam]`，参数名默认 `caseValue`），并可切换"按数据取值 / 按表达式"；支持 SWITCH（`value-param` 的参数名、`javascript` 的脚本）往返；DECISION 的 `caseValueParam` 与 `caseExpression` 互斥写入；清空输入如实写空，不再回退到旧值。
- **B2 / B3 默认分支**：反编译始终生成默认分支（为空也保留）；没有默认分支时编译为 `[]`，已删除的默认分支步骤不再复活。卡片上默认分支不再提供删除。
- **B4 动态并行**：`FORK_JOIN_DYNAMIC` 作为专业步骤保留并与其 JOIN 配对，往返不再出现重复 JOIN、不再补出 `forkTasks: []`；配对 JOIN 的原始字段（name、description 等）往返保留。
- **B5 原始 WAIT**：只认领带 `_actionId` 或仅有 `duration` 的 WAIT；`until` / 等待信号的 WAIT 保留为专业步骤，不再被改成"等待 10 秒"。
- **B6 任务级配置**：已识别动作编译时以原任务定义为底，`optional / retryCount / timeoutSeconds / startDelay / description` 与 `http_request.headers` 等额外配置往返不丢；原任务名保留；SUB_WORKFLOW 的其它 `subWorkflowParam` 字段保留。
- **B7 名称与描述**：控制流步骤的 name 与 description 分开保存，不再生成合成描述，多次往返不改名；已有工作流的空描述保持为空。普通动作步骤可重命名（写入 `description`），用于区分两个同类步骤。
- **B8 / B9 / 数字字段**：数字字段中的数据胶囊原样保留（不再变成 `null`）；清空数字字段编译为默认值而不是 0（如快照保留天数 0 表示永久保留）；对象 / 数组入参以 JSON 编辑并按对象保存，不再显示和保存成 `[object Object]`。新增 `actions/builtin/coerce.ts`。
- **B10 / 选择器**：取消动作选择器后不再把下一次插入落到上次的分支；嵌套插入的标题显示真实位置（如"分支 VIP · 第 2 步"），选择器与数据胶囊面板支持 Esc 关闭。
- **B14 / B15 数据胶囊**：选择器显示工作流全局入参；控制流之后的步骤可引用其内部（任意层级）步骤的输出，并行组引用 JOIN 的汇聚输出，循环提供已执行轮次，并注明"仅在某分支执行时有值"等取值条件。胶囊改用数据青色。
- **B16 校验与试跑徽标**：字段与卡片显示必填 / 数字 / 判断依据 / 循环条件 / 空泳道问题，并合并工作流校验器按任务给出的问题；试跑徽标按真实状态显示（成功 / 失败 / 已超时 / 已跳过 / 运行中 / 等待中），不再一律"试跑成功"。
- **B17 撤销与删除确认**：卡片视图支持 Ctrl/Cmd+Z 撤销、Ctrl/Cmd+Shift+Z 与 Ctrl/Cmd+Y 重做、Ctrl/Cmd+S 保存（WorkflowIDE 中与画布共用撤销历史；单独使用 `StepFlowEditor` 时用内置历史）；删除步骤、嵌套控制流、分支、泳道统一确认，并说明连带删除的步骤数。`StepFlowEditor` 新增可选属性 `onSave / onUndo / onRedo / validationResults`；`ConfirmDialog` 新增可选 `confirmLabel`，`useConfirm().confirm(message, confirmLabel?)`。
- **B18 嵌套步骤**：分支 / 泳道 / 循环体内的步骤可上移下移、在中间插入、重命名，并显示流程库版本徽标、敏感标记、校验与试跑状态。
- **B19 循环**：新建循环的默认条件改为按自身已执行轮次判断（最多 3 轮），不再引用不存在的变量；去掉无依据的"引擎内置循环熔断保护"说明。
- **B20 人工审批超时**：超时选项编译为任务级 `timeoutSeconds` + `timeoutPolicy: TIME_OUT_WF`，选项文案改为"N 分钟后超时结束流程"。
- **可用性**：步骤头部、分支标签、分支 / 泳道删除、数据胶囊选项改为可键盘操作的按钮；表单 label 与控件关联，错误信息通过 `aria-describedby` 关联；下拉框当前值不在选项中时显示"当前值"而不是假装选中第一项；数字选项按原类型写回；`@` 只用于唤起数据面板，不再写进值里；"定位步骤"可定位到嵌套步骤；按钮文案改为动词开头（"添加分支""删除分支""升级到 vN"）。
- **模板中心**：去掉内置模板与界面中编造的使用次数（含 1000 / 1200 兜底值），仅在模板数据提供时显示。

### Fixed · 专业模式编辑器结构正确性
- **E1–E4 新建任务的字段位置按 Conductor 要求写**：SWITCH 写 `evaluatorType + expression`（评估模式新增 graaljs，导入的 `expression` 在面板正常显示），DECISION 仍用 `caseValueParam`；INLINE 的 `evaluatorType` 写入 `inputParameters`（导入时迁移旧版顶层值）；HTTP 默认值写入 `inputParameters.http_request`，新节点不再报"缺少 uri"；KAFKA_PUBLISH 统一读写 `inputParameters.kafka_request`。新建默认值集中到 `src/utils/taskEditing.ts` 的 `createDefaultTask`。
- **E5 / E6 并行分支**：不再在每次操作时把 JOIN 的 `joinOn` 覆盖成全部分支末尾，只在分支末尾因结构编辑变化时更新对应项，只等待部分分支的设计会保留，画布用"不等待"虚线标出未被等待的分支；新建 FORK_JOIN 的空分支占位改为可点击的 "+"，点击或在占位与 JOIN 之间的连线上点 "+" 都会插入到该分支。
- **E7 / E14 名称校验**：引用名改成重复、含非法字符或保留字（`workflow`、`__` 开头）时，面板显示原因并保留草稿，store 也拒绝提交；分支重命名拒绝已存在的名称与保留字 `default`，添加 / 重命名分支对话框即时提示。`renameDecisionBranch` 现在返回 `boolean`。
- **E8 / E15 粘贴**：选中 FORK 时粘贴到配对 JOIN 之后；粘贴容器任务时子树内的引用（`loopCondition` 中的 `$.ref`、`${兄弟.output}`、`joinOn`）随引用名一起改名，指向外部的引用不变；粘贴 FORK_JOIN / FORK_JOIN_DYNAMIC 自动补上配对 JOIN。
- **E9 撤销**：撤销历史只记录流程数据，⌘Z 不再撤回主题、模式、连线样式、布局方向与锁定状态；同一字段的连续输入合并为一条撤销记录。
- **E10–E13 画布操作**：关闭 ReactFlow 内置的 Backspace 删除（以前只删画布不删定义），键盘删除统一走 `removeNode` 并先确认；关闭手动连线（不会写入定义）；删除或撤销后若选中的任务已不存在则关闭详情面板；删除 JOIN / FORK / 容器任务时确认文案写明会连带删除哪些任务。
- **E16 / E17**：SWITCH 出口连线上的 "+" 插到 SWITCH 之后（同层）而不是分支内部；WAIT 在"等待时长 / 等待到指定时间"之间切换时删除另一个字段。
- **E18 JSON 输入框可以逐字输入**：Headers、Body、子流程入参、启动工作流入参、终止输出、Kafka 消息、变量与通用 inputParameters 改为本地草稿，失焦时解析，格式有误时保留草稿并说明原因。
- **E19 / E20**：超时、重试策略、重试延迟、超时策略写入 `taskDefinition`（读取时兼容旧版顶层值，面板注明会代替已注册的同名任务定义）；`retryCount` 仍写在任务上。FORK_JOIN_DYNAMIC 简化模式字段写入 `inputParameters`（导入时迁移）。
- **E21 校验**：新增"表达式引用了不存在的任务"、"SWITCH 缺少 expression / evaluatorType"、"FORK 后未紧跟 JOIN"、"joinOn 引用不存在的任务"；只写了 `caseValueParam` 的旧 SWITCH 给出警告。修复误报：`TERMINATED` 是合法终止状态，缺省 `version` 不再报错。
- **E22 工作流入参**：设置面板编辑入参后 `inputParameters` 保持为参数名数组；类型、说明、必填、示例写入 `inputSchema`（JSON Schema），默认值写入 `inputTemplate`。`parseWorkflowInputParams(raw, def?)` 新增可选的第二个参数用于读回这些信息，新增 `serializeWorkflowInputParams`。
- **E23 JSON 面板**：非编辑态一律只读；"当前选中节点"应用时整体替换任务对象（新增 store 动作 `replaceTask`），删掉的键会真正删除；节点标签不再列出 `*_dynamic_placeholder`。在 JSON 面板中按 ⌘S 只应用到画布。
- ⌘S 在输入框中也生效；宿主没有提供 `onSave` 时给出提示，而不是没有反应。W-LSP 对 SUB_WORKFLOW 的输出补全改为 `subWorkflowId`，引用名重构同时覆盖 `caseExpression`。

### Fixed · AI
- **A1 方案叠加**：有待确认方案时继续提需求，AI 以该方案为起点修改（差异仍相对画布计算），旧方案里的改动不再丢失。
- **A2 HTTP 错误按失败处理**：401 / 429 / 5xx 等流式错误不再把半成品草稿自动提交为方案；有进展时保存"失败"断点可续跑，否则提供"重试上一条消息"。
- **A3 ⌘K 内联指令**：走与对话面板相同的 AI 配置、权限与方案流程（规范化、校验、子流程版本固定，叠加在待确认方案上）；未配置 AI 时提示如何配置，不再把提示文字当节点名插入画布；不再读取演示用的 localStorage 键。快捷动作仍是可撤销的普通编辑，运行视图下不可用。
- **A4 配置持久化**：localStorage 只保存 provider / baseUrl / model，`transport` 与 endpoint 请求头不再落盘，旧版本存下的 transport 恢复时丢弃；`aiConfig.transport` 变化时整体替换。新增 `aiConfigStorageKey` prop，同页多实例可各用一个键（缺省仍为 `ai-workflow-config`）。AI 设置里清空 Base URL / 模型会回到默认值；提示文案改为"API Key 只保存在当前页面内存中"。
- **A5 子流程引用**：`workflowName` 写法在 replace / patch / 四阶段编排各路径都规范化为 `subWorkflowParam.name`，并固定为流程库当前版本（不再一律 v1）；提示词改为让模型填写 `subWorkflowParam.name`。
- **A6 对话流程图**：Mermaid 解析器（移到 `mermaidParser.ts`）支持带标签的边、圆形 / 平行四边形 / 菱形节点、链式写法、`&` 分组、行尾分号与中文 id；菱形、圆形、平行四边形按形状绘制。`workflowToMermaid` 不再把不同的中文引用名合并成同一个节点。
- **A7 上下文**："执行方案"会把计划步骤一起发给模型；澄清选项连同原问题一起发送。
- **A8 意图分类**：内置快捷指令分类正确（"改成并行"为重构、"生成修复方案"为诊断、"生成摘要报告"为解释）。
- **A9 / A10 智能体循环**：有澄清 / 计划 / 推荐 / 修复卡片等待用户时不再兜底自动提交；自愈只针对方案新引入的校验错误，画布原有错误不再消耗轮次。达到单轮步数上限时说明已暂停并保存可续跑断点（不再显示"收到，已处理。"）；每次发送 / 续跑都有完整步数预算。
- **A11 `patch_workflow`**：找不到目标任务（或父任务类型不支持）的操作返回失败结果并列出原因，不再静默成功或把任务追加到末尾；`add_switch_branch` / `add_fork_branch` 支持嵌套任务。差异计算与层级推断递归进入分支、并行与循环；本地流程库检索按空格拆分关键词、按命中数排序。
- **A12 推荐流程"直接使用"**：新增工具 `load_library_workflow`（打开流程库完整定义，或以子流程步骤引用），推荐卡片的"直接使用"直接生成待确认方案。
- **A13 修复动作**：每个修复动作只看自己的执行回调；不可执行时按钮禁用并说明原因，不再上报 `repair:executed` 或轮询；`modify_def` 切到编辑模式并让 AI 生成修改方案。
- **A14 任务详情的 AI 辅助**：在 AiWorkflowIDE 中使用对话面板的 AI 配置（支持 endpoint / custom 传输）；只把真正的上游任务交给 AI；未接入 AI 时的建议标注为"示例"；错误在面板内提示，不再弹 `alert()`。
- **A15 流程库插入**：有待确认方案时先询问"追加到待确认方案"还是"放弃方案并插入画布"。
- **A16 旧版 AI 对话（WorkflowIDE）**：`aiService` 改走 protocolAdapter，支持 Anthropic、endpoint 与 custom 传输；错误给出可操作的中文说明；演示模式的示例只在空白画布上可应用，不会替换已有流程。
- **错误提示**：保留 HTTP 状态码并识别 Anthropic `invalid x-api-key`、DeepSeek `Authentication Fails`、模型不存在、余额 / 额度不足、模型不支持 temperature、Base URL 404 与浏览器跨域（CORS）失败；直连模式的 401 提示检查自己的 API Key，代理模式才提示联系管理员。o 系列 / gpt-5 模型不再发送 temperature。
- **其他**：停止生成时保留已输出的文字；"清空对话"不再让暂停的断点卡片回来；刷新后恢复的"运行中"断点显示恢复卡片；`ask_clarification` 不再要求 emoji 图标；编辑模式不再提供 `propose_repair`；运行卡片按声明类型发送数字 / 布尔 / JSON 输入并逐项提示格式错误。

### 设计系统

> 主题：CMASTER 设计系统落地的第一步 —— 设计规范进仓库，并让人和 AI 都按同一套规则产出、被同一套检查把关。规范入口见 `design/README.md`。

#### Added
- **CMASTER 设计 tokens 编译**：`design/tokens.json` 为唯一来源，`npm run tokens:build` 生成 `src/styles/cmaster-tokens.css`（`--cm-*` 变量，`data-mode="dark" | "light"` 双主题）与 `src/styles/cmasterTokens.ts`（含 5 套活动主题色）；`npm run tokens:check` 进 CI，生成物过期即失败。新增单测 `cmasterTokens.test.ts`：两个主题下文字与地色对比度 ≥ 4.5:1、状态色与焦点环 ≥ 3:1、橙底文字与活动主题按钮文字 ≥ 4.5:1、标志橙在所有主题不变。
- **AI 协作约定**：根目录 `CLAUDE.md`（硬规则与完成前检查）、`AGENTS.md`、项目 skill `.claude/skills/cmaster-design`（按任务类型指向规范与黄金示例，含交付前检查清单）；`design/` 收录品牌手册、IDE 布局、文档站、宣传页、海报与社媒规范，24 个组件规范、参考样式 `reference/components.css`、9 个黄金示例与 Logo。
- **截图回归**：Playwright 视觉测试覆盖演示 IDE（深 / 浅 × 业务卡片流 / 全景画布 / 专业模式，视图通过点击界面切换，并校验三个视图截图确实不同）与全部黄金示例，并检查橙色按钮悬停时文字不与底色相同；`Visual regression` 工作流在官方 Playwright 容器中比对，`Visual baselines` 工作流（PR 加 `update-visual-baselines` 标签或手动触发）生成并提交基线。

#### Changed
- **IDE 换用 CMASTER 视觉**：旧变量（`--bg-*`、`--text-*`、`--border-*`、`--font-*`、`--radius-*`、`--color-success/warning/error/info`、`--status-*`）改为 `--cm-*` 的别名，深色主题由 slate 灰蓝换为 CMASTER 海军蓝，圆角放大一档，运行中状态改用数据青色，`themeColor="orange"` 使用 CMASTER 橙（`#ff6a13`）。`themeColor="blue"` 保留但标记为弃用。演示站加载 Geist / Geist Mono 字体；库本身不加载字体。
- **橙底文字改为深色**：新增 `--color-on-accent`（橙色品牌为 `--cm-on-brand` 深色，蓝色品牌仍为白色）与 `--color-on-danger`，替换 54 处写死在强调色底上的白字（工具栏主按钮、节点角标、业务卡片、模板中心、AI 面板、演示站顶栏等）。
- **IDE 外壳的 emoji 换成 Lucide 图标**（线宽 1.75）：工具栏（数据血缘、AI 微调、撤销 / 重做、诊断、配置、沙箱试运行、模拟数据、瀑布流回放、返回编辑）、主题切换、业务视图切换、导入接口、模板中心、执行状态栏、AI IDE 视图切换与对话开关、Shadow Graph 评审条（按钮文案改为"全部采纳 / 放弃"，增删改计数改用 `--cm-diff-*`）。模板中心按钮不再使用蓝色。
- 新增守卫测试 `src/styles/designRules.test.ts`：禁止在强调色底上写死白字；已迁移的文件不允许再出现 emoji。
- **数据图标改为图标名**：新增 `CmIcon` 组件与 `iconRegistry`（66 个 Lucide 图标名 + 77 个常见 emoji 别名）。内置动作、模板、任务类型元数据、演示流程库数据的 `icon` 由 emoji 改为图标名（如 `'server'`、`'rocket'`）；`ActionDefinition.icon` / `WorkflowTemplate.icon` 仍为 `string`，宿主或治理服务传入的 emoji 会映射为对应图标显示，未知值显示默认图标。业务卡片、动作选择器、运行故事线、模板中心与向导、AI 指令中心、表单向导、提案卡片中的 emoji 一并换成图标；按钮与状态文案去掉了前缀 emoji。`getTaskTypeMeta` 的默认图标由 `'⚙️'` 改为 `'settings'`。
- **AI 面板全面换用 tokens 与图标**：`AiNative.css` 的 223 处写死颜色、`components/AiNative` 各组件内联颜色全部改为 `--cm-*` / 旧别名，透明度用 `color-mix(in srgb, var(--cm-x) N%, transparent)`；状态色走 `--cm-status-*`，AI 元素走 `--cm-ai`，阴影走 `--cm-shadow-*`，状态色填充上的文字用 `--cm-on-danger`。内联指令浮层（⌘K）不再固定深色，随主题切换；Mermaid 图改用主题变量。AI 面板全部 emoji 与 ✓ ✕ ↺ ▶ 等符号换成 Lucide 图标，执行结果、连接测试与内联指令提示均为"颜色 + 图标 + 文字"。文案："确认执行"改为"运行"、"✓ 确认"改为"立即执行"、"执行中…"改为"运行中"，错误提示说明如何处理。
- 演示站顶栏、示例选择器、文件与演示设置菜单、AI 配置弹窗去掉 emoji；运行态示例用"运行中 / 失败 / 成功"标注状态。`HeaderPopover` 的 `icon` 接受 React 节点。
- 守卫测试加强：emoji 检查也拦截 ✓ ✕ ✗ ↺ ▶ ⚠ 等文字符号；`components/AiNative` 下所有文件自动纳入"无 emoji"与新增的"无写死颜色"检查。截图回归新增 AI 设计器视图（深 / 浅），浅色图标检查也覆盖 AI 视图。

- **演示站改用 CMASTER 主题**：`DemoApp.css` / `DemoHeader.css` 全部换用 tokens，删除 `.app.light-theme` 平行主题（它用 slate 色重新声明了 `--bg-*` / `--text-*`，优先级高于 CMASTER 浅色主题，导致演示站浅色模式并非 CMASTER 浅色）以及 19 组已无引用的旧样式；AI 已配置状态改为成功色浅底 + 文字，开关、弹出层、搜索框、错误提示随主题切换。`demo/` 纳入"无写死颜色"检查。

- **业务模式、模板中心与对话框换用 tokens 与图标**：`components/business`、`components/template`、`components/onboarding`、`components/import` 及沙箱试运行、全屏编辑、确认 / 输入对话框、Toast、空状态面板中约 400 处写死颜色改为 tokens（中性色按用途映射到 `--bg-*` / `--text-*` / `--border-*`，深浅自动切换；沙箱试运行弹窗不再在组件内判断深浅），约 85 处 emoji 换成 Lucide 图标或去掉（下拉选项与标签文字中的 emoji 直接删除）。上游数据选择器的步骤图标改用 `CmIcon`。守卫测试改为按目录登记已迁移代码，同时检查 emoji 与写死颜色。

- **IDE 其余组件完成迁移**：任务详情面板、节点（循环 / 分支 / 并行 / 任务 / 子流程）、执行瀑布图 / 摘要 / 任务面板、健康检查、JSON 预览与结构化查看器、参数建议浮层、旧版 AI 对话面板、设置面板、画布控件与 `executionStyles.css` 的写死颜色与 emoji 全部替换。运行态节点角标改为 Lucide 图标 + 中文状态词（提示与无障碍名称）；任务详情的专项配置区图标改为 Lucide，并修复了把十六进制透明度拼到 `var()` 上导致背景与边框失效的问题；小地图运行中节点改用运行青色（原为橙色）。
- `getTaskTypeMeta().color` 改为分类色 token（`--cm-cat-task / control / data / human`，终止为失败色）；`getCategoryIcon()` 返回图标名（配合 `CmIcon` 使用），`getCategoryColor()` 返回状态色 token；解析器生成的分支连线颜色改用 token。模板脱敏与接口导入生成的默认图标改为图标名。Mermaid 中 WAIT / HUMAN 节点改用圆角形状代替 emoji 前缀。
- **守卫覆盖全部 UI 源码**：`designRules.test.ts` 对 `src/` 下所有 `.ts/.tsx/.css` 检查 emoji 与写死颜色，仅保留 6 个有理由的例外（tokens 桥接文件、Logo 图形、蓝色品牌色样、emoji 别名表、两个只给模型看的 AI 上下文文件）。

- **统一使用 CMASTER 标志**：`BrandLogo` 换为 CMASTER 标志（C 形圆弧 + 三个系统节点 + 中心枢纽，标志橙 `#ff6a13`，节点内芯随主题取表面色），演示站顶栏字标改为 CMASTER（首字母 C 为品牌橙）；`public/logo.svg`（favicon）换为 CMASTER 应用图标；首页与 v1.0 / v1.1 / v1.2 历史发布页顶栏的标志与字标同步替换。`BrandLogo` 的 props 不变。

- **宣传页换用 CMASTER 视觉，每个版本一个主题色**：新增 `src/marketing/campaign.css`，页面在 `<html>` 上声明 `data-campaign`，强调色统一走 `--a / --a-hi / --on`，其余颜色走 tokens。首页 v1.3.0 用 Glacier，v1.2.0 / v1.1.0 / v1.0.0 历史页分别用 Signal / Nebula / Ember；页面结构、文案与交互演示保持不变，去掉全部 emoji（对照表里的 ✓ / ✗ 改为"支持 / 不支持"标记）。首页产品名改为 CMASTER。`public/product-launch.html` 与 `docs/product-launch-v1.0.0.html` 两份旧副本改为跳转到 `v1-0.html`。新增 `releasePages.test.ts`：每页一个主题色、相邻版本不重复、无 emoji、颜色只来自 tokens。轮换规则见 `design/guidelines/marketing.md`「主题色轮换」。

#### Fixed
- 浅色主题下业务卡片等处的图标不可见：宿主页面在 `[data-mode]` 之外解析的深色文字色被浅色 IDE 继承。每个 `[data-mode]` 根节点现在重设 `color: var(--text-primary)`。业务卡片中禁用的上移 / 下移箭头改用 `--cm-text-disabled`，两个主题下都可辨认。
- AI 面板中把十六进制透明度拼接到颜色字符串上的写法（如 `${color}40`）改为 `color-mix`，避免颜色换成变量后边框失效。

---

## [1.3.0] - 2026-10-24

> 主题：自助接入 —— 新团队在测试环境里自己完成「登记产品 → 规范命名建流程 → 接上已有接口 → 试跑 → 申请上线」。设计见 `docs/design/v1.3.0-自助接入设计.md`。

### Added
- **扩展点注册机制**：新增 `IdeProviders`（`library` / `onboarding` / `telemetry`）、`WorkflowIdeProvider` 与 `useIdeProviders()`；`WorkflowIDE` / `AiWorkflowIDE` 新增可选 `providers` prop。逐字段解析：专用 prop（如 `libraryProvider`）> 组件 `providers` > 外层 `WorkflowIdeProvider` > 无；按字段比较引用，宿主每次渲染新建 `providers` 对象不会触发目录重载。只传 `libraryProvider` 的现有用法行为不变。新增纯函数 `resolveProviders` / `stabilizeProviders`。
- **自助接入向导**：配置 `providers.onboarding` 后，两个 IDE 工具栏出现「新建流程」（3 步向导：产品 → 命名 → 起点）与「申请上线」（仅 `tmp` 类型流程可用，选择 `custom` / `std`、预览正式名称、指数退避轮询审批进度，2 秒起 30 秒封顶）；`WorkflowIDE` 在测试环境开放试用且用户无所属产品时，空画布显示「开始试用」引导卡片。命名遵循 `类型-层级-业务域-产品-功能`，试用环境类型固定 `tmp`，生产环境可选 `custom` / `std`；向导选择的层级在宿主未传 `currentWorkflowLevel` 时作为默认值。接口失败可重试且保留已填内容，产品被他人占用时提示联系负责人。不配置 `onboarding` 时行为与之前完全一致。新增导出 `OnboardingProvider` 及相关类型（`OnboardingContext`、`ProductInfo`、`StartTrialResult`、`PromotionStatus`）、`WorkflowNameBuilder`、`OnboardingWizard`、`PromotionPanel`、`OnboardingGuideCard` 与纯函数 `buildWorkflowName` / `suggestFuncSlug` / `buildSkeletonWorkflow` / `promotionTargetName` / `nextPollDelay` 等（`/ai` 入口同步）。
- **接口导入**：工具栏「导入接口」（业务 / 专业模式均可用）粘贴或上传 OpenAPI 3 / Swagger 2 / Postman Collection v2.1（JSON）或 curl 命令，勾选接口后生成 HTTP 业务动作并追加为步骤（编译为 Conductor `HTTP` 任务，重新打开仍还原为同一动作）。字段沿用 `buildFields`、出参沿用 `buildOutputs`（键为 `response.body.<字段>`）。**敏感头不落定义**：`Authorization` / `Cookie` / `X-Api-Key` / 名称含 token、secret、api-key 的头与 curl `-u` 一律替换为 `${workflow.input.xxx}` 占位并提示。仅支持 JSON，YAML 提示先转 JSON；导入结果只在当前流程与本会话动作库内，登记为流程库能力属 v1.4.0。新增纯函数 `detectFormat` / `parseApiText` / `parseOpenApi3` / `parseSwagger2` / `parsePostman21` / `parseCurl` / `buildHttpAction` / `appendImportedActions`、组件 `ApiImportDialog`（`onInsert` 回调，便于向导复用）与 `WorkflowIDERef.openApiImport()`。Demo 样例见 `public/sample-imports/`。
- **接入埋点 `TelemetrySink`**：新增 `IdeEvent` / `IdeEventName` / `TelemetrySink` 与 `createTelemetryBuffer`（5 秒或 20 条攒批，页面隐藏 / `pagehide` 时 flush，sink 异常不影响界面，仅 `console.warn` 一次；无 sink 时丢弃）。首批 10 个事件：`ide_opened`、`trial_started`、`workflow_created`、`step_added`、`api_imported`、`sandbox_run`、`workflow_saved`、`promotion_requested`、`promotion_state`、`ai_event`，各事件的 `props` 与上报它的 IDE 见接入指南。事件只含名称、时间、IDE 类型、流程名与简单属性，`props` 中非 string / number / boolean 的值会被剔除，不采集参数值、表达式、提示词、对话内容与执行数据。`sandbox_run` 带 `props.entry`（`business` / `template` / `pro`），覆盖业务卡片、模板中心（快捷试跑与向导内试跑）与专业模式（一键试跑与沙箱配置弹窗）三个入口，同一次试跑只报一条；`step_added` 覆盖 `builtin`（含专业模式画布新增）/ `library` / `import` / `template`。`StepFlowEditor` 新增可选回调 `onStepAdded` / `onSandboxRun`，`TemplateGallery` 新增可选 `onSandboxRun`。
- **Demo**：`createMockProviders()`（模拟治理服务流程库 + 自助接入 + 控制台 `[telemetry]` 埋点），`DemoApp` 改用 `WorkflowIdeProvider`；工具栏「流程库」重新加载 / 模拟失败照常可用；`createMockOnboardingProvider()`（内存产品、冲突、失败注入、上线申请逐步推进与驳回）；顶栏重新整理：常用的模式切换常驻，演示用开关（只读、允许操作、流程库加载、TEST / PROD 环境、重置产品、层级）收进「🧪 演示设置」面板，文件操作收进「文件」菜单，窄屏不再横向溢出。
- **文档**：接入指南新增 4.5 节（`WorkflowIdeProvider` / `providers` 的解析顺序、稳定性、`TelemetrySink` 示例、事件与 `props` 一览及数据安全说明）与 4.6 节（`OnboardingProvider` 契约、与治理服务接口对照、示例实现）；发布计划补全 v1.3.0 人工走查清单。
- **测试守卫**：`IdeEventName` 清单（`IDE_EVENT_NAMES`）与设计文档、接入指南事件表必须一致；扫描所有 `track(...)` 调用，事件名必须在清单内、清单内事件必须有上报、`props` 取值只能来自白名单。

### Fixed
- 开发环境 React StrictMode 下 `ide_opened` 会重复上报：现按 IDE 实例去重（守卫保存在 ref 中），真正重新挂载仍各报一次。

---

## [1.2.0] - 2026-10-23

> 主题：流程库就绪 —— 标准能力一次沉淀，处处安全复用。

### Added
- **下拉字段支持「插入数据」**：可改为引用上游步骤输出或全局入参（运行时取值），也可切回选择；已保存的值为 `${...}` 表达式时自动进入动态取值。字段 `acceptsPills` 为 `false` 时不提供。
- `/ai` 入口补充导出 `parseWorkflowName`、`validateWorkflowName`、`createConductorLibraryProvider`。
- **流程库能力动作**：由 Conductor 标准 `WorkflowDef` / 已注册 `TaskDef` 生成业务动作（`buildActionFromWorkflowDef` 等），入参取自 `inputSchema`，出参取自 `outputSchema` / `outputParameters`；流程库能力编译为 `SUB_WORKFLOW`，步骤记录 `libraryRef`，**首次引用时固定版本，库升级后不自动跟随**，由用户确认后手动升级。
- 分支 / 并行泳道 / 循环体内支持任意层级嵌套控制流。
- **流程库数据源 `LibraryProvider`**（设计见 `docs/design/流程库数据源-LibraryProvider设计.md`）：新增公共层 `src/library`，同一份规范化目录（`LibraryCatalog`）投影为业务动作（`toActions`）、AI 任务 Schema（`toTaskSchemas`）与 AI 流程库目录（`toLibraryItems`），不再需要宿主把同一批能力分别喂给 `actions` / `workflowLibrary` / `taskSchemas` 三处。版本统一规范化为整数；同名多版本取最大版本；历史版本按需获取并缓存。
- **两个 IDE 新增 `libraryProvider` prop**：`WorkflowIDE` 将库内流程注册为业务动作；`AiWorkflowIDE` 合并进 AI 目录 / Schema / 检索工具。同名条目 Provider 优先于静态 prop；不传该 prop 时 `actions` / `workflowLibrary` / `taskSchemas` 行为不变。目录按 IDE 实例独立，`libraryProvider` 变化时重新加载，卸载时中止进行中的请求。
- **`WorkflowIDE` 新增 `currentWorkflowLevel`**：提供后动作选择器隐藏违反分层调用规则的流程库动作（L1 不显示 L2/L3，L2 不显示 L3）；已下线条目不出现在选择器中，已引用的步骤照常显示与编译。动作选择器与 `LibraryPanel` 显示「加载中 / 加载失败，点击重试」，失败不阻塞编辑。
- **`AiWorkflowIDE` 新增 `promptCatalogLimit`**（默认 50）：流程库目录注入系统提示词按层级 L3 → L1 截断，超出部分提示 AI 改用 `search_workflow_library`；Provider 实现了 `search` 时检索走服务端，否则在本地目录内匹配（结果最多展示 50 条）。
- **默认 Conductor 实现 `createConductorLibraryProvider`**：直接读取 Conductor OSS 元数据接口（`/metadata/workflow`、`/metadata/workflow/{name}?version=`、可选 `/metadata/taskdefs`），同名多版本取最大版本，404 视为不存在；认证头由宿主通过 `headers()` 注入（组件库不保存凭据），并支持 `fetch` 注入、`filter`（限定流程库范围）、`resolveExtension`（补充层级 / 分类 / 图标 / 下线标记）与网关路径覆盖。
- **流程库能力升级差异与「版本不可用」**：点击「⬆ 有新版本」时取旧、新两个版本的定义，展示升级差异（新增 / 删除 / 类型变化的入参、新增 / 删除的出参；会影响已填内容的条目置顶，如「已填写的值将丢失」「下游引用将失效」），无差异时提示「入参出参未变化」，确认后才升级；升级时同步清理已删除入参的值、补上新增入参的默认值。固定版本在库中不存在或已下线时徽标显示「⚠ 版本不可用」，步骤保持原样编译，不自动改版本；目录加载失败时不显示新版本提示。新增纯函数 `diffWorkflowVersions` / `summarizeDiff` / `resolveLibraryBadgeState` 并从入口导出。
- **流程库「业务域」**：`LibraryExtension` / `ActionDefinition` / `WorkflowLibraryItem` 新增可选 `domain`（业务域，取值由服务端提供，不写死列表）。新增纯函数 `parseWorkflowName` / `validateWorkflowName`（命名规范 `类型-层级-业务域-产品-功能`），记录未提供 `extension.domain` / `level` 时按名称兜底，显式值优先。动作选择器在存在业务域时按业务域分组（无业务域归「其他」），AI 系统提示词目录显示 `[业务域: X]`，`search_workflow_library` 新增 `domain` 参数，`LibraryPanel` 显示并可按业务域筛选。不使用业务域时行为不变。
- **Demo 演示后端**（仅演示站使用，不进入包产物）：新增模拟编排治理服务 `src/demo/mockGovernance/`——12 个按命名规范 `类型-层级-业务域-产品-功能` 命名的流程库能力（覆盖 9 个业务域与 L1 / L2 / L3，含完整中文 schema）、2 个原子任务，以及多版本、已下线、固定版本被撤回等场景；`createMockGovernanceProvider` 带模拟网络延迟、可注入加载失败、支持 `AbortSignal` 与服务端检索。演示站的 `WorkflowIDE` / `AiWorkflowIDE` 已接入，工具栏新增「流程库」（重新加载 / 模拟加载失败）与「层级」（`currentWorkflowLevel`）控制，示例列表新增「引用库能力」示例（含「有新版本」「版本不可用」）。
- **宿主接入指南** `docs/integration-guide.md`：面向内部项目，覆盖安装与入口、最小接入、全部已有扩展点、用治理服务实现 `LibraryProvider`、命名规范与业务域、版本固定行为、常见问题与各版本计划的扩展点；示例实现 `src/demo/examples/governanceLibraryProvider.ts`（ETag 缓存、404 → `null`、认证头注入、`AbortSignal`）随 CI 类型检查并带单元测试。

### Changed
- **AI IDE 的「业务视图」改用经典模式的业务卡片流**（`StepFlowEditor`）：原只读的步骤卡片（`BusinessCanvas`）移除。业务视图现在可直接编辑，并支持流程库能力（按业务域选择、版本固定与升级差异）、下拉字段插入数据、多层嵌套控制流与运行故事线。步骤头部的「🤖」按钮保留原有「请 AI 介绍该步骤」的能力；AI 方案待审阅时业务视图只读。业务视图下的编辑只更新定义，切回技术视图时再补建画布。
- `StepFlowEditor` 新增可选 `onAskAi`。

### Fixed
- **业务动作选择弹窗跟随主题**：弹窗经 Portal 渲染时未带主题属性，暗色模式下背景透明、配色与项目不一致；现已修复，并将筛选拆为「分类」「业务域」两行、搜索移到标题栏、卡片显示层级与业务域。沙箱配置弹窗与参数联想浮层同样补上主题属性。
- **业务卡片展开后不再重复显示动作信息**：去掉表单顶部与步骤头部重复的名称 / 描述横幅，保留敏感操作提示。
- **AI 生成的子工作流不再随意填版本**：此前 `workflowSynthesizer` 对缺少版本的 `SUB_WORKFLOW` 一律填 `t.version ?? 1`；现在新建引用固定为流程库目录的当前最新版本（目录没有该流程时保持原行为并提示）。已有版本号以及画布上已存在的步骤一律不会被自动改变。
- `LibraryPanel` 插入子工作流时不再把 `"1.2.0"` 这类版本串错误解析成 `120`。
- 业务模式：宣传页版本入口收进下拉；ROI 估算现在包含团队人数；模板中心弹窗跟随系统主题。
- 业务卡片：步骤 ID 不再随时间变化（此前每次编辑都会重建卡片、收起展开项、丢失输入焦点）。

### Performance
- 业务卡片视图下编辑只更新定义，不再每次按键都做整图布局；切回画布时再补建。
- Store 订阅改为按需（`useShallow`），逐节点组件不再因无关状态变化而重渲染。
- 撤销历史上限 100 条；历史比较先做引用相等判断，避免每次状态变化都序列化整份定义。
- 动作选择弹窗的筛选只在弹窗打开时计算。

### Maintenance
- 抽出 `StepListEditor` / `ActionPickerModal`，合并三张控制流卡片中重复的子步骤列表代码。
- 控制流卡片的原生 `alert` / `confirm` 改用项目自带对话框。
- 覆盖率统计补充 stepmodel / actions / 沙箱 / W-LSP / 脱敏器 / store；CI 新增阻塞式全量类型检查（并修复测试与演示代码中原有的类型错误）；ESLint 预置 TS 规则（安装 `typescript-eslint` 后自动启用）。

---

## [1.1.0] - 2026-10-21

`v1.1.0` 是 `@yiyi_zhang/reactflow-ui` 的重大里程碑发布，全面实现了**“业务与技术双模全融合”**，彻底打破资深研发工程师与业务/运维专家之间的使用鸿沟。

### 🌟 Major Features (五大核心新特性)

#### 1. 业务卡片流设计器 (Business StepFlow) 与双模同屏无损热切换
- **双模毫秒级热切换 (`uiMode: 'business' | 'pro'`)**：
  - 工具栏一键切换 `👔 业务模式` 与 `💻 开发者模式`，状态零丢失。
  - **业务模式**：摒弃复杂的微服务连线拓扑与原生 JSON，以面向交付的业务卡片流（Step Cards）展示流程，支持步骤自由拖拽插入、上下移动与内联配置。
  - **无损编译与反编译系统 (`compile.ts` & `decompile.ts`)**：
    - 研发 StepModel 架构，实现业务步骤模型与 Conductor 原生 DAG 拓扑之间的双向递归无损转换。
    - 针对非标微服务任务提供透明的 `isProFallback` 保护，确保任意高阶特性在切换回专业模式时毫秒保真。

#### 2. 云平台业务动作库与动态参数胶囊体系
- **首发生态对接类阿里云云主机 (ECS) 全生命周期动作库**：
  - 内置 8 大高频云平台原生动作：云主机创建 (`ecs.create`)、启停与重启 (`ecs.start`/`stop`/`reboot`)、平滑升降配 (`ecs.modify_spec`)、容灾磁盘快照 (`ecs.create_snapshot`)、重装系统与释放实例等。
  - 提供模块化 `ActionRegistry` 与 `defaultActionRegistry`，支持接入方 0 门槛通过前端 SDK 注册内部私有云动作与自定义表单渲染器。
- **动态参数胶囊 (`ParamCapsule`) 与上游数据智能绑定**：
  - 输入参数支持结构化标签与高亮胶囊预览，智能联想并绑定上游输出引用（如 `${create_vm.output.instanceId}`），告别繁琐手写变量语法。

#### 3. 业务容器化高级控制流卡片 (Advanced Control Flow Containers)
- **条件分支路由卡片 (`DecisionBranchCard`)**：
  - 基于 `DECISION` / `SWITCH` 任务，提供交互式多分支 Tab 切换栏、一键追加/删除分支以及分支内嵌套卡片序列。
- **并行任务组泳道卡片 (`ForkJoinCard`)**：
  - 基于 `FORK_JOIN` 与 `JOIN` 任务配对，提供多泳道水平切换、泳道动态增删与泳道内步骤串行编排。
- **循环迭代容器卡片 (`LoopDoWhileCard`)**：
  - 基于 `DO_WHILE` 任务，支持循环跳出条件可视化配置、循环体步骤嵌套编排，内置死循环熔断保护。
- **全面主题响应**：所有控制流卡片深度适配 `科技蓝` / `熔核橙` 双品牌色与 `明暗` 双模式。

#### 4. 生产实例一键脱敏提炼为模板工具链 (Template Extractor)
- **线上实例一键提炼资产 (`TemplateExtractor.tsx` & `anonymize.ts`)**：
  - 支持将生产环境或演练场中调试完成的复杂工作流实例一键提炼为企业级规范模板。
  - **智能隐私脱敏引擎**：自动识别内网 IP、公网 IP、云凭证 AccessKey、密码与机密 ID，转换为模板参数占位符（如 `${workflow.input.targetIp}`）。
- **场景化业务模板中心 (`TemplateGallery.tsx`)**：
  - 内置 8 大经典生产场景模板：云主机全生命周期自动化、业务高峰自动扩容与健康打标、生产发布前安全快照与容灾备份、非工作时间定时关机省电、数据库平滑变更与冷备恢复等。
  - 支持一键调起参数配置向导 (`TemplateSetupWizard.tsx`) 与确定性浏览器沙箱全流程试跑验证。

#### 5. 运行故事线时间轴与生活化诊断自愈建议 (Run Story Timeline)
- **流水账故事线展开 (`RunStoryTimeline.tsx`)**：
  - 运行态告别晦涩难懂的堆栈报错与任务状态码，以人类自然语言的流水账形式叙述工作流生命周期。
- **生活化故障诊断与自愈行动指南**：
  - 遇到任务超时或执行失败时，智能分析故障根因并提供白话自愈建议与一键重试动作。

### 🎨 Design & Polish
- 统一重构主题色彩系统，实现 WCAG AA 级高对比度适配，杜绝浅色模式下文字模糊或泛白。
- 模态弹窗系统全面升级采用 React Portal (`createPortal(..., document.body)`)，彻底杜绝包含块定位漂移与变形。
- 启动页与宣传页重构：新增 v1.1.0 GA 宣传发布页，并完整保留并归档 v1.0.0 历史首发宣传专页 (`/v1-0.html`)。

---

## [1.0.0] - 2026-10-18

`v1.0.0` 是 `@yiyi_zhang/reactflow-ui` 的首个正式生产级大版本（GA Release），完成了从“可视化流程图编辑器”向**“AI 原生 + 确定性工程闭环的下一代工作流 IDE”**的全面跃迁。

### 🌟 Major Features (四大核心支柱架构)

#### 1. 确定性工作流语言服务 (W-LSP) 与数据血缘图谱
- **0ms 确定性变量补全 (`workflowLsp.ts` & `ParameterSuggester.tsx`)**：
  - 在任意输入框键入 `${` 时，基于 DAG 拓扑自动计算当前节点的严格上游祖先集合（杜绝引用下游或同级不可达节点）。
  - 融合五类 Schema 数据源（运行态真实 Output、人工 Mock Output、`TaskSchema` 契约、节点自身配置自省、任务类型默认输出），实时展示字段类型与 `⚡ 实时值预览`。
  - 采用 `createPortal(..., document.body)` 视口自适应锚定，彻底消除侧边栏 `backdrop-filter` 包含块偏移与水平滚动截断。
- **画布级数据流血缘图谱 (`showDataLineage`)**：
  - 工具栏新增 **`🔗 数据血缘`** 开关，在画布上叠加蓝色动态虚线边 (`🔗 taskRef.output.field`)，直观呈现跨节点的数据流转关系；选中单个节点时自动聚焦其上下游血缘。
- **跨节点安全引用重构 (`refactorTaskReferenceName`)**：
  - 重命名节点的 `taskReferenceName` 时，自动扫描并同步更新全图所有下游节点 `inputParameters`、`expression`、`decisionCases`、`loopCondition` 中的 `${oldRef...}` 引用，并在面板内给出更新计数反馈。

#### 2. 浏览器本地确定性沙箱引擎与时间旅行调试器
- **0ms 本地沙箱试跑 (`localSandboxEngine.ts`)**：
  - 无需启动后端 Conductor 服务，在浏览器内即可完整推演 `SIMPLE`、`HTTP`、`INLINE`、`SWITCH`、`FORK_JOIN`、`DO_WHILE`、`SET_VARIABLE`、`TERMINATE` 等全量控制流，自动解析 `${workflow.input.xxx}` 与 `${taskRef.output.xxx}` 表达式。
- **🧪 人工模拟数据配置台 (`SandboxConfigModal.tsx`)**：
  - **工作流全局入参 (`workflow.input`)**：自动提取显式声明入参与全图隐式引用的 `${workflow.input.xxx}` 字段，生成可编辑 JSON 模板。
  - **节点级 Mock 与故障注入**：支持为任意节点覆写 Mock Output JSON、自定义执行耗时 (`durationMs`)、为 `SWITCH` 节点强制指定走哪条分支 (`forcedBranch`)，或注入 `FAILED` / `TIMED_OUT` 状态以演练容错与补偿分支。
- **📊 并发甘特瀑布流与时间旅行调试 (`ExecutionWaterfallPanel.tsx`)**：
  - 运行态底部可展开并发执行甘特图，按真实时间轴展示各阶段与并行分支耗时占比。
  - 支持毫秒级**时间旅行滑块 (`Time-Travel Scrubber`)** 与 `0.5x / 1x / 2x` 倍速自动回放，画布节点与边随时间轴实时变色。
- **🔄 `DO_WHILE` 循环迭代切片器与结构化 JSON 树 (`StructuredJsonViewer.tsx`)**：
  - `LoopNode` 头部内嵌 `[1] [2] [3]` 迭代胶囊，点击即可在画布与详情面板中切换查看对应轮次的输入输出快照。
  - 运行态详情面板支持 JSON 树形折叠、关键词高亮检索，以及悬停一键复制 `${taskRef.output.path}` 引用表达式。

#### 3. 画布原生 AI Co-Pilot (`Cmd+K`) 与 Shadow Graph 视觉 Diff
- **画布内联 AI 指令栏 (`InlineCanvasCopilot.tsx`)**：
  - 按下 `Cmd+K` / `Ctrl+K` 或点击工具栏 **`⌘K AI微调`**，在选中节点旁（或画布中央）唤起轻量级指令输入栏，支持自然语言局部增删改节点。
- **👻 Shadow Graph 架构变更预览**：
  - AI 提出工作流变更提案时，画布直接渲染差异预览图（新增节点绿色高亮、修改节点琥珀色高亮、移除节点红色虚线），支持一键采纳或逐节点部分采纳 (`applyPartialProposal`)。
- **零外部依赖的原生 SVG 流程图引擎 (`MermaidBlock.tsx`)**：
  - 移除体积超过 60MB 的 `mermaid` 运行时依赖，改用内置 Dagre + 原生 SVG 渲染器，包体积大幅缩减且渲染零闪烁。

#### 4. 双向实时代码同步、语义级缩放与统一工具栏
- **双向实时分屏 JSON 编辑器 (`JsonPreviewPanel.tsx`)**：
  - 左下角控制中心点击 **`{ } JSON`** 即可展开分屏代码编辑器，支持 300ms 防抖双向同步、错误行号定位、一键格式化与文件下载。
- **三级语义缩放 (`Semantic Zoom LOD`)**：
  - 根据画布缩放倍率自动切换 **宏观色块 (`<0.55x`) / 标准卡片 (`0.55x~1.15x`) / 微距参数透视 (`>1.15x`)**。
- **统一右上角胶囊工具栏 (`ActionBar.tsx` & `ModeSlider.tsx`)**：
  - 将 **📋 业务 / 🔧 标准 / 💻 全开发** 三级视图切换滑块与数据血缘、AI 微调、撤销重做、健康诊断、沙箱试运行整合至同一毛玻璃胶囊工具栏，并在运行态提供一键 **`✏️ 返回编辑`** 按钮。

### 🐛 Bug Fixes & Polish
- 修复 `WorkflowIDE` 在未传入外部 `workflowExecution` Prop 时触发本地沙箱试跑或执行验证后，点击节点未弹出 `ExecutionTaskPanel` 的问题。
- 修复 `AiWorkflowIDE` 技术画布模式下点击节点未弹出右侧 `TaskDetailPanel`（编辑态）或 `ExecutionTaskPanel`（运行态）的问题。
- 修复 `ParameterSuggester` 在开启 `backdrop-filter` 的侧边抽屉内定位偏右、需要横向滚动才能查看的问题。
- 移除 `package.json` 中未再使用的重型依赖 `mermaid`，显著降低下游项目安装体积。

---

## [0.5.0-beta.0] - 2026-10-16

### Added
- **`AiWorkflowIDE` (`/ai` 独立子路径入口)**：
  - 支持多模型协议适配（OpenAI / Anthropic Claude / DeepSeek / 通义千问 Qwen / 自定义 Endpoint 代理传输层）。
  - 内置多轮 Agentic 工具调用循环、子工作流分层复用库 (`L1/L2/L3`)、自定义校验规则引擎 (`ruleEngine`)、任务 Schema 注册表 (`schemaRegistry`)。
  - 支持本地草稿自动持久化与崩溃恢复 (`draftPersist`)。
  - 支持多实例隔离 (`IdeStoresProvider`)，同一页面挂载多个 `<AiWorkflowIDE>` 互不干扰。

---

## [0.4.0] - 2026-09-20

### Added
- **P4.1 AI 参数自动填充**：`TaskDetailPanel` 新增"✨ AI 填充"按钮，根据任务类型与上下文一键生成 `inputParameters`。
- **P4.2 执行验证闭环**：新增 `WorkflowRunPanel`、`onTriggerExecution` / `onPollExecution` Props 与结构化 `WorkflowInputParam` 入参声明。
- **P4.3 执行结果分析**：新增 `ExecutionSummaryPanel` 与 `executionAnalyzer` 智能故障诊断引擎。

---

## [0.3.0] - 2026-08-15

### Added
- 全屏表达式/脚本编辑器 (`FullscreenEditor`)、`SWITCH` 页面内分支管理 Modal、`DO_WHILE` 循环体首位插入任务、三级视图模式 (`Business` / `Standard` / `Developer`)。
