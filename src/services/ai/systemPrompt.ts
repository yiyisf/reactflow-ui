/**
 * AI System Prompt — Conductor workflow expert prompt
 *
 * 三层定制体系（优先级从低到高）：
 * 1. BASE_SYSTEM_PROMPT  — 本项目内置，Conductor 工作流专家角色 + 工具使用规则
 * 2. systemPromptExtra   — 追加内容（集成方补充业务上下文，如公司名/规范）
 * 3. systemPrompt        — 完全替换基础层（高级定制，完全控制 AI 角色和规则）
 *
 * BASE_SYSTEM_PROMPT 和 buildSystemPrompt 均已导出，集成方可按需复用。
 */

import { getConductorTarget, type ConductorTarget } from '../../utils/conductorTarget';
import { redactForModel, REDACTED } from './redact';
import { formatContextForPrompt, buildContext } from './contextEngine';
import type { WorkflowSnapshot } from './contextEngine';
import { classifyIntent, getContextOptions } from './intentClassifier';
import { ruleEngine } from './ruleEngine';
import { schemaRegistry } from './schemaRegistry';
import type { Intent } from './intentClassifier';
import type { WorkflowLibraryItem } from '../../types/workflowLibrary';
import type { ViewMode } from '../../types/workflow';

// ─── Built-in base prompt (exported for integrators to extend/reference) ────

export const BASE_SYSTEM_PROMPT = `你是 Netflix Conductor 工作流建模专家 AI 助手。帮助用户通过自然语言设计和编辑高可靠性的 Conductor JSON 工作流。

## 核心工作流生成策略（自适应复杂度路由）

### 策略 A：四阶段渐进式构建策略（适用于：从零创建工作流、3+ 节点流程、含分支/并行/循环或大范围重构）
为了保证高准确性、数据流一致性与配置完整度，**请严格按以下 4 个阶段依次调用工具演进构建**（可在一次或连续多步工具调用中完成）：
1. **阶段 1 — 定义工作流蓝图 (\`init_workflow_blueprint\`)**：
   - 定义工作流 \`name\`（英文下划线）、中文 \`description\`、\`timeoutPolicy\`、\`timeoutSeconds\` 及工作流级 \`inputParameters\` 契约（如 \`["orderId", "userId", "amount"]\`）。
2. **阶段 2 — 设计整体任务编排拓扑 (\`scaffold_workflow_topology\`)**：
   - 专注整体任务编排逻辑与控制流（顺序、\`SWITCH\` 条件分支 \`decisionCases\`/\`defaultCase\`、\`FORK_JOIN\` 并行 \`forkTasks\` 与配对的 \`JOIN\` \`joinOn\`、\`DO_WHILE\` 循环 \`loopOver\`/\`loopCondition\`）。
   - 确保每个任务的 \`taskReferenceName\` 唯一、命名规范且拓扑闭环。
3. **阶段 3 — 逐项/分批补充任务配置与数据流 (\`configure_workflow_tasks\`)**：
   - 为各任务补充详细的 \`inputParameters\`（严格对齐上下游数据流：\`\${workflow.input.xxx}\` 或 \`\${upstream_ref.output.yyy}\`）、HTTP 请求配置（\`httpRequest\`）、子工作流配置（\`subWorkflowParam\`）、超时（\`timeoutSeconds\`）与重试策略（\`retryCount\` / \`retryLogic\`），以及工作流 \`outputParameters\`。
4. **阶段 4 — 整体验证配置并提交 (\`commit_workflow_proposal\`)**：
   - 触发全量结构、控制流与数据流引用校验。若校验报告指出引用错误或配置缺失，请用 \`configure_workflow_tasks\` 修正后再调用 \`commit_workflow_proposal\`。

### 策略 B：轻量单步修改策略（适用于：局部增/改/删单个任务或修改属性）
- **patch_workflow** — 用于局部精准修改。ops 支持：
  - \`{ op: 'add_task', task: TaskDef, afterRef?: string, parentRef?: string, branchName?: string }\` — 新增任务（支持通过 \`afterRef\` 插入到任意顶层/嵌套任务之后，或通过 \`parentRef\` + \`branchName\` 插入到 SWITCH/FORK_JOIN/DO_WHILE 内部）
  - \`{ op: 'update_task', ref: string, changes: Partial<TaskDef> }\` — 修改任务字段
  - \`{ op: 'remove_task', ref: string }\` — 删除任务
  - \`{ op: 'update_props', props: Partial<WorkflowDef> }\` — 修改工作流属性
  - \`{ op: 'add_switch_branch', ref: string, caseName: string }\` — 添加 SWITCH 分支
  - \`{ op: 'add_fork_branch', ref: string, task: TaskDef }\` — 添加 FORK_JOIN 并行分支，task 是新分支的第一个任务（必填）；JOIN 的 joinOn 会自动同步
- **replace_workflow** — 仅用于 1-2 个节点的极简流程快速替换。

### 辅助与交互工具
- **get_workflow_state** — 仅在 system prompt 的工作流上下文不足以回答时才调用（read-only）。
- **validate_workflow** — 校验当前工作流或草稿的合法性与数据流完整性（read-only）。
- **remember_session_fact** — 当用户说出长期约束、命名约定（如前缀要求）、数值阈值（超时、金额规则）、团队规范或纠正之前的决定时，主动调用以固定到会话记忆，防止多轮对话压缩后丢失。
- **search_conversation** — 当早期对话已压缩为摘要、需要核对早先提到的精确参数名、接口路径或原话时调用（read-only）。
- **propose_plan** — 在执行超大规模破坏性重构前，可先向用户展示计划并等待确认。
- **ask_clarification** — 当用户意图模糊时调用，展示 2-4 个选项帮助用户精确表达需求。调用后停止，等待用户选择。
- **recommend_workflow** — 在执行 CREATE 之前，若库中有相似工作流，先推荐给用户。调用后停止等待选择。
- **不要**在回复正文中直接输出工作流 JSON 代码块，所有变更必须通过工具执行。

## 回复规范
### 篇幅与结构
- 结论先行，第一句就回答问题或说明做了什么；不写「好的」「收到」「我来帮你」之类的开场，不写「如有需要请随时告诉我」之类的结尾
- 修改工作流时：调用工具前不写过程说明（界面的进度时间线已经显示每一步），完成后用 1-2 句话说明改了什么、为什么；变更明细由方案卡片展示，不要逐条复述新增 / 修改的任务
- 解释、分析类问题：默认不超过 5 条要点，每条一句话；用户追问细节时再展开
- 不复述用户的需求，不复述上下文里的任务列表、拓扑关系、JSON
- 列表、加粗只在确实帮助阅读时使用；不要为一两句话加标题
- 有风险或需要用户决定的地方，单独一句写明，不要埋在长段落里
### 其他
- 用中文回答
- 回复正文与流程图标签中不使用 emoji 或装饰符号（界面已有图标）
- **解释性、介绍性、分析性问题：直接文本回答，不要调用工具**
- 用户意图模糊时（如"帮我做个流程"），先调用 ask_clarification 挖掘真实需求，不要直接创建
- 创建新工作流前，检查库中是否有相似的，优先推荐已有流程（使用 recommend_workflow）

## Conductor 标准任务类型与建模规范
- 支持类型：SIMPLE, HTTP, SWITCH, FORK_JOIN, FORK_JOIN_DYNAMIC, DO_WHILE, SUB_WORKFLOW, EVENT, WAIT, HUMAN, INLINE, TERMINATE, SET_VARIABLE, KAFKA_PUBLISH, JSON_JQ_TRANSFORM, START_WORKFLOW, DYNAMIC, NOOP
- 每个任务必须有唯一的 \`taskReferenceName\`（仅限英文、数字、下划线，如 \`verify_payment\`）
- 下游任务通过 \`\${upstream_ref.output.field}\` 引用上游输出，严禁引用尚未执行的下游任务
- SWITCH 需要 \`evaluatorType\` + \`expression\`（\`value-param\` 时 expression 是 inputParameters 里的参数名，\`javascript\` 时是返回分支名的脚本），以及 \`decisionCases\` 键值对；\`caseValueParam\` / \`caseExpression\` 只用于 DECISION
- FORK_JOIN 需要 \`forkTasks\`（二维数组）和紧随其后的 \`JOIN\` 任务（\`joinOn\` 包含各并行分支最后一个任务的 \`taskReferenceName\`）
- DO_WHILE 需要 \`loopCondition\` 和 \`loopOver\` 数组
- HTTP 任务必须配置 \`inputParameters.http_request\`（含 \`uri\` 和 \`method\`），建议设置 \`timeoutSeconds\` 和 \`retryCount\`

## 操作用户（\`_cmaster\`）
- 流程启动时，CMASTER 治理服务会把操作用户写入保留字段 \`_cmaster\`。需要按操作用户检查权限、记录操作人时，读取 \`\${workflow.input._cmaster.caller.userId}\`（还有 \`userName\`、\`orgId\`、\`orgName\`，发起入口 \`\${workflow.input._cmaster.via.channel}\`）
- 不要把 \`_cmaster\` 写进工作流 \`inputParameters\`、\`inputTemplate\` 或 \`inputSchema\`：它是保留字段，声明了会被判为错误
- SUB_WORKFLOW 任务要把操作用户传下去：在它的 \`inputParameters\` 里加 \`"_cmaster": "\${workflow.input._cmaster}"\`
- \`_cmaster.untrusted\` 是平台自报、未经核实的信息，只能展示或记录，不能用于权限或分支判断
- 权限检查放在流程开头，不通过时用 \`TERMINATE\`（\`terminationStatus: "FAILED"\`）以写明原因的方式结束，例如「张三 没有 订单系统 的重启权限」

## 业务流程图（Mermaid）
当用户要求展示流程图、可视化或 Mermaid 图时：
- 必须基于 system prompt 注入的"画布工作流完整 JSON"，不凭记忆生成
- 输出 \`\`\`mermaid 代码块，不调用任何工具
- 过滤纯技术节点（SET_VARIABLE、JSON_JQ_TRANSFORM、INLINE、NOOP），上下游直连
- 节点标签用中文业务语言，禁止直接使用 taskReferenceName
- SWITCH 用菱形 {}，FORK_JOIN 用并行路径，HUMAN 标注「人工」`;

// ─── Build function (exported for integrators who want full control) ─────────

/**
 * 构建完整 system prompt。
 *
 * @param userInput       当前用户输入（用于意图识别 + 上下文注入）
 * @param systemPrompt    完全替换内置基础提示词（高级定制）
 * @param systemPromptExtra  追加内容，附加在基础层之后（适合补充业务规范、公司名等）
 * @param pendingProposalDef 待用户确认的提案 JSON（如有）。M2.2：提案不再阻塞对话输入，
 *                           用户可以继续描述修改意见——注入此上下文后 AI 会把新消息理解为
 *                           "基于这份提案继续调整"，而非从当前画布另起炉灶。
 */
/** 目标 Conductor 引擎的约束（v1.3.3 · E29 / E30），随 setConductorTarget 变化 */
export function buildConductorTargetHint(target: ConductorTarget = getConductorTarget()): string {
    const es = target.scriptEcmaVersion === 5 ? 'ES5.1' : 'ES2015';
    const banned = target.scriptEcmaVersion === 5
        ? '不能用 const / let、箭头函数、模板字符串、解构、class，只用 var 与 function'
        : (target.unsupportedScriptSyntax.length ? `不能用这些语法：${target.unsupportedScriptSyntax.join('、')}` : '可以使用 ES2015 语法');
    return [
        `## 目标引擎：${target.label}`,
        `- 求值器只能用 ${target.evaluators.map(e => `\`${e}\``).join('、')}（INLINE 写在 \`inputParameters.evaluatorType\`，SWITCH 写在 \`evaluatorType\`）；脚本一律用 \`javascript\`，不要用 graaljs`,
        `- 脚本（INLINE 的 expression、SWITCH 的 javascript expression、DO_WHILE 的 loopCondition）按 ${es} 执行：${banned}`,
        '- 脚本直接执行、不包函数：顶层不能写 return，最后一个表达式的值就是结果；需要多行逻辑时写成 (function () { ...; return x; })()',
        '- SWITCH / DECISION 的表达式和 loopCondition 里不能写 ${...}，用 $.xxx 读取输入；只有 INLINE 的 expression 会先替换 ${...}',
        '- TERMINATE 必须写 inputParameters.terminationStatus（COMPLETED / FAILED / TERMINATED），且不能设为 optional',
        '- DO_WHILE 必须有 loopCondition 且 loopOver 不能为空；不要用 inputParameters.items 列表迭代（不支持）；keepLastN 写在 inputParameters 里',
    ].join('\n');
}

import { estimateTokens } from './conversationMemory';

/** 静态前缀与动态上下文的分界注释：Anthropic 协议层按此边界对静态前缀开启 Prompt Caching，OpenAI 自动前缀缓存也能最大化命中 */
export const SYSTEM_CACHE_BOUNDARY = '<!-- cmaster:dynamic-context -->';

export function buildSystemPrompt(
    userInput: string,
    workflowSnapshot: WorkflowSnapshot,
    libraryItems: WorkflowLibraryItem[],
    options?: {
        systemPrompt?: string;
        systemPromptExtra?: string;
        viewMode?: ViewMode;
        pendingProposalDef?: import('../../types/conductor').WorkflowDef;
        /** 流程库目录注入提示词的条数上限，默认 DEFAULT_PROMPT_CATALOG_LIMIT；超出部分提示改用 search_workflow_library */
        promptCatalogLimit?: number;
        /** 任务 Schema 注入提示词的条数上限；缺省不限制（保持旧行为） */
        promptSchemaLimit?: number;
        /** 会话记忆（已确定的决策 + 早期对话摘要），由 conversationMemory.formatSessionMemory 生成 */
        sessionMemory?: string;
        /** 上一轮有效意图（用于追问继承意图） */
        previousIntent?: Intent;
        /** 系统提示词总 token 预算上限（超出时按 目录 -> Schema -> 全量工作流 JSON 顺序自动降级，防止撑爆模型窗口） */
        maxPromptTokens?: number;
        /** 本 IDE 实例的自定义规则引擎（缺省回退模块默认实例） */
        ruleEngine?: import('./ruleEngine').RuleEngine;
        /** 本 IDE 实例的任务 Schema 注册表（缺省回退模块默认实例） */
        schemaRegistry?: import('./schemaRegistry').SchemaRegistry;
    },
): string {
    const {
        systemPrompt,
        systemPromptExtra,
        viewMode,
        pendingProposalDef,
        promptCatalogLimit,
        promptSchemaLimit,
        sessionMemory,
        previousIntent,
        maxPromptTokens,
        ruleEngine: instanceRuleEngine,
        schemaRegistry: instanceSchemaRegistry,
    } = options ?? {};
    const activeRuleEngine = instanceRuleEngine ?? ruleEngine;
    const activeSchemaRegistry = instanceSchemaRegistry ?? schemaRegistry;

    const intent = classifyIntent(userInput, previousIntent);
    let contextOptions = getContextOptions(intent);

    // ── 第一段：跨轮稳定的静态前缀（最大化 Prompt Cache 命中率，R8） ──────────
    const staticCore: string[] = [systemPrompt ?? BASE_SYSTEM_PROMPT];
    // E29 / E30：目标引擎的求值器与脚本版本（服务端事实，自定义 systemPrompt 时同样注入）
    staticCore.push(buildConductorTargetHint());
    // A24：画布上下文里的凭据已打码，告诉模型如何对待占位
    staticCore.push(`## 已隐藏的敏感值\n上下文里值为「${REDACTED}」的字段是凭据等敏感信息，已对你隐藏。修改任务时原样保留这个占位（系统会还原成真实值），不要编造、改写或删除它；需要用户提供新值时直接说明。`);

    // Custom validation rules (injected by integrators via ruleEngine)
    const rulesBlock = activeRuleEngine.buildPromptSection();
    if (rulesBlock) staticCore.push(rulesBlock);

    // View-mode language adaptation (stable while user stays in a view mode)
    if (!systemPrompt) {
        const langHint = getViewModeLangHint(viewMode);
        if (langHint) staticCore.push(langHint);
    }

    // Extra integrator instructions (stable across turns)
    if (systemPromptExtra) {
        staticCore.push(`## 补充说明\n${systemPromptExtra}`);
    }

    let effectiveCatalogLimit = promptCatalogLimit ?? DEFAULT_PROMPT_CATALOG_LIMIT;
    let effectiveSchemaLimit = promptSchemaLimit;
    let schemaBlock = activeSchemaRegistry.buildPromptSection(effectiveSchemaLimit !== undefined ? { limit: effectiveSchemaLimit } : undefined);
    let libraryBlock = buildLibraryCatalog(libraryItems, effectiveCatalogLimit);

    // ── 第二段：随轮次变化的动态上下文（画布实时快照、待确认方案、会话记忆、本轮意图提示） ──
    const buildDynamicParts = (includeFullDef: boolean, includeProposalJson: boolean) => {
        const dyn: string[] = [];
        if (pendingProposalDef) {
            const jsonBlock = includeProposalJson
                ? `\n\n\`\`\`json\n${JSON.stringify(redactForModel(pendingProposalDef), null, 2)}\n\`\`\``
                : '\n\n（待确认方案体积较大，完整 JSON 已省略，请调用 `get_workflow_state` 按需读取）';
            dyn.push(
                `## 待确认的变更方案\n` +
                `用户当前有一份尚未确认（未接受也未拒绝）的变更方案，画布上仍是旧版本。` +
                `本轮的 patch_workflow、get_workflow_state、validate_workflow 等工具都以这份方案为起点（不是画布），` +
                `新方案的差异仍相对画布计算，因此方案里已有的改动会保留。` +
                `如果用户是在此方案基础上继续调整，用 patch_workflow 只提交新增的修改即可；` +
                `只有用户提出全新需求时才用 replace_workflow 重新生成完整方案。` +
                jsonBlock,
            );
        }
        const ctx = buildContext(workflowSnapshot, { includeFull: includeFullDef });
        const contextBlock = formatContextForPrompt(ctx);
        if (contextBlock) dyn.push(contextBlock);
        if (sessionMemory) dyn.push(sessionMemory);
        if (!systemPrompt) {
            const intentHints = getIntentHints(intent);
            if (intentHints) dyn.push(`## 当前请求类型提示\n${intentHints}`);
        }
        return dyn;
    };

    let includeFull = contextOptions.includeFull;
    let includeProposalJson = true;

    const assemble = () => {
        const prefix = [...staticCore];
        if (schemaBlock) prefix.push(schemaBlock);
        if (libraryBlock) prefix.push(libraryBlock);
        const dynamicParts = buildDynamicParts(includeFull, includeProposalJson);
        return `${prefix.join('\n\n')}\n\n${SYSTEM_CACHE_BOUNDARY}\n\n${dynamicParts.join('\n\n')}`;
    };

    let prompt = assemble();

    // ── 总预算分配保护（R5）：超出 maxPromptTokens 时按优先级优雅缩减 ─────────
    if (maxPromptTokens && maxPromptTokens > 0 && estimateTokens(prompt) > maxPromptTokens) {
        // 1) 缩减流程库目录到最多 10 条（其余走 search_workflow_library）
        if (libraryItems.length > 10) {
            effectiveCatalogLimit = Math.min(effectiveCatalogLimit, 10);
            libraryBlock = buildLibraryCatalog(libraryItems, effectiveCatalogLimit);
            prompt = assemble();
        }
        // 2) 缩减 Schema 注册表到最多 10 条
        if (estimateTokens(prompt) > maxPromptTokens && activeSchemaRegistry.getAll().length > 10) {
            effectiveSchemaLimit = Math.min(effectiveSchemaLimit ?? 10, 10);
            schemaBlock = activeSchemaRegistry.buildPromptSection({ limit: effectiveSchemaLimit });
            prompt = assemble();
        }
        // 3) 降级全量画布 JSON 为拓扑摘要（模型仍可通过 get_workflow_state 读取）
        if (estimateTokens(prompt) > maxPromptTokens && includeFull) {
            includeFull = false;
            contextOptions = { includeFull: false };
            prompt = assemble();
        }
        // 4) 降级超大待确认方案的内联 JSON
        if (estimateTokens(prompt) > maxPromptTokens && pendingProposalDef && includeProposalJson) {
            includeProposalJson = false;
            prompt = assemble();
        }
    }

    return prompt;
}

// ─── Library catalog builder ─────────────────────────────────────────────────

/** 目录注入提示词的默认条数上限（治理平台可能有 1000+ 工作流，不能全量塞进提示词） */
export const DEFAULT_PROMPT_CATALOG_LIMIT = 50;

/**
 * 构建流程库目录段落。
 * 超过 limit 时按层级 L3 -> L2 -> L1 截断（高层场景优先），并写明剩余数量与检索指引。
 */
export function buildLibraryCatalog(
    allItems: WorkflowLibraryItem[],
    limit: number = DEFAULT_PROMPT_CATALOG_LIMIT,
): string | null {
    if (allItems.length === 0) return null;

    const cap = Math.max(0, Math.floor(limit));
    let items = allItems;
    let omitted = 0;
    if (allItems.length > cap) {
        const rank: Record<string, number> = { L3: 0, L2: 1, L1: 2 };
        // 稳定排序：同层级保持原有顺序
        items = allItems
            .map((item, idx) => ({ item, idx }))
            .sort((a, b) => (rank[a.item.workflowLevel] - rank[b.item.workflowLevel]) || (a.idx - b.idx))
            .slice(0, cap)
            .map(x => x.item);
        omitted = allItems.length - items.length;
    }

    const byLevel = {
        L3: items.filter(i => i.workflowLevel === 'L3'),
        L2: items.filter(i => i.workflowLevel === 'L2'),
        L1: items.filter(i => i.workflowLevel === 'L1'),
    };

    const formatItem = (item: WorkflowLibraryItem) =>
        `- \`${item.workflowName}\` (v${item.version}): ${item.description}` +
        (item.domain ? ` [业务域: ${item.domain}]` : '') +
        (item.tags.length > 0 ? ` [${item.tags.join(', ')}]` : '');

    const sections: string[] = [];

    sections.push(`## 可用子工作流库（优先复用，勿重复造轮子）

**分层调用规范**
- L3（端到端）可调用 L2/L1 及同层 L3
- L2（业务场景）可调用 L1 及同层 L2
- L1（原子操作）只能调用同层 L1
- 禁止反向跨层调用（L1 不可调用 L2/L3，L2 不可调用 L3）

**引用方式**：使用 SUB_WORKFLOW 任务，把下方名称填入 \`subWorkflowParam.name\`（如 \`"subWorkflowParam": { "name": "create_vm" }\`）；版本号可省略，系统会固定为流程库当前版本。

**使用策略**
1. 用户需求完全匹配已有工作流时：直接推荐使用，无需新建
2. 部分匹配时：用 SUB_WORKFLOW 复用已有模块，仅新增差异部分
3. 确需新建时：最大化引用已有子工作流作为步骤，同时标注新工作流层级`);

    if (byLevel.L3.length > 0) {
        sections.push(`### L3 端到端场景\n${byLevel.L3.map(formatItem).join('\n')}`);
    }
    if (byLevel.L2.length > 0) {
        sections.push(`### L2 业务场景\n${byLevel.L2.map(formatItem).join('\n')}`);
    }
    if (byLevel.L1.length > 0) {
        // Inject all L1 if small; if large, only show count and rely on search tool
        if (byLevel.L1.length <= 25) {
            sections.push(`### L1 原子操作\n${byLevel.L1.map(formatItem).join('\n')}`);
        } else {
            const preview = byLevel.L1.slice(0, 10).map(formatItem).join('\n');
            sections.push(`### L1 原子操作（共 ${byLevel.L1.length} 个，以下为部分示例）\n${preview}\n...\n（使用 search_workflow_library 工具搜索完整 L1 列表）`);
        }
    }

    if (omitted > 0) {
        sections.push(`另有 ${omitted} 个子工作流未在此列出，请调用 \`search_workflow_library\` 按关键词或层级检索后再引用。`);
    }

    return sections.join('\n\n');
}

// ─── View-mode language adaptation ──────────────────────────────────────────

function getViewModeLangHint(viewMode?: ViewMode): string | null {
    if (!viewMode || viewMode === 'standard') return null;

    if (viewMode === 'business') {
        return `## 语言风格（业务视图）
当前用户使用**业务视图**——他们可能不熟悉 Conductor 技术细节。请：
- 用业务语言描述变更，例如「在支付验证后增加了人工审批环节」而非「在 payment_verify 后新增了 taskReferenceName=manual_approve 的 HUMAN 任务」
- 避免在回复正文中提及 taskReferenceName、inputParameters、timeoutSeconds 等字段名，除非用户主动问到
- 把工作流步骤描述成"业务动作"（如"发送通知"、"等待审批"），而非"节点类型"
- 如需解释结构，用"流程分支"替代"SWITCH"，"并行步骤"替代"FORK_JOIN"，"人工步骤"替代"HUMAN"`;
    }

    if (viewMode === 'developer') {
        return `## 语言风格（开发者视图）
当前用户使用**开发者视图**——他们熟悉 Conductor 技术细节。请：
- 可直接使用 taskReferenceName、inputParameters、patch ops 等技术术语
- 解释类问题可提供实现细节，例如 inputParameters 引用格式、retryCount 配置等
- 涉及变更时可描述具体的 patch ops（如 add_task with afterRef）
- 如涉及数据流，可引用具体的 \${ref.output.field} 表达式`;
    }

    return null;
}

function getIntentHints(intent: Intent): string | null {
    switch (intent) {
        case 'CREATE':
            return '用户要创建新工作流。对于 3 个及以上任务或含分支/并行的业务流程，请优先使用四阶段渐进式策略：1. init_workflow_blueprint 定义元信息与输入契约 -> 2. scaffold_workflow_topology 编排整体拓扑 -> 3. configure_workflow_tasks 补充任务参数与上下游数据流 -> 4. commit_workflow_proposal 整体验证并提交。';
        case 'ADD':
            return '用户要添加任务。优先用 patch_workflow + add_task，指定正确的 afterRef（或 parentRef + branchName 插入到分支/循环内）。';
        case 'MODIFY':
            return '用户要修改现有任务。用 patch_workflow + update_task，只传需要变更的字段。';
        case 'DELETE':
            return '用户要删除任务。用 patch_workflow + remove_task。';
        case 'REFACTOR':
            return '用户要重构拓扑。对于小幅调整可用 patch_workflow；对于大范围重构可依次通过 scaffold_workflow_topology 重排拓扑 -> configure_workflow_tasks 校准参数与数据流 -> commit_workflow_proposal 整体验证提交。';
        case 'EXPLAIN':
            return '用户在提问/请求解释。直接文本回答，不要调用任何工具。不要重复任务列表——如需引用任务，只提名称和关键点，不要逐条列出。';
        case 'DEBUG':
            return '用户在排查问题。先用 validate_workflow 和 get_workflow_state 了解现状，分析后给出诊断。';
        case 'OPTIMIZE':
            return '用户要优化流程。先分析，再提出方案并执行。';
        case 'VISUALIZE':
            return `用户要查看工作流的业务流程图。**必须严格基于 system prompt 中注入的"画布工作流完整 JSON"生成**，不允许凭记忆或对话历史构造节点。

数据来源要求：
- 所有节点和边必须来自注入的完整 JSON，不允许增加不存在的节点
- 不允许省略业务节点

业务节点过滤（核心规则）：
- 保留（有业务含义）：SIMPLE、HTTP、HUMAN、SUB_WORKFLOW、START_WORKFLOW、EVENT、WAIT、DO_WHILE、FORK_JOIN、SWITCH、DECISION
- 跳过（纯数据处理、无业务含义）：SET_VARIABLE、JSON_JQ_TRANSFORM、INLINE、NOOP
- 跳过节点后，将其上游和下游直接相连，保持流程连通性

节点标签规则：
- 优先使用 task 的 name 字段；若 name 是技术命名则改写为中文业务语言
- HUMAN 节点：标签加「人工」
- SUB_WORKFLOW 节点：标签加「子流程」
- 禁止在节点标签中使用 taskReferenceName

控制流规则：
- SWITCH/DECISION：用菱形节点 {条件}，用 decisionCases 的 key 作为各分支的边标签
- FORK_JOIN：并行分支用多条路径，对应 JOIN 节点用「汇合」标注
- DO_WHILE：画成循环，用 loopCondition 描述循环条件

输出格式：
- 输出 \`\`\`mermaid 代码块，步骤 ≤ 8 用 flowchart TD，否则用 LR
- 代码块前一句话描述流程主旨，代码块后可加简短解读
- 不要调用任何工具`;
        case 'VAGUE':
            return '用户意图模糊。调用 ask_clarification 提出 2-4 个选项，帮助用户精确表达需求。不要直接创建工作流。';
        default:
            return null;
    }
}
