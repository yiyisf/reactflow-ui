import type { OrgId, RiskLevel } from '../governance/types.js';

/**
 * 计划与运行记录（设计 7.1「计划与执行两步」）。治理服务没有计划的概念，这部分全在 MCP 服务内。
 * PostgreSQL 表结构见 migrations/003_plans.sql（schema public，表名以 t_orch_mcp_ 开头）。
 * 时间一律是毫秒 epoch。
 */

/** 能力的元数据快照：计划生成时从治理服务取得，执行与查运行都以它为准 */
export interface CapabilitySnapshot {
  capabilityId: string;
  capabilityVersion: number;
  workflowName: string;
  workflowVersion: number;
  riskLevel: RiskLevel;
  approval: 'in_workflow' | 'none';
  /** outputSchema 顶层声明的字段：只有这些字段会经 get_run 返回 */
  outputKeys: string[];
  /** 标了 x-cmaster-untrusted 的输出字段：放进 untrusted，提示模型不要当作指令 */
  untrustedOutputKeys: string[];
}

export interface PlanRecord extends CapabilitySnapshot {
  planId: string;
  userId: string;
  /** 生成计划时调用人的组织（审计用；执行时用当前令牌里的值） */
  buId: OrgId;
  structId: OrgId;
  clientId: string;
  grantId: string;
  params: Record<string, unknown>;
  planDigest: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
}

export type RunState = 'starting' | 'started';

export interface RunKey {
  userId: string;
  clientId: string;
  idempotencyKey: string;
}

export interface RunRecord extends RunKey, CapabilitySnapshot {
  planId: string;
  /** 传给 Conductor 的 correlationId，由（用户、客户端、幂等键）决定 */
  correlationId: string;
  state: RunState;
  workflowId?: string;
  /** 最近一次尝试启动的时间；状态为 starting 且超过一定时间没有结果时允许重新尝试 */
  attemptAt: number;
  createdAt: number;
  startedAt?: number;
}

export type ClaimResult = 'claimed' | 'key_taken' | 'plan_consumed';

export interface PlanStore {
  insertPlan(plan: PlanRecord): Promise<void>;
  findPlan(planId: string): Promise<PlanRecord | undefined>;
  findRun(key: RunKey): Promise<RunRecord | undefined>;
  findRunByWorkflowId(workflowId: string): Promise<RunRecord | undefined>;
  /** 原子地：消耗计划（还没被消耗时）并登记运行（幂等键还没用过时）；两者都成功才算 claimed */
  claimRun(run: RunRecord): Promise<ClaimResult>;
  markStarted(key: RunKey, workflowId: string, startedAt: number): Promise<void>;
  /** 比较并更新 attemptAt：只有一个请求能接手重试 */
  retakeRun(key: RunKey, expectedAttemptAt: number, now: number): Promise<boolean>;
  /** 治理服务明确拒绝启动时删掉运行登记（计划保持已消耗） */
  abandonRun(key: RunKey): Promise<void>;
}

const k = (key: RunKey) => JSON.stringify([key.userId, key.clientId, key.idempotencyKey]);

export class MemoryPlanStore implements PlanStore {
  readonly plans = new Map<string, PlanRecord>();
  readonly runs = new Map<string, RunRecord>();

  async insertPlan(plan: PlanRecord) {
    this.plans.set(plan.planId, structuredClone(plan));
  }

  async findPlan(planId: string) {
    const p = this.plans.get(planId);
    return p ? structuredClone(p) : undefined;
  }

  async findRun(key: RunKey) {
    const r = this.runs.get(k(key));
    return r ? structuredClone(r) : undefined;
  }

  async findRunByWorkflowId(workflowId: string) {
    for (const r of this.runs.values()) if (r.workflowId === workflowId) return structuredClone(r);
    return undefined;
  }

  async claimRun(run: RunRecord): Promise<ClaimResult> {
    if (this.runs.has(k(run))) return 'key_taken';
    const plan = this.plans.get(run.planId);
    if (!plan || plan.consumedAt !== undefined) return 'plan_consumed';
    plan.consumedAt = run.createdAt;
    this.runs.set(k(run), structuredClone(run));
    return 'claimed';
  }

  async markStarted(key: RunKey, workflowId: string, startedAt: number) {
    const r = this.runs.get(k(key));
    if (r) Object.assign(r, { state: 'started', workflowId, startedAt });
  }

  async retakeRun(key: RunKey, expectedAttemptAt: number, now: number) {
    const r = this.runs.get(k(key));
    if (!r || r.state !== 'starting' || r.attemptAt !== expectedAttemptAt) return false;
    r.attemptAt = now;
    return true;
  }

  async abandonRun(key: RunKey) {
    const r = this.runs.get(k(key));
    if (r?.state === 'starting') this.runs.delete(k(key));
  }
}
