/**
 * AiWorkflowIDE — AI-First workflow designer (component-ready)
 *
 * 设计目标：可被任何前端项目直接引用，仅需传入 aiConfig 即可使用。
 *
 * 布局：左侧 AI 对话面板（可收起） + 右侧画布 + ReviewBar
 * 与 WorkflowIDE 共享底层 workflowStore 和组件基础设施。
 */

import { useState, useEffect, useCallback, useRef, useMemo, forwardRef, useImperativeHandle } from 'react';
import { ReactFlowProvider } from 'reactflow';
import { createWorkflowStore, type WorkflowStoreInstance } from './store/workflowStore';
import { createAiStore } from './store/aiStore';
import { createLibraryStore } from './store/libraryStore';
import {
    createIdeEventBus,
    IdeStoresProvider,
    markIdeInstanceActive,
    nextIdeInstanceId,
    useActiveWorkflowStore,
    useActiveWorkflowStoreApi,
    useIdeStores,
} from './store/ideStoresContext';
import AiCommandCenter from './components/AiNative/AiCommandCenter';
import CanvasPreview from './components/AiNative/CanvasPreview';
import ReviewBar from './components/AiNative/ReviewBar';
import { StepFlowEditor } from './components/business/StepFlowEditor';
import { ActionRegistry, defaultActionRegistry } from './actions/registry';
import AiConfigPanel from './components/AiNative/AiConfigPanel';
import { workflowToMermaid } from './utils/workflowToMermaid';
import type { WorkflowDef, WorkflowInstance } from './types/conductor';
import type { AiConfig } from './services/ai/protocolAdapter';
import type { AiMetrics } from './store/aiStore';
import type { WorkflowLibraryItem } from './types/workflowLibrary';
import { LibraryCatalog } from './library/catalog';
import { toActions, toLibraryItems, toTaskSchemas } from './library/projections';
import { useLibraryCatalogLoader, useLibraryCatalogSnapshot } from './library/useLibraryCatalog';
import type { LibraryProvider } from './library/types';
import type { IdeProviders } from './providers/types';
import { useResolvedProviders } from './providers/WorkflowIdeProvider';
import { CapabilityExposureEntry } from './components/exposure/CapabilityExposureEntry';
import { useTelemetry, useIdeOpenedOnce, useProStoreTelemetry } from './telemetry/useTelemetry';
import type { ExecutionActions, ThemeMode, ThemeColor, LayoutDirection, ViewMode, WorkflowExecutionInput } from './types/workflow';
import type { CustomTool } from './services/ai/toolRegistry';
import { ToolRegistry } from './services/ai/toolRegistry';
import type { CustomValidationRule } from './services/ai/ruleEngine';
import { RuleEngine } from './services/ai/ruleEngine';
import type { TaskSchema } from './services/ai/schemaRegistry';
import { SchemaRegistry } from './services/ai/schemaRegistry';
import { DEFAULT_PROMPT_CATALOG_LIMIT } from './services/ai/systemPrompt';
import type { PartialAcceptSelection } from './services/ai/toolExecutor';
import { applyPartialProposal, describeDiff } from './services/ai/toolExecutor';
import type { AiEvent } from './types/aiEvents';
import type { IdeDraft } from './services/ai/draftPersistence';
import { isMeaningfulDraft, saveDraft, clearDraft } from './services/ai/draftPersistence';
import type { MemoryBudgetConfig } from './services/ai/conversationMemory';
import type { ConversationSessionMeta, SessionStorageProvider } from './services/ai/sessionStorage';
import { SessionManager } from './services/ai/sessionManager';

import { useOnboardingController, OnboardingToolbarButtons, OnboardingOverlays } from './components/onboarding/OnboardingController';
import './styles/tokens.css';
import './styles/executionStyles.css';
import './components/AiNative/AiNative.css';
import { ChevronLeft, ChevronRight, Code2, LayoutList, Map as MapIcon, MessageSquare, RotateCcw } from 'lucide-react';
import { handOffSave, type HostSaveHandler } from './utils/hostSave';
import { isSameWorkflow } from './utils/sameWorkflow';

/** 恢复横幅文案，如"已恢复刚刚的编辑" / "已恢复 3 分钟前的编辑" */
function formatRestoredBannerText(savedAt: number): string {
    const minutes = Math.floor((Date.now() - savedAt) / 60000);
    if (minutes < 1) return '已恢复刚刚的编辑';
    if (minutes < 60) return `已恢复 ${minutes} 分钟前的编辑`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `已恢复 ${hours} 小时前的编辑`;
    return `已恢复 ${Math.floor(hours / 24)} 天前的编辑`;
}

// ─── Props ───────────────────────────────────────────────────────────────────

export interface AiWorkflowIDEProps {
    // ── Workflow data ──────────────────────────────────────────────────────
    /** 初始工作流定义（编辑态）。默认视为服务端已保存的版本，见 `workflowDefSaved` */
    workflowDef?: WorkflowDef;
    /**
     * `workflowDef` 是否是服务端已保存的版本，默认 `true`。
     * 传入本地文件、草稿等还没保存的定义时设为 `false`，运行卡片会提示将运行已保存的版本。
     */
    workflowDefSaved?: boolean;
    /** 运行态执行实例数据（完整 Conductor Workflow 实例，或裸的任务实例数组） */
    workflowExecution?: WorkflowExecutionInput;

    // ── Sub-workflow library ───────────────────────────────────────────────
    /**
     * L1/L2/L3 子工作流库元数据列表（集成方提供）。
     *
     * AI 会优先从库中识别可复用的子工作流，而非从零生成。
     * 遵循分层调用规范：L3→L2/L1，L2→L1，L1同层，禁止反向跨层调用。
     *
     * ```tsx
     * <AiWorkflowIDE
     *   workflowLibrary={[
     *     { workflowName: 'create_vm', workflowLevel: 'L1', version: '1.0',
     *       description: '创建虚机实例', tags: ['云服务器', '计算'] },
     *     { workflowName: 'cloud_server_apply', workflowLevel: 'L2', version: '2.1',
     *       description: '云服务器申请完整流程', tags: ['申请'] },
     *   ]}
     * />
     * ```
     */
    workflowLibrary?: WorkflowLibraryItem[];
    /**
     * 流程库数据源（LibraryProvider）。提供后，库内流程 / 任务定义经规范化后同时投影为
     * AI 目录（`workflowLibrary`）、任务 Schema（`taskSchemas`）与检索工具的数据来源；
     * 同名条目 Provider 优先于静态 prop，静态 prop 仍可单独使用。
     *
     * `libraryProvider` 引用变化时重新加载，组件卸载时中止进行中的请求。
     * AI 新建的 SUB_WORKFLOW 会固定为目录当前最新版本，已有版本号不会被自动改变。
     *
     * ```tsx
     * const provider = createConductorLibraryProvider({ baseUrl, headers });
     * <AiWorkflowIDE libraryProvider={provider} />
     * ```
     */
    libraryProvider?: LibraryProvider;

    /**
     * 统一扩展点集合（`library` / `onboarding` / `telemetry`）。
     * 解析顺序：专用 prop（如 `libraryProvider`）> 本 prop > 外层 `WorkflowIdeProvider` > 无。
     * 按字段比较引用，宿主每次渲染新建对象但 provider 实例不变时不会触发目录重载。
     */
    providers?: IdeProviders;
    /**
     * 流程库目录注入系统提示词的条数上限，默认 50（按层级 L3 -> L1 截断）。
     * 超出部分会提示 AI 改用 `search_workflow_library` 检索。
     * 提供 `libraryProvider` 时，任务 Schema 段落同样受此上限约束。
     */
    promptCatalogLimit?: number;

    // ── AI configuration ───────────────────────────────────────────────────
    /**
     * AI 模型配置（集成方提供）。
     *
     * 最简用法：仅传 apiKey，其余使用默认值（OpenAI gpt-4o）。
     * ```tsx
     * <AiWorkflowIDE aiConfig={{ apiKey: 'sk-xxx' }} />
     * ```
     *
     * 使用 Anthropic：
     * ```tsx
     * <AiWorkflowIDE aiConfig={{ provider: 'anthropic', apiKey: 'sk-ant-xxx', model: 'claude-sonnet-4-6' }} />
     * ```
     *
     * 当此 prop 提供有效 apiKey 时，组件内建的 AI 配置按钮将自动隐藏，
     * 由集成方完全掌控 AI 配置。
     */
    aiConfig?: Partial<AiConfig>;
    /**
     * 用户在内置 AI 设置里填写的 provider / baseUrl / model 保存在哪个 localStorage 键下
     * （apiKey 与 transport 从不落盘）。缺省 `'ai-workflow-config'`（与旧版本兼容）；
     * 同一页面挂载多个配置不同的实例时请各传一个唯一键，传 `false` 则完全不写 localStorage。
     */
    aiConfigStorageKey?: string | false;

    // ── System prompt customization ────────────────────────────────────────
    /**
     * 完全替换内置基础提示词（高级定制）。
     * 工作流上下文仍会自动注入，无需手动处理。
     *
     * 可从 'reactflow-ui' 导入 BASE_SYSTEM_PROMPT 在此基础上修改：
     * ```tsx
     * import { BASE_SYSTEM_PROMPT } from 'reactflow-ui';
     * <AiWorkflowIDE systemPrompt={BASE_SYSTEM_PROMPT + '\n\n额外规则...'} />
     * ```
     */
    systemPrompt?: string;
    /**
     * 追加到内置提示词之后的补充内容（轻量定制）。
     * 适合注入公司规范、业务背景等上下文，无需理解内置提示词结构。
     */
    systemPromptExtra?: string;

    // ── Appearance ─────────────────────────────────────────────────────────
    theme?: ThemeMode;
    themeColor?: ThemeColor;
    layoutDirection?: LayoutDirection;
    /** 初始视图模式。默认 'business'（节点类型标签使用中文业务词汇）。 */
    viewMode?: ViewMode;
    /** 组件高度，默认 '100vh' */
    height?: string | number;

    // ── Extensibility ──────────────────────────────────────────────────────
    /**
     * Custom tools the AI can call alongside built-in tools (Tool Registry v1).
     *
     * Each tool must provide an OpenAI-compatible function definition and an
     * async `execute` function. The return value is sent back to the model as
     * the tool result.
     *
     * ```tsx
     * <AiWorkflowIDE
     *   customTools={[{
     *     definition: { type: 'function', function: { name: 'query_cmdb',
     *       description: '查询 CMDB 资源', parameters: { ... } } },
     *     execute: async (args) => JSON.stringify(await fetchCmdb(args)),
     *   }]}
     * />
     * ```
     */
    customTools?: CustomTool[];

    /**
     * Custom validation rules applied after built-in Conductor validation (Rules Engine v1).
     *
     * Rule `description` strings are injected into the AI system prompt so
     * generated workflows satisfy these constraints from the start.
     *
     * ```tsx
     * <AiWorkflowIDE
     *   validationRules={[{
     *     id: 'require-owner-email',
     *     level: 'error',
     *     description: '所有工作流必须设置 ownerEmail（格式：xxx@company.com）',
     *     validate: (def) =>
     *       def.ownerEmail ? [] : [{ type: 'GLOBAL', ref: '', message: 'ownerEmail 不能为空' }],
     *   }]}
     * />
     * ```
     */
    validationRules?: CustomValidationRule[];

    /**
     * Task input/output schemas (Schema Registry v1).
     *
     * Registered schemas are injected into the AI system prompt so the model
     * generates correct inputParameters references for known task types.
     *
     * ```tsx
     * <AiWorkflowIDE
     *   taskSchemas={[{
     *     taskName: 'send_notification',
     *     taskType: 'SIMPLE',
     *     description: '发送通知',
     *     inputSchema:  { userId: 'string', message: 'string' },
     *     outputSchema: { messageId: 'string', status: 'sent|failed' },
     *   }]}
     * />
     * ```
     */
    taskSchemas?: TaskSchema[];

    // ── Callbacks ──────────────────────────────────────────────────────────
    /** 保存回调。异步保存请返回 Promise：resolve 后才记为已保存的版本 */
    onSave?: HostSaveHandler;
    onWorkflowChange?: (def: WorkflowDef) => void;
    onRequestImport?: () => void;
    executionActions?: ExecutionActions;
    /**
     * 触发执行当前工作流。若提供此回调，AI 对话中将出现"执行工作流"快捷操作。
     *
     * 签名与 `WorkflowIDE` 的 `onTriggerExecution` 完全一致——同一个后端适配器可同时用于两个组件。
     */
    onTriggerExecution?: (workflowName: string, version: number, input: Record<string, any>) => Promise<{ workflowId: string }>;
    /**
     * 轮询执行状态，由 workflowId 查询。需与 onTriggerExecution 一起提供。
     * 返回 `null` 表示暂未获取到结果（继续轮询），返回 `WorkflowInstance` 则视为当前/终态数据。
     *
     * 签名与 `WorkflowIDE` 的 `onPollExecution` 完全一致。
     */
    onPollExecution?: (workflowId: string) => Promise<WorkflowInstance | null>;
    /** AI 操作指标回调（accept/reject 次数等） */
    onAiMetrics?: (metrics: AiMetrics) => void;
    /**
     * AI 生命周期事件回调（审计日志 v1）。
     *
     * 接收提案创建/接受/拒绝、计划创建/执行、修复提案/执行、工具调用、撤销等所有 AI 操作事件。
     *
     * ```tsx
     * <AiWorkflowIDE
     *   onAiEvent={(e) => console.log(e.type, e.timestamp, e.diff)}
     * />
     * ```
     */
    onAiEvent?: (event: AiEvent) => void;
    /**
     * AI 操作权限配置。
     *
     * - `canEdit`（默认 true）：false 时 AI 只能读取，不能修改工作流
     * - `canRepair`（默认 true）：false 时运行态修复功能不可用
     * - `restrictionMessage`：权限受限时显示的提示文字
     *
     * ```tsx
     * <AiWorkflowIDE aiPermissions={{ canEdit: false, restrictionMessage: '只读演示模式' }} />
     * ```
     */
    aiPermissions?: {
        canEdit?: boolean;
        canRepair?: boolean;
        restrictionMessage?: string;
    };

    // ── Draft persistence（M1.4：刷新不丢工作）─────────────────────────────
    /**
     * 开启 localStorage 草稿自动保存（workflowDef + 对话 + 待确认提案）。
     * 默认 `false`（不写宿主页面的 localStorage）。挂载时若检测到草稿会自动恢复现场，
     * 并展示可放弃恢复的横幅。**仅在未传入 `workflowDef` 时生效**——显式加载指定工作流
     * 的场景视为明确意图，不应被本地草稿覆盖。
     *
     * ```tsx
     * <AiWorkflowIDE draftPersist={{ key: 'my-app-ai-workflow-draft' }} />
     * ```
     */
    draftPersist?: { key: string } | false;
    /**
     * 草稿变化时的回调（与 `draftPersist` 独立，二者可同时使用）。
     * 集成方可用它把草稿存到自己的后端，而非（或除了）localStorage。
     */
    onDraftChange?: (draft: IdeDraft) => void;

    // ── 多会话管理、浏览器端 IndexedDB 持久化与分层记忆配置 ──────────────────
    /**
     * 会话持久化扩展点（与 `providers.sessions` 等价，此专用 prop 优先级更高）。
     * 缺省使用浏览器端 IndexedDB 实现；未来对接服务端跨设备存储时传入自定义实现即可。
     */
    sessionProvider?: SessionStorageProvider;
    /**
     * 是否开启浏览器端多会话持久化与多标签页独立会话协调（默认 `false`，与 `draftPersist` 一致保持向后兼容；传入 `sessionProvider` 时自动启用）。
     * - `true` 或 `{ namespace?: string; restoreWorkflow?: boolean }`：使用 IndexedDB 持久化对话与会话记忆，支持多浏览器标签页独立会话与实时同步；
     * - `false`：仅在当前页面内存中维护多会话，不写入浏览器存储。
     */
    sessionPersist?: boolean | { namespace?: string; restoreWorkflow?: boolean };
    /** 初始打开的会话 ID（可选） */
    defaultSessionId?: string;
    /** 当前会话切换或新建时的回调 */
    onSessionChange?: (session: ConversationSessionMeta) => void;
    /** 分层记忆预算与后台自动整理配置 */
    memory?: MemoryBudgetConfig;
    /**
     * UI 偏好（主题、布局方向、连线样式等）在 localStorage 中的存储键名。
     * 缺省为 `'conductor-ui-prefs'`（与旧版本兼容）；同页挂载多个配置不同的实例时请传唯一键名，传 `false` 则完全不写 localStorage。
     */
    prefsStorageKey?: string | false;
    /**
     * 可选：由宿主预创建的独立画布 Store 实例（`createWorkflowStore()`）。
     * 缺省时每次挂载 `<AiWorkflowIDE>` 都会自动创建独立的 Store 实例，卸载即回收。
     */
    workflowStore?: WorkflowStoreInstance;
}

export interface AiWorkflowIDERef {
    /** 获取当前工作流定义 */
    getWorkflowDef: () => WorkflowDef | null;
    /**
     * 程序化设置工作流。设置后 IDE 不知道它是否已保存；加载的是服务端已保存的定义时，接着调用 `markSaved()`。
     */
    setWorkflow: (def: WorkflowDef) => void;
    /**
     * 把定义记为服务端已保存的版本（不传时取当前编辑中的定义）。运行卡片按名称 + 版本运行已保存的版本，
     * 画布与它不同时会提示。宿主在自己确认保存成功、或用 setWorkflow 加载了服务端定义后调用。
     */
    markSaved: (def?: WorkflowDef) => void;
    /** 新建空白工作流 */
    createBlankWorkflow: (name?: string) => void;
    /** 获取 AI 使用指标 */
    getAiMetrics: () => AiMetrics;
}

// ─── Inner component (needs ReactFlowProvider + outer IdeStoresProvider above it) ──

const AiWorkflowIDEInner = forwardRef<AiWorkflowIDERef, AiWorkflowIDEProps>((props, ref) => {
    const {
        workflowDef: propDef,
        workflowDefSaved = true,
        workflowExecution,
        aiConfig: propAiConfig,
        aiConfigStorageKey,
        workflowLibrary: propLibrary,
        libraryProvider: libraryProviderProp,
        providers: providersProp,
        promptCatalogLimit,
        customTools: propCustomTools,
        validationRules: propValidationRules,
        taskSchemas: propTaskSchemas,
        systemPrompt,
        systemPromptExtra,
        theme,
        themeColor,
        layoutDirection,
        viewMode: propViewMode,
        height = '100%',
        onSave: onSaveProp,
        onWorkflowChange,
        onRequestImport,
        executionActions,
        onTriggerExecution,
        onPollExecution,
        onAiMetrics,
        onAiEvent: onAiEventProp,
        aiPermissions,
        draftPersist = false,
        onDraftChange,
        sessionProvider: sessionProviderProp,
        sessionPersist = false,
        defaultSessionId,
        onSessionChange,
        memory,
    } = props;

    const baseStores = useIdeStores();
    const wfStoreApi = useActiveWorkflowStoreApi();
    const workflowStore = useActiveWorkflowStore();

    // 扩展点解析：专用 prop > providers prop > 外层 WorkflowIdeProvider
    const resolvedProviders = useResolvedProviders(providersProp, {
        library: libraryProviderProp,
        sessions: sessionProviderProp,
    });
    const libraryProvider = resolvedProviders.library;
    const sessionProvider = resolvedProviders.sessions;

    // 接入埋点（绑定本实例的 workflowStore 作用域）
    const telemetrySink = resolvedProviders.telemetry;
    const track = useTelemetry('ai', telemetrySink, wfStoreApi);
    // ide_opened 每个实例只上报一次（StrictMode 双执行 effect 也不重复）
    useIdeOpenedOnce(track);
    // 专业模式（技术视图画布）本地试跑统一经 store.runLocalSandboxDryRun
    useProStoreTelemetry(track, wfStoreApi);
    const onSave = useMemo(() => {
        if (!onSaveProp) return undefined;
        return (def: WorkflowDef) => {
            track('workflow_saved');
            // R19：运行态画布展示的是实例定义，保存的永远是编辑中的定义
            const toSave = wfStoreApi.getState().editWorkflowDefStash ?? def;
            // R19：宿主保存成功后（异步保存等 Promise resolve），执行验证运行的已保存版本才是这一份
            handOffSave(onSaveProp, toSave, wfStoreApi);
        };
    }, [onSaveProp, track, wfStoreApi]);
    // 转发现有 onAiEvent：仅把 type 交给埋点；宿主回调保持原样
    const onAiEvent = useMemo(() => {
        if (!onAiEventProp && !telemetrySink) return undefined;
        return (event: AiEvent) => {
            track('ai_event', { type: event.type });
            onAiEventProp?.(event);
        };
    }, [onAiEventProp, telemetrySink, track]);
    // 自助接入（仅在解析到 providers.onboarding 时出现工具栏入口；本 IDE 暂不含空画布引导）
    const onboarding = useOnboardingController({
        provider: resolvedProviders.onboarding,
        track,
        disabled: !!workflowExecution,
    });
    const handleStepAdded = useCallback((info: { source: 'library' | 'builtin' }) => {
        track('step_added', { source: info.source });
    }, [track]);
    const handleSandboxRun = useCallback((result: string) => {
        track('sandbox_run', { result, entry: 'business' });
    }, [track]);

    // Per-instance state: every <AiWorkflowIDE> mount owns an isolated workflowStore,
    // aiStore, libraryStore, toolRegistry, ruleEngine, schemaRegistry, and sessionManager.
    const [restoredDraft, setRestoredDraft] = useState<{ savedAt: number } | null>(null);
    const runnerResetRef = useRef<(() => void) | null>(null);
    const registerRunnerReset = useCallback((fn: () => void) => {
        runnerResetRef.current = fn;
    }, []);
    const propDefRef = useRef(propDef);
    propDefRef.current = propDef;
    const onSessionChangeRef = useRef(onSessionChange);
    onSessionChangeRef.current = onSessionChange;

    const sessionNamespace = typeof sessionPersist === 'object' && sessionPersist?.namespace
        ? sessionPersist.namespace
        : (aiConfigStorageKey || 'default');
    const allowWorkflowRestore = typeof sessionPersist === 'object' && sessionPersist?.restoreWorkflow !== undefined
        ? sessionPersist.restoreWorkflow
        : true;
    const draftKey = draftPersist ? draftPersist.key : null;

    const [sessionManager] = useState(() => new SessionManager({
        aiStore: baseStores.aiStore,
        provider: sessionProvider,
        persist: Boolean(sessionProvider) || Boolean(sessionPersist),
        namespace: sessionNamespace,
        workflowName: propDef?.name,
        initialSessionId: defaultSessionId,
        // 仅在未受控画布（未传 workflowDef）时迁移/恢复旧版草稿，统一由 SessionManager 顺序接管，避免双路初始化覆盖
        legacyDraftKey: !propDef ? draftKey : null,
        onLegacyDraftRestored: (savedAt) => setRestoredDraft({ savedAt }),
        restoreWorkflowOnLoad: !propDef && allowWorkflowRestore,
        getWorkflowDef: () => wfStoreApi.getState().getEditingWorkflowDef(),
        onRestoreWorkflowDef: (def) => {
            // 宿主显式受控传入 workflowDef 时不覆盖宿主画布
            if (propDefRef.current || !def) return;
            wfStoreApi.getState().setWorkflow(def);
            wfStoreApi.getState().setMode('edit');
        },
        onSessionChange: (meta) => onSessionChangeRef.current?.(meta),
        onAbortRunner: () => runnerResetRef.current?.(),
    }));

    const stores = useMemo(
        () => ({ ...baseStores, sessionManager }),
        [baseStores, sessionManager],
    );

    useEffect(() => {
        void sessionManager.initialize();
        return () => {
            sessionManager.dispose();
        };
    }, [sessionManager]);

    useEffect(() => {
        sessionManager.updateScope({
            namespace: sessionNamespace,
            ...(workflowStore.workflowDef?.name ? { workflowName: workflowStore.workflowDef.name } : {}),
        });
    }, [sessionManager, sessionNamespace, workflowStore.workflowDef?.name]);
    const libraryCatalog = stores.libraryCatalog!;
    const aiStore = stores.aiStore();
    const libraryStore = stores.libraryStore();
    const [showConfig, setShowConfig] = useState(false);

    // ── Responsive layout state ─────────────────────────────────────────────
    const [layoutMode, setLayoutMode] = useState<'mobile' | 'tablet' | 'desktop'>('desktop');
    const [canvasVisible, setCanvasVisible] = useState(false);
    const [chatWidth, setChatWidth] = useState(420);
    const [showBusinessView, setShowBusinessView] = useState(false);
    // Canvas drawer starts hidden — conversation is the primary view
    const [canvasDrawerOpen, setCanvasDrawerOpen] = useState(false);

    // ── Appearance: sync whenever host-provided props change ───────────────
    useEffect(() => {
        if (theme) wfStoreApi.getState().setTheme(theme);
    }, [theme, wfStoreApi]);

    useEffect(() => {
        if (themeColor) wfStoreApi.getState().setThemeColor(themeColor);
    }, [themeColor, wfStoreApi]);

    useEffect(() => {
        if (layoutDirection) wfStoreApi.getState().setLayoutDirection(layoutDirection);
    }, [layoutDirection, wfStoreApi]);

    useEffect(() => {
        if (propViewMode) wfStoreApi.getState().setViewMode(propViewMode);
    }, [propViewMode, wfStoreApi]);

    // ── AI config: sync on every prop change ───────────────────────────────
    const prevAiConfigRef = useRef<{ rest: string; transport: AiConfig['transport'] }>({ rest: '', transport: undefined });
    useEffect(() => {
        if (!propAiConfig) return;
        const { transport, ...rest } = propAiConfig;
        const serializedRest = JSON.stringify(rest);
        if (serializedRest === prevAiConfigRef.current.rest && transport === prevAiConfigRef.current.transport) return;
        prevAiConfigRef.current = { rest: serializedRest, transport };
        aiStore.setConfig({ ...propAiConfig, transport });
    }, [propAiConfig]);

    // ── Workflow library: 静态 prop 与 Provider 合并为同一份目录 ──────────────
    const prevStaticRef = useRef<string>('');
    useEffect(() => {
        const serialized = JSON.stringify([propLibrary ?? [], propTaskSchemas ?? []]);
        if (serialized === prevStaticRef.current) return;
        prevStaticRef.current = serialized;
        libraryCatalog.setStatic({ staticItems: propLibrary ?? [], staticTaskSchemas: propTaskSchemas ?? [] });
    }, [propLibrary, propTaskSchemas, libraryCatalog]);

    // provider 引用变化时重新加载；卸载 / 更换时 abort 进行中的请求
    useLibraryCatalogLoader(libraryCatalog, libraryProvider);
    const catalogSnapshot = useLibraryCatalogSnapshot(libraryCatalog);

    // 目录 -> libraryStore（AI 目录 / 检索 / LibraryPanel）与本实例的 schemaRegistry（提示词 / W-LSP）
    const prevLibraryRef = useRef<string>('');
    useEffect(() => {
        const items = toLibraryItems(libraryCatalog);
        const serialized = JSON.stringify(items);
        if (serialized === prevLibraryRef.current) return;
        prevLibraryRef.current = serialized;
        libraryStore.setLibrary(items);
    }, [catalogSnapshot.revision, libraryCatalog]);

    const prevSchemasRef = useRef<string>('');
    useEffect(() => {
        const schemas = toTaskSchemas(libraryCatalog);
        const serialized = JSON.stringify(schemas);
        if (serialized === prevSchemasRef.current) return;
        prevSchemasRef.current = serialized;
        stores.schemaRegistry?.setSchemas(schemas);
    }, [catalogSnapshot.revision, libraryCatalog, stores.schemaRegistry]);

    // ── Custom tools: sync on every prop change ─────────────────────────────
    const prevCustomToolsRef = useRef<string>('');
    useEffect(() => {
        const serialized = JSON.stringify((propCustomTools ?? []).map(t => t.definition.function.name));
        if (serialized === prevCustomToolsRef.current) return;
        prevCustomToolsRef.current = serialized;
        stores.toolRegistry.setTools(propCustomTools ?? []);
    }, [propCustomTools]);

    // ── Validation rules: sync on every prop change (per-instance, E27) ────
    useEffect(() => {
        if (!stores.ruleEngine) return;
        stores.ruleEngine.setRules(propValidationRules ?? []);
        wfStoreApi.getState().revalidateWorkflow();
    }, [propValidationRules, stores.ruleEngine, wfStoreApi]);

    // ── Workflow def ────────────────────────────────────────────────────────
    const workflowDefSavedRef = useRef(workflowDefSaved);
    workflowDefSavedRef.current = workflowDefSaved;
    useEffect(() => {
        // R21：受控用法下宿主回写的定义与画布相同时什么都不做（不重新加载、不退出当前模式、不记成已保存）
        if (propDef && !isSameWorkflow(wfStoreApi.getState().getEditingWorkflowDef(), propDef)) {
            workflowStore.setWorkflow(propDef);
            // R19：宿主传入的定义默认视为服务端已保存的版本；宿主声明未保存时清空基线
            wfStoreApi.getState().markWorkflowSaved(workflowDefSavedRef.current ? undefined : null);
            workflowStore.setMode('edit');
        }
    }, [propDef, wfStoreApi]);

    // ── Draft persistence（M1.4：刷新不丢工作，恢复阶段已统一合入 SessionManager.initialize 顺序执行）─
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        if (!draftKey && !onDraftChange) return;
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
            // R19：运行态画布展示的是实例定义，草稿里写编辑中的定义；AI 对话和方案照常保存
            const def = wfStoreApi.getState().getEditingWorkflowDef();
            const msgs = stores.aiStore.getState().messages;
            const proposal = stores.aiStore.getState().pendingProposal;
            const checkpoint = stores.aiStore.getState().durableCheckpoint;
            if (!isMeaningfulDraft(def, msgs, proposal, checkpoint)) return;
            const draft: IdeDraft = {
                workflowDef: def,
                messages: msgs,
                pendingProposal: proposal,
                durableCheckpoint: checkpoint,
                sessionNotes: stores.aiStore.getState().sessionNotes,
                rollingSummary: stores.aiStore.getState().rollingSummary,
                savedAt: Date.now(),
            };
            if (draftKey) saveDraft(draftKey, draft);
            onDraftChange?.(draft);
        }, 500);
        return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); };
    }, [workflowStore.workflowDef, aiStore.messages, aiStore.pendingProposal, aiStore.durableCheckpoint, aiStore.sessionNotes, aiStore.rollingSummary, draftKey, onDraftChange, wfStoreApi]);

    const handleDiscardRestore = useCallback(() => {
        if (draftKey) {
            clearDraft(draftKey);
            void sessionManager.deleteSession(`migrated_${draftKey}`);
        }
        wfStoreApi.getState().createBlankWorkflow();
        stores.aiStore.getState().clearMessages();
        stores.aiStore.getState().clearUndo();
        setRestoredDraft(null);
    }, [draftKey, sessionManager, stores.aiStore, wfStoreApi]);

    // ── Execution data ──────────────────────────────────────────────────────
    useEffect(() => {
        if (workflowExecution) {
            workflowStore.importExecutionJSON(workflowExecution);
        }
    }, [workflowExecution]);

    // ── Notify parent on workflow change ────────────────────────────────────
    const lastNotifiedDefRef = useRef<WorkflowDef | null>(null);
    useEffect(() => {
        const def = workflowStore.workflowDef;
        if (!onWorkflowChange || !def) return;
        const s = wfStoreApi.getState();
        if (s.editWorkflowDefStash || s.mode === 'run') return;
        if (def === lastNotifiedDefRef.current) return;
        lastNotifiedDefRef.current = def;
        onWorkflowChange(def);
    }, [workflowStore.workflowDef, onWorkflowChange, wfStoreApi]);

    // ── Responsive layout: observe this component's own container width ────
    // Uses ResizeObserver on the root element rather than window.innerWidth, so
    // embedding this inside a half-width drawer/split-pane reports the correct
    // mode instead of always reading the full viewport. Also no longer writes a
    // `data-layout` attribute to the host page's <html> — nothing ever read it
    // (grep confirms zero CSS consumers) and a library component has no business
    // mutating the host document's root element; the `${layoutMode}-mode` class
    // already on this component's own root div is the real, scoped signal.
    const rootRef = baseStores.containerRef as React.RefObject<HTMLDivElement>;
    useEffect(() => {
        const el = rootRef.current;
        if (!el) return;
        const getMode = (width: number): 'mobile' | 'tablet' | 'desktop' => {
            if (width < 768) return 'mobile';
            if (width < 1024) return 'tablet';
            return 'desktop';
        };
        let debounceTimer: ReturnType<typeof setTimeout>;
        const observer = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect.width ?? el.clientWidth;
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => setLayoutMode(getMode(width)), 100);
        });
        observer.observe(el);
        setLayoutMode(getMode(el.clientWidth));
        return () => {
            observer.disconnect();
            clearTimeout(debounceTimer);
        };
    }, [rootRef]);

    // ── Resizable divider drag handler ─────────────────────────────────────
    const handleDividerDrag = useCallback((e: React.MouseEvent) => {
        e.preventDefault();
        const startX = e.clientX;
        const startWidth = chatWidth;
        const onMouseMove = (moveEvent: MouseEvent) => {
            const delta = moveEvent.clientX - startX;
            const newWidth = Math.max(320, Math.min(640, startWidth + delta));
            setChatWidth(newWidth);
        };
        const onMouseUp = () => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
        };
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    }, [chatWidth]);

    // ── 业务视图：复用经典模式的业务卡片流（StepFlowEditor） ─────────────────
    // 动作库 = 内置动作 + 流程库能力（同名时流程库优先），与 WorkflowIDE 的组装方式一致
    const actionRegistry = useMemo(() => {
        const libraryActions = libraryProvider ? toActions(libraryCatalog) : [];
        if (libraryActions.length === 0) return defaultActionRegistry;
        const reg = new ActionRegistry(defaultActionRegistry.getAllActions());
        for (const a of libraryActions) {
            reg.unregister(a.id);
            reg.register(a);
        }
        return reg;
        // catalogSnapshot.revision：目录加载完成 / 变化后重建
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [libraryProvider, libraryCatalog, catalogSnapshot.revision]);

    // 业务视图下编辑只更新定义（不做整图布局）；切回技术视图时再补建画布
    const { graphStale, refreshGraph } = workflowStore;
    useEffect(() => {
        if (!showBusinessView && graphStale) refreshGraph();
    }, [showBusinessView, graphStale, refreshGraph]);

    // ── Ref API ─────────────────────────────────────────────────────────────
    useImperativeHandle(ref, () => ({
        getWorkflowDef: () => wfStoreApi.getState().getEditingWorkflowDef(),
        setWorkflow: (def: WorkflowDef) => {
            wfStoreApi.getState().setWorkflow(def);
            // R19：换了流程，之前流程的保存基线作废；宿主确认是已保存的版本时再调用 markSaved()
            wfStoreApi.getState().markWorkflowSaved(null);
            wfStoreApi.getState().setMode('edit');
        },
        markSaved: (def?: WorkflowDef) => wfStoreApi.getState().markWorkflowSaved(def),
        createBlankWorkflow: (name?: string) => wfStoreApi.getState().createBlankWorkflow(name),
        getAiMetrics: () => stores.aiStore.getState().getMetrics(),
    }), [wfStoreApi, stores.aiStore]);

    // ── ReviewBar handlers ──────────────────────────────────────────────────
    const handleAccept = useCallback((selection?: PartialAcceptSelection) => {
        const proposal = aiStore.pendingProposal;
        if (!proposal) return;

        // Build the target def: full or partial accept
        let targetDef: WorkflowDef;
        if (!selection) {
            targetDef = proposal.proposedDef;
        } else {
            const currentDef = wfStoreApi.getState().workflowDef ?? { name: '', tasks: [] };
            targetDef = applyPartialProposal(currentDef, proposal.proposedDef, proposal.diff, selection);
        }

        // Save current def to undo stack before applying
        const prevDef = wfStoreApi.getState().workflowDef;
        if (prevDef) aiStore.pushUndo(prevDef);

        // Emit audit event
        const diff = proposal.diff;
        if (selection) {
            onAiEvent?.({ type: 'proposal:accepted:partial', timestamp: Date.now(),
                diff: { added: selection.added.size, modified: selection.modified.size, removed: selection.removed.size },
                selectedCount: selection.added.size + selection.modified.size + selection.removed.size,
                totalCount: diff.added.length + diff.modified.length + diff.removed.length,
                inferredLevel: proposal.inferredLevel });
        } else {
            onAiEvent?.({ type: 'proposal:accepted', timestamp: Date.now(),
                diff: { added: diff.added.length, modified: diff.modified.length, removed: diff.removed.length },
                inferredLevel: proposal.inferredLevel });
        }

        // 会话记忆：应用了哪些改动（历史压缩后模型仍然知道画布是怎么变成现在这样的）
        const appliedDiff = selection
            ? { ...diff, added: [...selection.added], modified: [...selection.modified], removed: [...selection.removed] }
            : diff;
        aiStore.addSessionNote(
            `${selection ? '部分应用' : '应用'}了变更方案：${describeDiff(appliedDiff)}`,
            { source: 'card', category: 'decision' },
        );

        // Clear proposal BEFORE setWorkflow so nodes render without diff badges in the new state.
        aiStore.recordAccept();
        workflowStore.setWorkflow(targetDef);
        workflowStore.setMode('edit');

        // Flash added + modified nodes so the user can immediately spot the changes.
        const flashRefs = selection
            ? [...selection.added, ...selection.modified]
            : [...proposal.diff.added, ...proposal.diff.modified];
        if (flashRefs.length > 0) {
            requestAnimationFrame(() => workflowStore.flashNodes(Array.from(flashRefs)));
        }

        // Append Mermaid flowchart to the last assistant message to avoid consecutive
        // assistant messages, which break Anthropic API role-alternation requirements.
        const def = targetDef;
        const tasks = def.tasks ?? [];
        const confirmationLine = `\n\n已应用到画布（${tasks.length} 个步骤）。`;
        let mermaidSection = '';
        try {
            const mermaidCode = workflowToMermaid(def);
            mermaidSection = `\n\n\`\`\`mermaid\n${mermaidCode}\n\`\`\``;
        } catch (err) {
            console.error('[workflowToMermaid]', err);
        }
        const appendText = confirmationLine + mermaidSection;
        const allMsgs = stores.aiStore.getState().messages;
        const lastAssistant = [...allMsgs].reverse().find(m => m.role === 'assistant' && m.id !== 'welcome');
        if (lastAssistant) {
            aiStore.updateMessage(lastAssistant.id, lastAssistant.content + appendText);
        } else {
            aiStore.addMessage({ role: 'assistant', content: appendText.trimStart() });
        }

        // D1: Generate context-aware follow-up chips to keep the user engaged.
        const hasHuman = tasks.some(t => t.type === 'HUMAN');
        const hasErrorHandling = tasks.some(t => t.type === 'TERMINATE' || t.type === 'SWITCH');
        const hasFork = tasks.some(t => t.type === 'FORK_JOIN' || t.type === 'FORK_JOIN_DYNAMIC');
        const hasValidationErrors = wfStoreApi.getState().validationResults.errors.length > 0;
        const chips: string[] = [
            hasValidationErrors
                ? '修复当前工作流中的校验错误'
                : '检查当前工作流是否有潜在问题',
            !hasHuman
                ? '为这个流程加一个人工审批节点'
                : '优化审批节点的超时处理',
            !hasFork && tasks.length >= 3
                ? '把部分步骤改成并行执行以提高效率'
                : hasErrorHandling
                    ? '为关键步骤添加重试机制'
                    : '给这个流程添加异常处理分支',
        ];
        aiStore.setFollowUpChips(chips);

        if (onAiMetrics) onAiMetrics(aiStore.getMetrics());
    }, [aiStore.pendingProposal, onAiMetrics, onAiEvent, wfStoreApi]);

    const handleReject = useCallback(() => {
        const rejected = stores.aiStore.getState().pendingProposal;
        if (rejected) {
            aiStore.addSessionNote(
                `用户拒绝了变更方案（${describeDiff(rejected.diff)}），不要原样再提`,
                { source: 'card', category: 'decision' },
            );
        }
        aiStore.recordReject();
        onAiEvent?.({ type: 'proposal:rejected', timestamp: Date.now() });
        if (onAiMetrics) onAiMetrics(aiStore.getMetrics());
    }, [onAiMetrics, onAiEvent]);

    // ── Config button visibility ────────────────────────────────────────────
    const showConfigButton = !propAiConfig?.apiKey && !propAiConfig?.transport;

    const currentTheme = workflowStore.theme || theme || 'dark';
    const currentColor = workflowStore.themeColor || themeColor || 'blue';
    const isCanvasOpen = canvasDrawerOpen || !aiStore.chatPanelOpen;

    return (
        <IdeStoresProvider stores={stores}>
        <div
            ref={rootRef}
            onPointerDownCapture={() => markIdeInstanceActive(stores.instanceId)}
            onFocusCapture={() => markIdeInstanceActive(stores.instanceId)}
            className={`ai-workflow-ide ${layoutMode}-mode${isCanvasOpen ? '' : ' canvas-closed'}`}
            data-mode={currentTheme}
            data-brand={currentColor}
            style={{
                height,
                '--chat-width': chatWidth + 'px',
            } as React.CSSProperties}
        >
            {/* Left: AI Chat panel — primary view; CSS class canvas-closed handles wide layout */}
            <div
                className={`ai-chat-side ${aiStore.chatPanelOpen ? '' : 'collapsed'}`}
            >
                {restoredDraft && (
                    <div style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        gap: 8, padding: '6px 12px', fontSize: 12,
                        background: 'color-mix(in srgb, var(--color-accent) 10%, transparent)',
                        borderBottom: '1px solid var(--border-primary)',
                        color: 'var(--text-secondary)', flexShrink: 0,
                    }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />{formatRestoredBannerText(restoredDraft.savedAt)}</span>
                        <button
                            onClick={handleDiscardRestore}
                            style={{
                                background: 'none', border: 'none', cursor: 'pointer',
                                color: 'var(--color-accent)', fontSize: 12, fontWeight: 600, padding: 0,
                            }}
                        >放弃恢复</button>
                    </div>
                )}
                <AiCommandCenter
                    systemPrompt={systemPrompt}
                    systemPromptExtra={systemPromptExtra}
                    showConfigButton={showConfigButton}
                    onShowConfig={() => setShowConfig(true)}
                    executionActions={executionActions}
                    onAiEvent={onAiEvent}
                    aiPermissions={aiPermissions}
                    promptCatalogLimit={promptCatalogLimit}
                    promptSchemaLimit={libraryProvider ? (promptCatalogLimit ?? DEFAULT_PROMPT_CATALOG_LIMIT) : undefined}
                    memory={memory}
                    onRegisterRunnerReset={registerRunnerReset}
                    canvasOpen={canvasDrawerOpen}
                    onOpenCanvas={() => setCanvasDrawerOpen(true)}
                    onCloseCanvas={() => {
                        setCanvasDrawerOpen(false);
                        if (!aiStore.chatPanelOpen) {
                            aiStore.setChatPanelOpen(true);
                        }
                    }}
                    onTriggerExecution={onTriggerExecution}
                    onPollExecution={onPollExecution}
                    onAccept={() => handleAccept()}
                    onReject={handleReject}
                />
            </div>

            {/* Resizable divider — only visible when canvas drawer is open and chat panel is open */}
            {layoutMode !== 'mobile' && isCanvasOpen && aiStore.chatPanelOpen && (
                <div
                    className="ai-resize-divider"
                    onMouseDown={handleDividerDrag}
                />
            )}

            {/* Chat/canvas collapse toggle — visible whenever canvas is open or chat is collapsed */}
            {isCanvasOpen && (
                <button
                    className={`ai-toggle-btn ${aiStore.chatPanelOpen ? 'expanded' : 'collapsed'}`}
                    style={
                        aiStore.chatPanelOpen
                            ? { left: chatWidth + 'px' }
                            : { left: '0px' }
                    }
                    onClick={() => {
                        const nextOpen = !aiStore.chatPanelOpen;
                        aiStore.toggleChatPanel();
                        if (!nextOpen) {
                            setCanvasDrawerOpen(true);
                        }
                    }}
                    title={aiStore.chatPanelOpen ? '收起 AI 对话面板' : '展开 AI 对话面板'}
                    aria-label={aiStore.chatPanelOpen ? '收起 AI 对话面板' : '展开 AI 对话面板'}
                >
                    {aiStore.chatPanelOpen ? <ChevronLeft size={14} strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />}
                </button>
            )}

            {/* Right: Canvas + ReviewBar */}
            <div
                className={`ai-canvas-side${layoutMode === 'mobile' && canvasVisible ? ' canvas-visible' : ''}`}
                style={isCanvasOpen ? undefined : { display: 'none' }}
            >
                {/* Canvas toolbar: expand-chat shortcut when collapsed + view toggle */}
                <div className="ai-canvas-toolbar">
                    {!aiStore.chatPanelOpen && (
                        <button
                            className="ai-canvas-expand-chat-btn"
                            onClick={() => aiStore.setChatPanelOpen(true)}
                            title="展开 AI 对话面板"
                        >
                            <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />展开 AI 对话
                        </button>
                    )}
                    <OnboardingToolbarButtons c={onboarding} />
                    <CapabilityExposureEntry
                        provider={resolvedProviders.capabilities}
                        disabled={!!aiStore.pendingProposal}
                        onChanged={(e) => {
                            if (e.type === 'submitted') track('capability_submitted');
                            else track('capability_withdrawn');
                        }}
                    />
                    <div className="biz-view-toggle">
                        <button
                            className={`biz-view-toggle-btn ${!showBusinessView ? 'active' : ''}`}
                            onClick={() => setShowBusinessView(false)}
                            title="技术视图"
                        >
                            <Code2 size={14} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />技术
                        </button>
                        <button
                            className={`biz-view-toggle-btn ${showBusinessView ? 'active' : ''}`}
                            onClick={() => setShowBusinessView(true)}
                            title="业务视图"
                        >
                            <LayoutList size={14} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />业务
                        </button>
                    </div>
                </div>

                <OnboardingOverlays c={onboarding} />

                {/* Canvas area: business view or technical canvas */}
                {showBusinessView ? (
                    <div className="ai-canvas-area">
                        {aiStore.pendingProposal && (
                            <div className="ai-biz-view-hint">AI 方案待审阅，采纳或放弃后可继续编辑</div>
                        )}
                        <StepFlowEditor
                            workflowDef={workflowStore.workflowDef}
                            workflowExecution={workflowStore.workflowInstance ?? undefined}
                            registry={actionRegistry}
                            libraryCatalog={libraryProvider ? libraryCatalog : undefined}
                            onStepAdded={handleStepAdded}
                            onSandboxRun={handleSandboxRun}
                            sandboxCaller={workflowStore.sandboxCaller}
                            readOnly={!!aiStore.pendingProposal}
                            onChange={(newDef) => workflowStore.setWorkflowDefOnly(newDef)}
                            onAskAi={(step) => {
                                aiStore.setChatPanelOpen(true);
                                // setPendingAutoSend 会真正发起 AI 请求（仅 addMessage 不会）
                                aiStore.setPendingAutoSend(
                                    `请介绍步骤「${step.name || step.taskReferenceName}」(引用名: ${step.taskReferenceName}) 的作用和配置建议`
                                );
                            }}
                        />
                    </div>
                ) : (
                    <CanvasPreview
                        onSave={onSave}
                        onRequestImport={onRequestImport}
                        executionActions={executionActions}
                    />
                )}

                <ReviewBar
                    proposal={aiStore.pendingProposal}
                    onAccept={handleAccept}
                    onReject={handleReject}
                />
            </div>

            {/* Mobile FAB: toggle canvas visibility */}
            {layoutMode === 'mobile' && (
                <button
                    className="ai-mobile-canvas-fab"
                    onClick={() => setCanvasVisible(v => !v)}
                    title={canvasVisible ? '返回对话' : '查看画布'}
                >
                    <span className="ai-mobile-canvas-fab-icon">
                        {canvasVisible ? <MessageSquare size={18} strokeWidth={1.75} aria-hidden="true" /> : <MapIcon size={18} strokeWidth={1.75} aria-hidden="true" />}
                    </span>
                    <span className="ai-mobile-canvas-fab-label">
                        {canvasVisible ? '对话' : '画布'}
                    </span>
                </button>
            )}

            {/* In-app AI config dialog (only shown when no prop apiKey) */}
            {showConfig && <AiConfigPanel onClose={() => setShowConfig(false)} />}
        </div>
        </IdeStoresProvider>
    );
});

AiWorkflowIDEInner.displayName = 'AiWorkflowIDEInner';

// ─── Public export (wraps with IdeStoresProvider + ReactFlowProvider) ────────

export const AiWorkflowIDE = forwardRef<AiWorkflowIDERef, AiWorkflowIDEProps>((props, ref) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [baseStores] = useState(() => {
        const existingEngine = props.workflowStore?.getRuleEngine();
        const instanceRuleEngine = existingEngine ?? new RuleEngine();
        if (props.validationRules?.length) {
            instanceRuleEngine.setRules(props.validationRules);
        }
        const instanceSchemaRegistry = new SchemaRegistry();
        if (props.taskSchemas?.length) {
            instanceSchemaRegistry.setSchemas(props.taskSchemas);
        }
        const wfStore = props.workflowStore ?? createWorkflowStore({
            persistKey: props.prefsStorageKey,
            ruleEngine: instanceRuleEngine,
        });
        const boundInjectedEngine = !!props.workflowStore && !existingEngine;
        if (boundInjectedEngine) {
            props.workflowStore!.setRuleEngine(instanceRuleEngine);
        }
        const instanceAiStore = createAiStore(props.aiConfigStorageKey ?? 'ai-workflow-config', {
            getBaselineDef: () => wfStore.getState().workflowDef,
        });
        return {
            workflowStore: wfStore,
            aiStore: instanceAiStore,
            libraryStore: createLibraryStore(),
            toolRegistry: new ToolRegistry(),
            ruleEngine: instanceRuleEngine,
            schemaRegistry: instanceSchemaRegistry,
            eventBus: createIdeEventBus(),
            libraryCatalog: new LibraryCatalog(),
            instanceId: nextIdeInstanceId('ai_ide'),
            containerRef,
            hasCommandCenter: true,
            boundInjectedEngine,
        };
    });

    useEffect(() => {
        const injected = props.workflowStore;
        if (!injected) return;
        const prev = injected.getRuleEngine();
        const boundByUs = baseStores.boundInjectedEngine || prev !== baseStores.ruleEngine;
        if (prev !== baseStores.ruleEngine) {
            injected.setRuleEngine(baseStores.ruleEngine);
            injected.getState().revalidateWorkflow();
        }
        return () => {
            if (boundByUs && injected.getRuleEngine() === baseStores.ruleEngine) {
                injected.setRuleEngine(baseStores.boundInjectedEngine ? undefined : prev);
            }
        };
    }, [props.workflowStore, baseStores]);

    return (
        <IdeStoresProvider stores={baseStores}>
            <ReactFlowProvider>
                <AiWorkflowIDEInner {...props} ref={ref} />
            </ReactFlowProvider>
        </IdeStoresProvider>
    );
});

AiWorkflowIDE.displayName = 'AiWorkflowIDE';
