# Conductor Workflow IDE 集成指南

本指南主要介绍如何将 `reactflow-ui` 组件库集成到您的 React 应用程序中。

## 📦 安装

首先，您需要安装组件库及其前置依赖：

```bash
npm install @yiyi_zhang/reactflow-ui reactflow react react-dom
# 或者
yarn add @yiyi_zhang/reactflow-ui reactflow react react-dom
```

> **注意**: `react` 和 `react-dom` 版本需 >= 18.0.0。

## 🚀 快速开始

在您的 React 组件中引入 `<WorkflowIDE />`：

```tsx
import React from 'react';
import { WorkflowIDE, WorkflowDef } from '@yiyi_zhang/reactflow-ui';
import '@yiyi_zhang/reactflow-ui/style.css'; // 务必引入样式文件

const MyWorkflowApp = () => {
  const handleSave = (def: WorkflowDef) => {
    console.log('保存工作流:', def);
    // 调用后端 API 保存
  };

  return (
    <div style={{ height: '100vh', width: '100%' }}>
      <WorkflowIDE
        theme="dark"
        themeColor="blue"
        onSave={handleSave}
      />
    </div>
  );
};
```

不传入 `workflowDef` 时，画布会显示 **空状态引导面板**，用户可选择：
- **空白工作流** — 创建纯净空画布，通过中心引导按钮添加第一个任务。
- **AI 生成** — 打开 AI 对话面板，通过自然语言描述一键生成完整工作流。
- **导入 JSON** — 触发宿主应用提供的导入回调。

## ⚙️ 组件属性 (Props)

### 基础配置

| 属性名 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `workflowDef` | `WorkflowDef` | `undefined` | 初始加载的工作流定义 JSON 对象。不传时显示空状态引导面板。默认视为服务端已保存的版本，见 `workflowDefSaved`。 |
| `workflowDefSaved` | `boolean` | `true` | `workflowDef` 是否是服务端已保存的版本。传入本地文件、草稿等还没保存的定义时设为 `false`，「执行验证」会提示将运行已保存的版本（`AiWorkflowIDE` 同名属性同样生效）。 |
| `readOnly` | `boolean` | `false` | 是否开启只读模式。开启后无法拖拽、连接或编辑节点。 |
| `height` | `string \| number` | `'100%'` | 组件高度。 |
| `theme` | `'dark' \| 'light'` | `'dark'` | 主题模式（支持受控动态切换）。 |
| `themeColor` | `'blue' \| 'orange'` | `'blue'` | 品牌主色调（支持受控动态切换）。 |
| `layoutDirection` | `'TB' \| 'LR'` | `'LR'` | 默认布局方向 (从上到下/从左到右)。用户仍可在界面手动切换。 |
| `prefsStorageKey` | `string \| false` | `'conductor-ui-prefs'` | UI 偏好在 `localStorage` 中的存储键名。同页挂载多个实例时请传不同键名避免互相覆盖；传 `false` 则不写 `localStorage`。 |
| `workflowStore` | `WorkflowStoreInstance` | `undefined` | (可选) 由宿主通过 `createWorkflowStore()` 预创建的画布 Store 实例。不传时每次挂载自动创建独立实例，卸载即回收。 |
| `validationRules` | `CustomValidationRule[]` | `undefined` | (可选) 仅作用于当前 IDE 实例的自定义校验规则列表。 |
| `taskSchemas` | `TaskSchema[]` | `undefined` | (可选) 仅作用于当前 IDE 实例的自定义任务输入/输出 Schema（供 W-LSP 补全与 AI 使用）。 |

### 功能交互

| 属性名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `onSave` | `(def: WorkflowDef) => void \| Promise<unknown>` | 保存回调，通过 Ctrl+S / Cmd+S 快捷键或 `ref.save()` 触发。异步保存请返回 Promise：resolve 后 IDE 才把这份定义记为已保存的版本，reject 时「执行验证」面板继续提示画布有未保存的修改。同步返回时交出即视为已保存。 |
| `onWorkflowChange` | `(def: WorkflowDef) => void` | 工作流定义变更时的实时回调。仅在任务增删改、属性修改等数据变化时触发；拖拽、缩放、选中等纯 UI 操作不触发。 |
| `onRequestImport` | `() => void` | (可选) 空状态面板点击「导入 JSON」时触发。宿主应用可在此打开文件选择器或自定义导入逻辑。 |
| `searchQuery` | `string` | (可选) 传入搜索关键词，匹配的任务节点会高亮显示。 |

### 受控与非受控用法

两种写法都支持，按宿主是否需要实时持有定义来选：

- **非受控**：只在加载或切换流程时传入 `workflowDef`，编辑过程中不再改它；需要当前定义时调用 `ref.getWorkflowDef()`，保存走 `onSave`。
- **受控**：用 `onWorkflowChange` 把最新定义写回自己的 state，再传回 `workflowDef`。传回的定义与画布内容相同时 IDE 什么都不做：不重新布局、不触发 fitView、不清撤销历史，也不把未保存的修改记成已保存。

```tsx
// 受控用法
const [def, setDef] = useState<WorkflowDef>(loaded);
<WorkflowIDE workflowDef={def} onWorkflowChange={setDef} onSave={save} />
```

传入内容不同的定义时 IDE 会重新加载它：流程名变了视为换了一个流程，会清空撤销历史；同一流程被宿主改动时保留撤销历史。`AiWorkflowIDE` 同样适用。

### 目标 Conductor 引擎（v1.3.3）

校验器、浏览器沙箱与 AI 都按「目标引擎」判断定义能不能在服务端执行。默认是 Conductor OSS v3.21.20：

| 项目 | 默认值 | 影响 |
| --- | --- | --- |
| 求值器 | `javascript`、`python`、`value-param` | 用 `graaljs` 等未注册的求值器时报错；AI 规范化自动改为 `javascript` |
| 脚本版本 | ES5.1（Nashorn 默认） | SWITCH / DECISION 表达式、INLINE、LAMBDA、`loopCondition` 里的 `const`、`let`、箭头函数、模板字符串等报错；沙箱同样判为失败 |

服务端设置了 `CONDUCTOR_NASHORN_ES6_ENABLED=true` 后，在应用启动时调用一次即可，不需要等 SDK 发版：

```ts
import { setConductorTarget } from '@yiyi_zhang/reactflow-ui';

setConductorTarget({ scriptEcmaVersion: 2015 });
```

Nashorn 只实现了部分 ES6。开启前请在目标服务端实测，把不支持的语法（acorn 的 AST 节点类型）写进 `unsupportedScriptSyntax`，例如 `setConductorTarget({ scriptEcmaVersion: 2015, unsupportedScriptSyntax: ['ClassDeclaration', 'ClassExpression'] })`。同一页面上的所有 IDE 实例共用这份配置。也可以单独调用 `checkConductorScript(code, kind)` 检查一段脚本。

### 运行态集成 (Runtime)

如果需要展示工作流的执行状态，请传入 `workflowExecution` 属性。

```tsx
// 示例：加载运行数据
const executionData = await fetch('/api/workflow/execution/123').then(res => res.json());

<WorkflowIDE
  workflowDef={executionData.workflowDefinition} // 必须同时传入定义，否则无法渲染图表
  workflowExecution={executionData} // 传入完整的 Conductor Workflow Instance JSON
  readOnly={true} // 运行态通常建议开启只读
/>
```

当 `workflowExecution` 存在时，组件会自动切换到 **Run Mode**：
- 节点会根据状态（Running, Completed, Failed）显示不同颜色。
- 连线会高亮实际执行路径。
- 点击节点将展示输入/输出详情面板。

### 执行验证（P4.2 新增）

通过 `onTriggerExecution` 和 `onPollExecution` 两个回调，IDE 可在 edit 模式下直接触发 Conductor 执行并自动切换到 run 模式展示结果。

```tsx
<WorkflowIDE
  workflowDef={myWorkflow}
  onTriggerExecution={async (workflowName, version, input) => {
    // 调用后端 API 发起执行
    const res = await fetch('/api/conductor/workflow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: workflowName, version, input }),
    });
    const { workflowId } = await res.json();
    return { workflowId };
  }}
  onPollExecution={async (workflowId) => {
    // 轮询执行状态；IDE 内部使用指数退避（初始 3s，最大 15s）
    const res = await fetch(`/api/conductor/workflow/${workflowId}`);
    if (!res.ok) return null;
    return res.json(); // 返回 WorkflowInstance JSON
  }}
  executionPollInterval={3000} // 可选，默认 3000ms
/>
```

**执行流程**：
1. 用户在 edit 模式点击工具栏的 **"▶ 执行验证"** 按钮
2. `WorkflowRunPanel` 弹出，根据工作流的 `inputParameters` 声明自动生成填写表单（支持表单模式 / JSON 编辑器切换）
3. 用户填写入参后点击"发起执行"，IDE 调用 `onTriggerExecution`
4. 获得 `workflowId` 后自动切换到 run 模式，按指数退避调用 `onPollExecution`
5. 加载到 `WorkflowInstance` 后渲染执行状态；到达终态（COMPLETED/FAILED/TIMED_OUT/TERMINATED）后停止轮询

> 未传入 `onTriggerExecution` 时，"执行验证"按钮不渲染，完全向后兼容。

#### 执行验证相关 Props

| 属性名 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `onTriggerExecution` | `(name: string, version: number, input: Record<string, any>) => Promise<{ workflowId: string }>` | — | (可选) 触发工作流执行回调。返回 `workflowId` 后 IDE 自动切换 run 模式。 |
| `onPollExecution` | `(workflowId: string) => Promise<WorkflowInstance \| null>` | — | (可选) 轮询执行状态。返回 `null` 时继续轮询，返回终态实例后停止。 |
| `executionPollInterval` | `number` | `3000` | 初始轮询间隔（ms）。内部使用指数退避，最大退避到 15000ms。 |

### 运行态操作与权限控制 (Runtime Actions)

在运行态下，您可以通过传入 `executionActions` 属性来启用对工作流实例和任务级别的控制操作，并能够开启或限制用户操作权限：

```tsx
<WorkflowIDE
  workflowDef={executionData.workflowDefinition}
  workflowExecution={executionData}
  readOnly={true}
  executionActions={{
    // 全局操作权限控制：若设为 false，则所有操作按钮全部置灰并展示“操作权限受限”
    allowOperations: true, 

    // 工作流级控制
    onPause: (workflowId) => console.log('暂停工作流:', workflowId),
    onResume: (workflowId) => console.log('继续工作流:', workflowId),
    onTerminate: (workflowId) => console.log('终止工作流:', workflowId),
    onRetry: (workflowId) => console.log('重试工作流:', workflowId),
    onRestart: (workflowId, options) => console.log('重启工作流:', workflowId, options),

    // 任务级别操作 — 接收 taskId 以完美适配 Conductor OSS API 的重新运行与跳过
    onRerunFromTask: (workflowId, taskReferenceName, taskId) => {
      console.log(`从指定任务重跑：工作流ID=${workflowId}, 任务引用名=${taskReferenceName}, 任务实例ID=${taskId}`);
    },
    onSkipTask: (workflowId, taskReferenceName, taskId) => {
      console.log(`跳过指定任务：工作流ID=${workflowId}, 任务引用名=${taskReferenceName}, 任务实例ID=${taskId}`);
    }
  }}
/>
```

#### `executionActions` 参数定义

| 参数名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `allowOperations` | `boolean` | (可选) 全局操作权限。默认为 `true`。若传入 `false`，则 ActionBar 及 任务详情面板中的所有执行操作按钮将全部禁用（Opacity 减淡、置灰），并在 Hover 时浮现“操作权限受限”的 Tooltip。 |
| `onPause` | `(workflowId: string) => void` | (可选) 暂停工作流回调 |
| `onResume` | `(workflowId: string) => void` | (可选) 恢复继续工作流回调 |
| `onTerminate` | `(workflowId: string) => void` | (可选) 终止工作流回调 |
| `onRetry` | `(workflowId: string) => void` | (可选) 重试失败工作流回调 |
| `onRestart` | `(workflowId: string, options?: { useLatestDef: boolean }) => void` | (可选) 重新开始运行工作流回调（主按钮为使用最新工作流定义，下拉菜单可选使用执行时的定义） |
| `onRerunFromTask` | `(workflowId: string, taskReferenceName: string, taskId?: string) => void` | (可选) 从指定任务节点重新运行回调。第三个参数 `taskId` 为该任务的实例 ID，对齐 Conductor API `POST /workflow/{workflowId}/rerun` 中 `reRunFromTaskId` 请求体字段。 |
| `onSkipTask` | `(workflowId: string, taskReferenceName: string, taskId?: string) => void` | (可选) 跳过指定任务回调。第三个参数 `taskId` 为该任务实例 ID，对齐 Conductor API `PUT /workflow/{workflowId}/skiptask/{taskReferenceName}` 协议。 |

## 🔗 Ref API (命令式访问)

通过 `ref` 可以在任意时刻主动读取或操作 IDE 状态：

```tsx
import { useRef } from 'react';
import { WorkflowIDE, WorkflowIDERef } from '@yiyi_zhang/reactflow-ui';
import '@yiyi_zhang/reactflow-ui/style.css';

const App = () => {
  const ideRef = useRef<WorkflowIDERef>(null);

  const handleExport = () => {
    const def = ideRef.current?.getWorkflowDef();
    if (def) console.log('当前工作流:', def);
  };

  return (
    <div style={{ height: '100vh' }}>
      <button onClick={() => ideRef.current?.createBlankWorkflow('my_flow')}>新建</button>
      <button onClick={handleExport}>导出</button>
      <button onClick={() => ideRef.current?.save()}>保存</button>
      <WorkflowIDE
        ref={ideRef}
        // 返回 Promise：保存失败时 IDE 不会把这份定义当成已保存的版本
        onSave={async (def) => {
          const res = await fetch('/api/save', { method: 'POST', body: JSON.stringify(def) });
          if (!res.ok) throw new Error(`保存失败：HTTP ${res.status}`);
        }}
        onWorkflowChange={(def) => console.log('changed:', def.name)}
      />
    </div>
  );
};
```

### WorkflowIDERef 方法

| 方法 | 返回值 | 说明 |
| :--- | :--- | :--- |
| `getWorkflowDef()` | `WorkflowDef \| null` | 获取当前最新的工作流定义 |
| `getValidationResults()` | `ValidationResults` | 获取当前校验结果（错误和警告列表） |
| `save()` | `void` | 触发 `onSave` 回调（等同于 Ctrl+S） |
| `createBlankWorkflow(name?)` | `void` | 程序化创建空白工作流并进入编辑模式。可选传入工作流名称，默认为 `'new_workflow'`。调用后画布显示中央 [+] 引导按钮，撤销历史自动清空。 |
| `openApiImport()` | `void` | 打开「导入接口」对话框（OpenAPI / Swagger / Postman / curl）。 |
| `openAiChat()` | `void` | 打开当前实例内置的 AI 对话面板（编辑模式下可用，推荐替代已弃用的 `window` `'open-ai-chat'` 全局事件）。 |
| `markSaved(def?)` | `void` | 把定义记为服务端已保存的版本，不传时取当前编辑中的定义。「执行验证」按名称 + 版本运行已保存的版本，画布与它不同时会提示。通过 `workflowDef` 属性传入的定义（`workflowDefSaved` 不为 `false`）、`onSave` 成功后的定义会自动记为已保存；用其它方式加载服务端定义后调用它（`AiWorkflowIDE` 的 ref 同样提供）。 |

## 📄 从零新建工作流

IDE 支持三种创建工作流的方式，无需预先提供 JSON：

### 方式一：空状态引导面板（内置 UI）

不传 `workflowDef` 即可触发。画布中央会显示引导面板，包含名称输入框和三个操作按钮。

```tsx
<WorkflowIDE
  onSave={handleSave}
  onRequestImport={() => {
    // 打开文件选择器或其他导入逻辑
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = (e) => handleFileUpload(e);
    input.click();
  }}
/>
```

用户点击「空白工作流」后，画布立即进入编辑模式并显示中央 [+] 引导按钮，点击该按钮即可呼出节点选择器添加第一个任务。相比旧版本，新版本移除了冗余的 `START` 和 `END` 虚拟节点，使工作流视图更加聚焦业务逻辑。

### 方式二：命令式 API

通过 ref 在宿主应用任意位置触发：

```tsx
// 例如：在 Header 导航栏中的「新建」按钮
<button onClick={() => ideRef.current?.createBlankWorkflow('order_process')}>
  新建工作流
</button>
```

### 方式三：AI 生成

空状态面板中点击「AI 生成」会自动创建空白工作流并打开 AI 对话面板。用户描述需求后，AI 生成完整 JSON 并一键应用到画布。

也可以通过 `ref` 命令式打开当前实例的 AI 对话面板（推荐，同页多实例下精确打开对应实例）：

```ts
ideRef.current?.openAiChat();
```

> 兼容说明：旧版 `window.dispatchEvent(new CustomEvent('open-ai-chat'))` 仍保留支持（已弃用）；同页挂载多个 `WorkflowIDE` 时，全局事件仅由当前激活（最近交互或聚焦）的实例响应，新代码请统一改用 `ideRef.current?.openAiChat()`。

## 🤖 WorkflowIDE 内置 AI Copilot (智能辅助)

`WorkflowIDE` 集成了基于大模型的智能助手，**仅在编辑模式下可用**。
如果您的用户是**非技术人员**、需要以对话为主的建模体验，请参见下一节的 `AiWorkflowIDE`。

### 启用 AI 服务

`WorkflowIDE` 与 `AiWorkflowIDE` 共用同一套 `aiConfig` 协议适配与 `AgentRunner` 工具链，支持 OpenAI 兼容协议、Anthropic Messages 协议以及生产环境推荐的后端 `transport` 代理模式：

1. **生产环境（推荐 · `transport` 后端代理模式，浏览器零密钥）**:
   ```tsx
   <WorkflowIDE
     aiConfig={{
       apiKey: '',
       transport: { type: 'endpoint', url: '/api/ai/chat' },
     }}
   />
   ```

2. **开发调试（`direct` 直连模式，仅限本地或内部可信环境）**:
   ```tsx
   <WorkflowIDE
     aiConfig={{
       provider: 'auto', // 'openai' | 'anthropic' | 'auto'
       apiKey: 'your-key',
       baseUrl: 'https://api.your-proxy.com/v1', // 可选
       model: 'gpt-4o', // 可选
     }}
   />
   ```

### 核心能力

- **结构化自然语言建模**: 点击右下角「AI 助手」展开侧栏，底层按需懒加载实例级 `AgentRunner`，通过原生工具调用（`patch_workflow` / `replace_workflow`）与语义校验自愈生成变更提案，同时联动画布顶部 Shadow Graph 差异预览。
- **从零创建**: 空状态面板支持直接打开当前实例 AI 助手（或调用 `ideRef.current?.openAiChat()`）从零生成完整工作流，一键采纳或撤销。
- **参数智能提示**: 在节点编辑面板中，输入 `${` 即触发 W-LSP 零延迟上游变量补全；无静态上下文时点击输入框右侧智能提示图标，获取基于结构化工具调用的 JSONPath 建议。
- **AI 参数自动填充**: 节点编辑面板的 `inputParameters` 区域提供「AI 填充」按钮，自动结合工作流入参、W-LSP 推导的上游真实输出字段及 `SchemaRegistry` 任务契约生成完整参数块，发送前自动打码手写敏感凭据并在写回时还原。
- **差异卡片 (Diff Card)**: 变更提案以结构化差异卡片展示，与画布 Shadow Graph 双向同步，支持一键应用或撤销。

> 只读模式和运行态下 AI 助手对话面板不渲染，避免功能混淆。

---

## ✨ AiWorkflowIDE（AI 驱动，面向非技术用户）

`AiWorkflowIDE` 是独立于 `WorkflowIDE` 的第二个核心组件：对话优先、AI 原生的工作流建模界面，
面向不熟悉 Conductor JSON 的业务/运营人员。它与 `WorkflowIDE` 共享底层画布与校验能力，
但交互完全围绕"描述需求 → 审阅方案 → 应用"展开，而非直接拖拽节点。

### 独立子路径导入

`AiWorkflowIDE` 从**独立入口** `@yiyi_zhang/reactflow-ui/ai` 导出，而非主入口。
这样只使用 `WorkflowIDE` 的项目不会在产物中引入 AI 协议适配、工具执行、Mermaid 渲染等代码。

```bash
npm install @yiyi_zhang/reactflow-ui reactflow react react-dom
```

```tsx
import React from 'react';
import { AiWorkflowIDE } from '@yiyi_zhang/reactflow-ui/ai';
import '@yiyi_zhang/reactflow-ui/style.css';

const MyAiWorkflowApp = () => {
  const handleSave = (def) => {
    console.log('保存工作流:', def);
  };

  return (
    <div style={{ height: '100vh', width: '100%' }}>
      <AiWorkflowIDE
        aiConfig={{ apiKey: 'your-key' }} // 最简用法；生产环境建议见下方安全提示
        onSave={handleSave}
      />
    </div>
  );
};
```

### ⚠️ 生产环境安全提示 — 使用 `transport` 代理模式

仅传 `aiConfig={{ apiKey }}` 时（**direct 模式**），密钥会直接留存于终端用户浏览器
并直连大模型服务商 API，**仅适合开发调试或内部可信环境**。

生产环境请通过 `aiConfig.transport` 把请求转发到您自己的后端，密钥、限流、审计都留在后端完成：

```tsx
<AiWorkflowIDE
  aiConfig={{
    apiKey: '',  // direct 模式字段不再需要，可留空
    transport: {
      type: 'endpoint',
      url: '/api/ai/chat',        // 您的后端代理地址
      headers: { 'X-Session-Id': sessionId }, // 可选：附加请求头
    },
  }}
/>
```

后端只需接收统一的 `{ messages, tools, meta }` 请求体，以 SSE 帧
（`data: <JSON StreamEvent>\n\n`）把模型响应转发回来。参考实现（Node/Express，可直接
复用本仓库 `services/ai/protocolAdapter.ts` 中的 `streamOpenAI`/`streamAnthropic` 逻辑）：

```js
app.post('/api/ai/chat', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  // req.body = { messages, tools, meta } —— 在后端持有密钥调用 OpenAI/Anthropic
  for await (const event of callYourLlmProvider(req.body)) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
});
```

如果已有网关/SDK，也可以用 `transport: { type: 'custom', stream: async function* (req, signal) { ... } }`
完全自定义流式实现，直接产出 `StreamEvent`（`text` / `tool_call` / `error` / `done`）。

> 不设置 `transport` 时自动回退为 direct 模式（现状行为，向后兼容）。

### 刷新不丢工作：草稿自动保存

`AiWorkflowIDE` 默认所有状态存于内存，刷新页面会丢失当前编辑。开启 `draftPersist` 后，
workflowDef、对话历史和待确认的 AI 方案会防抖（500ms）自动写入 localStorage；
挂载时若检测到草稿会自动恢复现场，并展示可撤销的横幅"↺ 已恢复 x 分钟前的编辑 · 放弃恢复"。

```tsx
<AiWorkflowIDE
  draftPersist={{ key: 'my-app-ai-workflow-draft' }}
  onDraftChange={(draft) => {
    // 可选：同时（或改为）持久化到您自己的后端
    saveDraftToBackend(draft);
  }}
/>
```

> 仅在未传入 `workflowDef` prop 时生效——加载指定工作流是明确意图，不应被本地草稿覆盖。
> 默认 `draftPersist={false}`，不写宿主页面的 localStorage。

### 与 WorkflowIDE 的关系

两者是姊妹组件而非替代关系：同一 Conductor 后端可以同时集成两者，
分别服务技术编排人员（`WorkflowIDE`）与业务用户（`AiWorkflowIDE`）。

`onTriggerExecution` / `onPollExecution` 两个执行回调在两个组件间**签名完全一致**
（见上文「执行验证」一节），同一份后端适配器可以同时传给 `WorkflowIDE` 和 `AiWorkflowIDE`，
无需为两个组件分别编写适配代码。

完整 Props 列表、`workflowLibrary`（子工作流库）、`customTools`、`validationRules`、
`taskSchemas` 等扩展点，请参考组件源码 `AiWorkflowIDEProps` 的 TSDoc 注释
（IDE 内联提示或 `dist/ai.d.ts`）。

### 多实例安全

同一页面可以挂载多个 `<AiWorkflowIDE>`：每个实例拥有独立的对话历史、待确认提案、
工作流库和自定义工具（`customTools`/`workflowLibrary` 互不影响）。canvas 的
任务图状态（`workflowStore`）目前仍是跨实例共享的单例——多实例场景下建议每个
`AiWorkflowIDE` 各自管理独立的 `workflowDef`/`onWorkflowChange`，避免依赖画布状态
的跨实例隔离。

### AI 行为信任模型

`AiWorkflowIDE` 对"AI 能做什么"划分为三个明确的信任级别，作为产品承诺记录如下
（而非隐式行为）——集成方在决定是否启用某项能力、以及如何审计时可以此为准：

| 级别 | 行为 | 触发工具 | 守门方式 |
| :--- | :--- | :--- | :--- |
| **L-读**（只读） | 读取工作流状态、校验、搜索工作流库 | `get_workflow_state`、`validate_workflow`、`search_workflow_library` | 无需用户确认，随时可执行；`aiPermissions.canEdit=false` 时这是仅存的可用层级 |
| **L-提案**（需人审） | 生成/修改工作流定义 | `replace_workflow`、`patch_workflow` | 永远先展示为待确认的 `ProposalPreviewCard`（业务步骤预览 + diff），用户点击"应用变更"后才写入画布；拒绝或不理会都不产生任何变更 |
| **L-执行**（真实副作用） | 重跑任务、跳过任务、重试整个工作流 | `propose_repair` → `RepairCard` 的执行按钮 | 二次确认（点击后需再次点击"确认"才真正调用 `executionActions`）+ `onAiEvent` 强制记录 `repair:confirmed`/`repair:executed` 两个独立审计事件；`aiPermissions.canRepair=false` 时整层功能不可用 |

**审计事件覆盖**：`onAiEvent` 回调收到的事件类型（`proposal:created/accepted/rejected`、
`repair:proposed/confirmed/executed/dismissed`、`tool:called`、`ai:error` 等，完整列表见
`AiEventType`）覆盖上述全部三层行为，可用于合规审计或行为分析。`ai:error` 事件的
`rawMessage` 字段携带原始错误文本（HTTP 状态码、provider 报错原文等）——这些细节只
经由审计事件提供给集成方，绝不会出现在展示给终端用户的聊天气泡中（用户看到的是
经过人性化处理的两段式提示，见 `services/ai/errorMessages.ts`）。

**外部数据的注入边界**：`workflowLibrary` 的 `description`/`tags` 字段、`customTools`
的执行返回值都会被拼入 system prompt 或对话上下文供模型参考。这些内容来自集成方
配置或工具执行结果，其可信度由**集成方自行把控**——如果 `customTools.execute()`
的返回值可能包含不可信的第三方数据（如外部 API 响应），集成方应自行做好清洗，
避免被模型误解为指令。

**用量可观测**（v0.5.0 新增）：`onAiMetrics`（或 ref 的 `getAiMetrics()`）返回的
`AiMetrics` 除 accept/reject 计数外，新增 `totalPromptTokens`/`totalCompletionTokens`
累计 token 用量，供成本归因使用。这是**尽力而为**的统计——仅当模型服务商在流式
响应中报告了 usage 信息时才会计入（OpenAI 官方及大多数兼容服务支持，部分第三方
代理可能不返回该字段，此时对应轮次不计入用量但不影响正常对话）。

---

## ✏️ 编辑体验 (v0.3.0 新增)

### 全屏表达式/脚本编辑器

编辑模式下，所有代码/表达式字段（INLINE 脚本、JQ 查询、JSON 参数、SWITCH caseExpression、DO_WHILE 循环条件等）右上角出现 **⛶** 按钮，点击展开全屏编辑器：

- 全视口 `textarea`，适合编写复杂脚本
- 顶部工具栏：语言类型徽章、字段标题、**Ctrl+S** 保存、**Esc** 取消
- 底部状态栏实时显示行数、字符数和未保存状态

### 任务引用名实时编辑

`taskReferenceName` 输入框采用"缓冲提交"模式：

- 输入过程中仅更新本地草稿，画布节点**不**实时跳动
- 失焦或按 **Enter** 时一次性提交到 Store，工作流重新解析

### SWITCH 分支管理（页面内 Modal）

点击 SWITCH/Decision 节点打开分支管理菜单，支持：

- **添加分支**：输入条件值（case value），Modal 内确认
- **重命名分支**：✏ 按钮 → Modal 内输入新名称 → 连线标签同步更新
- **删除分支**：× 按钮 → 确认 Modal → 分支及其下任务一并移除

### DO_WHILE 循环体编辑

- 循环体内任意两个任务间的连线支持 **+** 插入新任务
- 支持在第一个任务**之前**插入任务（循环头部添加）
- 支持在循环体末尾追加任务

---

## 👁️ 视图模式 (v0.3.0 新增)

通过工具栏切换三种详情级别：

| 模式 | 说明 |
| :--- | :--- |
| **Business** | 仅展示核心业务节点（HTTP、SIMPLE、SUB_WORKFLOW 等），控制/数据节点折叠为边标签 |
| **Standard** | 业务 + 控制流节点，默认模式 |
| **Developer** | 显示全部节点，SWITCH/DO_WHILE 节点上展示表达式预览 |

---

## 📊 执行结果分析（v0.4.0）

run 模式下工具栏新增 **"📊 分析"** 按钮，点击展开悬浮分析面板：

- **概览卡片**：总任务数、已完成、失败数、总耗时
- **成功率进度条**：直观展示整体执行质量
- **步骤时序表**：按 `startTime` 排序显示所有任务，字段包括状态、耗时、重试次数，点击行高亮对应节点并打开详情面板
- **智能故障诊断**：自动解析 `reasonForIncompletion`，识别 10+ 种错误模式：

| 诊断类别 | 覆盖场景 |
| :--- | :--- |
| 参数问题 | JSONPath 路径不存在、引用为空、类型不匹配 |
| 网络错误 | 连接超时、HTTP 4xx/5xx |
| 认证失败 | 401、token 无效 |
| 任务超时 | TIMED_OUT、超时配置过小 |
| 逻辑错误 | 循环条件表达式异常、INLINE 脚本执行失败 |

- **"去修复"跳转**：每条诊断卡片提供"去修复"按钮，一键切换到 edit 模式并自动选中问题任务，直接定位到对应参数字段

---

## 🏗️ 工作流入参声明（v0.4.0）

`WorkflowDef.inputParameters` 现支持两种格式，完全向后兼容：

```ts
// 旧格式（仍支持）
inputParameters: ['orderId', 'userId', 'amount']

// 新格式（v0.4.0），支持类型、描述、必填、示例值
inputParameters: [
  { name: 'orderId',  type: 'string',  required: true,  description: '订单 ID',  example: 'ORD-001' },
  { name: 'userId',   type: 'string',  required: true,  description: '用户 ID' },
  { name: 'amount',   type: 'number',  required: false, description: '金额（元）', example: 99.9 },
  { name: 'metadata', type: 'object',  required: false, description: '附加元数据' },
]
```

新格式的好处：
- `WorkflowRunPanel` 会根据 `type` 自动渲染合适的输入控件（文本/数字/布尔选择器/JSON textarea）
- `required: true` 的字段会在表单中标注 `*` 并在执行时进行必填校验
- `example` 值会作为输入框的 placeholder 展示

可在 **工作流设置 → 参数配置** Tab 中通过可视化编辑器管理，也可直接在 JSON 中编写。

---

## 🌟 v1.0.0 下一代 IDE 核心能力说明

### 1. 确定性工作流语言服务 (W-LSP) 与数据血缘图谱
- **`${` 零延迟智能补全 (`ParameterSuggester`)**：在节点配置抽屉任意参数或表达式框中输入 `${` 时，自动基于 DAG 拓扑计算当前节点的严格上游祖先节点，融合运行态真实输出、沙箱 Mock 数据、`TaskSchema`、节点配置自省与类型默认字段弹出补全列表，并展示 `⚡ 实时值预览`。
- **画布数据血缘图谱 (`🔗 数据血缘`)**：点击右上角胶囊工具栏的 **`🔗 数据血缘`**，画布自动渲染跨节点参数引用的蓝色动态虚线连线 (`🔗 taskRef.output.field`)；选中任意节点时自动聚焦与该节点直接关联的上下游数据流。
- **跨节点安全引用重构 (`refactorTaskReferenceName`)**：在节点详情抽屉修改 `taskReferenceName` 并回车/失焦提交时，自动重写全图所有下游节点对该引用名的 `${oldRef...}` 表达式引用。

### 2. 浏览器本地确定性沙箱试跑 (`⚡ 沙箱试运行 | 🧪`) 与时间旅行调试器
- **一键 0ms 极速试跑 (`⚡ 沙箱试运行`)**：无需后端服务，在浏览器本地直接按拓扑与条件表达式推演整条工作流（支持 `SWITCH` 真实条件路由、`FORK_JOIN` 并发波次耗时、`DO_WHILE` 多轮迭代、`INLINE` 脚本求值）。
- **人工模拟数据配置台 (`🧪`)**：
  - **工作流全局入参 (`workflow.input`)**：自动扫描显式入参声明与全图隐式引用的 `${workflow.input.xxx}`，生成可编辑 JSON 模板。
  - **节点级 Mock 与故障注入**：可为任意节点覆写 Mock Output JSON、模拟执行耗时 (`durationMs`)、强制指定 `SWITCH` 命中分支，或注入 `FAILED` / `TIMED_OUT` 异常以验证容错分支。
- **并发甘特瀑布流与时间旅行回放 (`📊 瀑布流回放`)**：
  - 运行态底部展开并发甘特图，直观定位慢节点与并行瓶颈。
  - 拖动**时间旅行滑块 (`Time-Travel Scrubber`)** 或点击 `0.5x / 1x / 2x` 倍速播放，画布节点与边按毫秒级时间轴实时回放历史状态。
  - 点击右上角工具栏 **`✏️ 返回编辑`** 可随时一键退出试跑回到编排画布。

### 3. 画布内联 AI 微调 (`Cmd+K`) 与双向实时分屏 JSON 同步
- **画布内联 AI 微调 (`⌘K AI微调`)**：选中节点或按下 `Cmd+K` / `Ctrl+K` 即可原位唤起 AI 指令浮层，配合 **👻 Shadow Graph** 预览新增/修改/移除节点。
- **双向实时分屏 JSON (`{ } JSON`)**：点击左下角控制中心的 **`{ } JSON`** 展开双栏分屏编辑器，代码修改 300ms 防抖实时驱动画布重绘，画布编辑亦实时同步回 JSON。
- **三级语义缩放 (`Semantic Zoom LOD`)**：缩放画布时自动在 **宏观色块 (`<0.55x`) / 标准卡片 (`0.55x~1.15x`) / 微距参数透视 (`>1.15x`)** 之间平滑切换。

---

## 🛠️ TypeScript 支持与编程式 API

本库提供完整的 TypeScript 类型定义，并导出底层的 **W-LSP 语言服务** 与 **浏览器本地沙箱引擎** 供宿主应用直接调用：

```tsx
import {
  // 核心组件与类型
  WorkflowIDE,
  WorkflowIDERef,
  WorkflowIDEProps,
  WorkflowDef,
  TaskDef,
  WorkflowInputParam,
  WorkflowInstance,
  AIServiceConfig,
  ExecutionActions,
  RestartOptions,
  ViewMode,
  RunState,
  WorkflowExecutionInput,
  parseWorkflowInputParams,

  // v1.0.0 新增：W-LSP 工作流语言服务与数据血缘 API
  getCompletionItems,
  buildDataFlowGraph,
  refactorTaskReferenceName,
  getUpstreamAncestors,
  inferTaskOutputSchema,
  WlspCompletionItem,
  DataFlowGraph,
  DataFlowEdge,
  InferredField,
  UpstreamTaskInfo,

  // v1.0.0 新增：浏览器本地确定性沙箱引擎 API
  executeLocalSandboxDryRunAsync, // v1.3.1：真实执行 INLINE / JQ / SWITCH / DO_WHILE 等，推荐
  executeLocalSandboxDryRun,      // 同步旧接口：不执行脚本，相关任务标为未执行
  buildDefaultWorkflowMockInput,
  generateDefaultTaskOutputPreview,
  runJq,
  createWorkerScriptEvaluator,
  SandboxDryRunOptions,
  SandboxAsyncOptions,
  TaskMockOverride,
} from '@yiyi_zhang/reactflow-ui';
```

---

## 📋 版本历史

### v1.0.0 (GA 正式版)

**四大核心支柱架构**
- **支柱一（W-LSP & 数据血缘）**：0ms 确定性 `${` 变量自动补全（五源 Schema 推断 + 实时值预览 + `document.body` Portal 自适应防遮挡）、画布级 `🔗 数据血缘` 动态虚线图谱、`taskReferenceName` 跨节点安全重构。
- **支柱二（本地确定性沙箱 & 时间旅行调试）**：0ms 浏览器本地沙箱引擎 (`localSandboxEngine`)、`🧪 人工模拟数据与故障注入配置台` (`SandboxConfigModal`)、`📊 并发甘特瀑布流与时间旅行回放` (`ExecutionWaterfallPanel`)、`DO_WHILE` 循环迭代切片器 (`LoopIterationPill`)、支持搜索与一键复制 JSONPath 的 `StructuredJsonViewer`。
- **支柱三（画布原生 AI Co-Pilot & Shadow Graph）**：`Cmd+K` 画布内联微调浮层 (`InlineCanvasCopilot`)、Shadow Graph 架构级 Diff 预览与部分采纳、零外部依赖的 Dagre 原生 SVG 流程图渲染器（移除 60MB+ `mermaid` 依赖）。
- **支柱四（双向实时代码同步 & 语义级缩放 & 统一工具栏）**：300ms 防抖双向实时分屏 JSON 编辑器 (`JsonPreviewPanel`)、三级语义缩放 (`Semantic Zoom LOD`)、右上角统一毛玻璃胶囊工具栏 (`ActionBar` + `ModeSlider` + `✏️ 返回编辑`)。

### v0.5.0-beta.0

- 新增独立 `/ai` 子路径入口 (`@yiyi_zhang/reactflow-ui/ai`) 与 `<AiWorkflowIDE />` 双栏 AI 原生工作台
- 支持多模型协议适配、生产级 `endpoint` / `custom` 传输层反转、子工作流分层复用库 (`L1/L2/L3`)、自定义工具注册表、规则引擎、Schema 注册表与本地草稿自动恢复 (`draftPersist`)

### v0.4.0

**新功能**
- **P4.1 AI 参数自动填充**：TaskDetailPanel 新增"✨ AI 填充"按钮，根据任务类型与上下文一键生成 inputParameters，diff 预览后应用
- **P4.2 执行验证闭环**：
  - 新增 `onTriggerExecution` / `onPollExecution` / `executionPollInterval` Props
  - edit 模式工具栏新增"▶ 执行验证"按钮，弹出 `WorkflowRunPanel` 入参填写面板
  - `WorkflowRunPanel` 支持表单模式（基于 `WorkflowInputParam` 声明）/ JSON 编辑器双模式
  - 触发执行后指数退避轮询，自动切换 run 模式展示实时状态
  - `WorkflowSettingsPanel` 参数配置 Tab 升级为可视化入参编辑器（支持 type/required/description/example）
- **P4.3 执行结果分析**：
  - run 模式工具栏新增"📊 分析"按钮
  - 新增 `ExecutionSummaryPanel`：执行概览卡片、步骤时序表、智能故障诊断（10+ 错误模式）
  - 诊断卡片"去修复"按钮：一键切换 edit 模式并选中问题任务
- 新增 `WorkflowInputParam` 结构化类型，`WorkflowDef.inputParameters` 向后兼容 `string[]` 格式

### v0.3.0

**新功能**
- 全屏表达式/脚本编辑器（含 Ctrl+S、Esc、行数/字符数状态栏）
- SWITCH 分支重命名（页面内 Modal，替代 window.prompt）
- DO_WHILE 循环体首位插入任务
- Business / Standard / Developer 三级视图模式
- 模拟执行（Simulation）演示

**体验优化**
- 任务引用名输入缓冲提交，避免逐字符刷新
- 切换工作流自动 Fit View（延迟 50ms 等待渲染完成）
- 编辑/只读模式连线改为静态实线（运行态保留动画）
- 节点边框及阴影加深，深色模式下更清晰
- 校验徽章（❗⚠️）仅在编辑模式显示
- AI 助手仅在编辑模式渲染

**缺陷修复**
- 编辑模式循环体内连线「+」按钮不显示
- SWITCH 非 default 分支条件值无法修改
- 蛇形布局在编辑/只读模式行为不一致（plusNode 计入节点数导致错误触发）
- 任务唯一引用名输入框每次仅能键入一个字符
- 运行态 ExecutionTaskPanel 样式与 TaskDetailPanel 对齐

### v0.2.0

- 运行态操作：暂停、继续、终止、重试、重启、从指定任务重跑、跳过任务
- `allowOperations` 全局操作权限开关
- DO_WHILE 循环体容器化渲染（ReactFlow sub-nodes）
- AI 差异卡片（Diff Card）
- 视图详情级别初版


