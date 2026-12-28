/**
 * v1.4.0 AI 能力开放的扩展点契约：能力登记与开放清单、智能体授权管理。
 * 设计见 docs/design/v1.4.0-MCP能力开放与权限管控设计.md 第 4、5.2、12.4 节，
 * 实施计划见 docs/v1.4.0-beta-release-plan.md。
 *
 * SDK 不直连后端：宿主把 CapabilityExposureProvider 接到治理服务，
 * 把 AgentGrantProvider 接到 CMASTER MCP 服务的授权管理接口（可经治理服务转发）。
 */

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';

/**
 * 客户端注册方式：预注册、客户端元数据文档、动态注册（名称由客户端自报，未经核实）。
 * system 是业务系统的 OpenAPI 账号（经网关 AK/SK 认证，设计 4.9），没有授权记录；不用于 OpenListEntry.clientTypes。
 */
export type ClientRegistration = 'registered' | 'cimd' | 'dcr' | 'system';

export type CapabilityReviewStatus = 'pending' | 'approved' | 'rejected';

/** 输出字段的披露方式：返回给智能体 / 打码后返回 / 只给人看 */
export type OutputDisclosure = 'return' | 'mask' | 'human_only';

export interface CapabilityViewer {
    user: { id: string; name: string };
    /** CMASTER 管理员：可以修改开放清单、停用客户端 */
    isAdmin: boolean;
}

/** 能力的副作用（设计 5.2，beta.1）。删除且不可逆的能力由服务端判为 L3 */
export interface CapabilitySideEffects {
    kind: 'read' | 'write' | 'delete';
    /** 写 / 删除是否可逆；只读时忽略 */
    reversible: boolean;
    /** 回滚用的能力 ID（可选，可逆时建议填写） */
    rollbackCapabilityId?: string;
    /** 补充说明，例如「只影响测试环境的快照」 */
    note?: string;
}

/** 能力登记的内容（由能力负责人填写，平台评审） */
export interface CapabilityExposureDraft {
    workflowName: string;
    version: number;
    /** 给模型看的说明，由 CMASTER 维护，客户端不能改写 */
    description: string;
    /** 按输出字段（点号路径）设置披露方式；未列出的字段默认只给人看 */
    outputDisclosure: Record<string, OutputDisclosure>;
    /** 团队数字人（共享客户端）能否调用，默认 false */
    allowSharedClients: boolean;
    owner: { id: string; name: string };
    /** 副作用与回滚（beta.1 新增；beta.0 的宿主可以不返回） */
    sideEffects?: CapabilitySideEffects;
}

export interface CapabilityExposure extends CapabilityExposureDraft {
    capabilityId: string;
    reviewStatus: CapabilityReviewStatus;
    reviewComment?: string;
    riskLevel: RiskLevel;
    updatedAt: string;
}

/** 服务端对一个流程版本的分析：风险级别与依据，以及不满足开放条件的地方（设计 6.3） */
export interface CapabilityAnalysis {
    riskLevel: RiskLevel;
    /** 风险级别的依据：哪个步骤的哪个动作 */
    riskReasons: Array<{ taskRef: string; action: string; level: RiskLevel }>;
    /** 不满足开放条件的地方；非空时不能提交 */
    blockers: Array<{ taskRef?: string; message: string }>;
}

/** 开放清单里的一项（设计 5.2.1）。开放给谁沿用 CMASTER 按组织开放流程的权限，这里不配置 */
export interface OpenListEntry {
    capabilityId: string;
    workflowName: string;
    version: number;
    displayName: string;
    /** 服务端计算的风险级别 */
    riskLevel: RiskLevel;
    /** 管理员调高后的风险级别；只能调高，不能低于 riskLevel */
    riskOverride?: Exclude<RiskLevel, 'L0'>;
    exposedViaMcp: boolean;
    /** 团队数字人（共享客户端）能否调用，默认 false */
    allowSharedClients: boolean;
    clientTypes: ClientRegistration[];
    /** 开放给哪些系统账号（OpenAPI 账号的 loginName）；不返回或为空表示不开放给任何系统（设计 4.9） */
    allowedSystemAccounts?: string[];
    quota: { perMinute: number };
    updatedAt: string;
    updatedBy: string;
    /** 能力登记时声明的副作用（beta.1，可选；未声明时界面显示「未声明」） */
    sideEffects?: CapabilitySideEffects;
}

export type OpenListPatch = Partial<Pick<OpenListEntry, 'riskOverride' | 'exposedViaMcp' | 'allowSharedClients' | 'clientTypes' | 'allowedSystemAccounts' | 'quota'>>;

export interface OpenListChange {
    at: string;
    by: string;
    reason: string;
    /** 改了哪些字段：字段名 → [修改前, 修改后] */
    diff: Partial<Record<keyof OpenListPatch, [unknown, unknown]>>;
}

export interface CapabilityExposureProvider {
    /** 当前用户与是否为 CMASTER 管理员 */
    getViewer(signal?: AbortSignal): Promise<CapabilityViewer>;
    /** 流程版本的登记情况；没有登记时返回 null */
    getExposure(workflowName: string, version: number, signal?: AbortSignal): Promise<CapabilityExposure | null>;
    analyze(workflowName: string, version: number, signal?: AbortSignal): Promise<CapabilityAnalysis>;
    submit(draft: CapabilityExposureDraft): Promise<{ capabilityId: string; reviewStatus: CapabilityReviewStatus }>;
    withdraw(capabilityId: string, reason: string): Promise<void>;
    /** 开放清单（管理员）。宿主不提供时，开放清单管理只读或不显示 */
    listOpenList?(signal?: AbortSignal): Promise<OpenListEntry[]>;
    /** 修改开放清单；必须带原因。风险级别调低、配额不是正整数时应拒绝 */
    updateOpenListEntry?(capabilityId: string, patch: OpenListPatch, reason: string): Promise<OpenListEntry>;
    listOpenListChanges?(capabilityId: string, signal?: AbortSignal): Promise<OpenListChange[]>;
    /** 急停（设计 7.4，beta.1，管理员）：当前生效与历史记录 */
    listKillSwitches?(signal?: AbortSignal): Promise<KillSwitch[]>;
    /** 启用急停；必须带原因。同一目标已有生效中的急停时返回它，不新建 */
    activateKillSwitch?(target: KillSwitchTarget, reason: string): Promise<KillSwitch>;
    /** 解除急停；必须带原因。客户端、用户粒度解除后不恢复已吊销的授权 */
    releaseKillSwitch?(id: string, reason: string): Promise<KillSwitch>;
}

/** 急停的粒度与对象（设计 7.4） */
export type KillSwitchTarget =
    /** 所有 MCP 调用拒绝；keepReadOnly 为 true 时只读查询照常 */
    | { scope: 'global'; keepReadOnly: boolean }
    /** 停用客户端并吊销其名下全部授权 */
    | { scope: 'client'; clientId: string }
    /** 能力下线，未执行的计划作废；terminateRunning 为 true 时终止运行中的实例 */
    | { scope: 'capability'; capabilityId: string; terminateRunning: boolean }
    /** 吊销该用户的全部授权 */
    | { scope: 'user'; userId: string };

export interface KillSwitch {
    id: string;
    target: KillSwitchTarget;
    /** 展示用：客户端名、能力名、用户名 */
    targetLabel?: string;
    status: 'active' | 'released';
    activatedAt: string;
    activatedBy: string;
    reason: string;
    releasedAt?: string;
    releasedBy?: string;
    releaseReason?: string;
    /** 生效结果摘要 */
    effect?: { revokedGrants?: number; terminatedRuns?: number };
}

/** MCP 授权范围（设计 4.6） */
export type AgentScope = 'cmaster.capability.read' | 'cmaster.run' | 'cmaster.draft.write';

export interface AgentClientRef {
    id: string;
    name: string;
    registration: ClientRegistration;
    /** 共享客户端（团队数字人） */
    shared: boolean;
}

/** 用户给某个智能体客户端的一条授权 */
export interface AgentGrant {
    grantId: string;
    client: AgentClientRef;
    scopes: AgentScope[];
    createdAt: string;
    lastUsedAt?: string;
    /** 刷新令牌的绝对到期时间 */
    expiresAt: string;
}

/** 授权下的一次调用（审计摘要） */
export interface AgentActivity {
    at: string;
    tool: string;
    capabilityId?: string;
    /** 对应的流程实例 ID（运行类调用才有） */
    workflowId?: string;
    outcome: 'success' | 'denied' | 'failed';
    /** 拒绝或失败的原因 */
    reason?: string;
    /** 共享客户端时平台自报的请求人，未核实 */
    untrustedRequester?: string;
}

/** 管理员视图里的客户端 */
export interface AgentClient extends AgentClientRef {
    /** 负责人（预注册的平台、团队数字人） */
    owner?: { id: string; name: string };
    platform?: string;
    /** 只有预注册客户端返回 */
    redirectUris?: string[];
    /** 当前密钥的到期时间；到期前要轮换，否则平台无法换取与刷新令牌 */
    secretExpiresAt?: string;
    /** 轮换后旧密钥最晚到什么时候还能用 */
    previousSecretValidUntil?: string;
    status: 'active' | 'disabled';
    grantCount: number;
    createdAt: string;
    lastUsedAt?: string;
}

/** 登记预注册客户端：服务端智能体平台、团队数字人，或固定 client_id 的本地工具（设计 4.4） */
export interface AgentClientDraft {
    /** 不填时自动生成 */
    clientId?: string;
    name: string;
    /** confidential：服务端平台，有密钥；public：本地工具，没有密钥，只允许本机回调地址 */
    kind: 'confidential' | 'public';
    redirectUris: string[];
    /** 默认查看 + 运行 */
    scopes?: AgentScope[];
    /** 共享客户端（团队数字人）；登记后不能改 */
    shared?: boolean;
    /** 服务端平台必填 */
    owner?: { id: string; name: string };
    platform?: string;
}

/** 登记或轮换的结果。clientSecret 只返回这一次，不要写日志或持久化 */
export interface AgentClientCredentials {
    clientId: string;
    clientSecret?: string;
    clientSecretExpiresAt?: string;
    previousSecretValidUntil?: string;
}

export interface AgentGrantProvider {
    listMyGrants(signal?: AbortSignal): Promise<AgentGrant[]>;
    revoke(grantId: string): Promise<void>;
    listActivity(
        grantId: string,
        page?: { cursor?: string },
        signal?: AbortSignal,
    ): Promise<{ items: AgentActivity[]; nextCursor?: string }>;
    /** 管理员：全部客户端 */
    listClients?(signal?: AbortSignal): Promise<AgentClient[]>;
    /** 管理员：停用客户端并吊销其名下全部授权；必须带原因 */
    disableClient?(clientId: string, reason: string): Promise<void>;
    /** 管理员：登记预注册客户端；必须带原因 */
    registerClient?(draft: AgentClientDraft, reason: string): Promise<AgentClientCredentials>;
    /** 管理员：修改预注册客户端；是否共享与授权范围不能改 */
    updateClient?(clientId: string, patch: Partial<Pick<AgentClientDraft, 'name' | 'redirectUris' | 'owner' | 'platform'>>, reason: string): Promise<void>;
    /** 管理员：轮换密钥。旧密钥在 overlapDays 天内（0–30，默认 7）继续有效，0 表示全部旧密钥立即失效 */
    rotateClientSecret?(clientId: string, options: { overlapDays?: number }, reason: string): Promise<AgentClientCredentials>;
    /** 管理员（beta.1）：按客户端或用户查看具体授权，结果带授权人 */
    listGrants?(
        filter: { clientId?: string; userId?: string },
        page?: { cursor?: string },
        signal?: AbortSignal,
    ): Promise<{ items: AdminAgentGrant[]; nextCursor?: string }>;
    /** 管理员（beta.1）：撤销某个用户的授权；必须带原因 */
    revokeGrantAsAdmin?(grantId: string, reason: string): Promise<void>;
}

/** 管理员视图里的授权：带授权人 */
export interface AdminAgentGrant extends AgentGrant {
    user: { id: string; name: string };
}
