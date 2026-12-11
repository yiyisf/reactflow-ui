import type {
  AgentActivity,
  AgentClient,
  AgentGrant,
  AgentGrantProvider,
  CapabilityAnalysis,
  CapabilityExposure,
  CapabilityExposureProvider,
  OpenListChange,
  OpenListEntry,
  OpenListPatch,
  RiskLevel,
} from '../../exposure/types';
import type { WorkflowDef } from '../../types/conductor';
import { analyzeCmasterUsage } from '../../cmaster/analyze';
import { DEMO_WORKFLOW_NAMES, createDemoLibraryData } from './libraryData';
import { createMockServerError } from './mockGovernanceProvider';
import { DEMO_USER } from './mockOnboardingProvider';

/**
 * 演示用「能力登记与开放清单」「智能体授权管理」服务端模拟（仅 Demo 使用，不从包入口导出）。
 * 全部在内存中，带模拟延迟，可注入失败，尊重 AbortSignal；开关、撤销后再次查询仍然生效。
 */

export interface MockExposureOptions {
  /** 模拟网络延迟（毫秒），默认 300；0 = 不延迟 */
  latencyMs?: number;
  /** 演示用户，默认 DEMO_USER */
  user?: { id: string; name: string };
  /** 演示用户是否为 CMASTER 管理员，默认 true（演示站要能看到开放清单管理） */
  isAdmin?: boolean;
  /** 固定「现在」，便于测试；默认 Date.now */
  now?: () => number;
  /**
   * 演示站没有真实的发布：返回同名流程的当前画布定义时，按它检查开放条件（便于演示「改好后提交」）。
   * 不提供或返回 null 时，按演示流程库里的最新发布版本检查。
   */
  getDraftDef?: (workflowName: string) => WorkflowDef | null;
}

interface FailureControl {
  /** 让接下来的 count 次请求失败（默认 1 次） */
  failNext(count?: number): void;
  setFailing(on: boolean): void;
  setLatency(ms: number): void;
  readonly requestCount: number;
}

export interface MockCapabilityProvider extends CapabilityExposureProvider, FailureControl {
  setAdmin(isAdmin: boolean): void;
}

export interface MockAgentGrantProvider extends AgentGrantProvider, FailureControl {}

function abortError(): Error {
  const e = new Error('请求已取消');
  e.name = 'AbortError';
  return e;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createGate(initialLatency: number) {
  let latency = initialLatency;
  let failing = false;
  let failRemaining = 0;
  let requests = 0;
  return {
    async enter(signal?: AbortSignal): Promise<void> {
      await delay(latency, signal);
      requests += 1;
      if (failing) throw createMockServerError();
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw createMockServerError();
      }
    },
    control: {
      failNext(count = 1) {
        failRemaining = Math.max(0, count);
      },
      setFailing(on: boolean) {
        failing = on;
      },
      setLatency(ms: number) {
        latency = ms;
      },
      get requestCount() {
        return requests;
      },
    } satisfies FailureControl,
  };
}

const RISK_ORDER: RiskLevel[] = ['L0', 'L1', 'L2', 'L3'];
const riskRank = (r: RiskLevel) => RISK_ORDER.indexOf(r);

/** 演示流程的风险级别（真实环境由服务端按步骤动作计算） */
const DEMO_RISK: Record<string, { level: RiskLevel; action: string }> = {
  [DEMO_WORKFLOW_NAMES.METRIC]: { level: 'L0', action: '查询监控指标' },
  [DEMO_WORKFLOW_NAMES.QUERY_CI]: { level: 'L0', action: '查询配置项' },
  [DEMO_WORKFLOW_NAMES.ECS_SNAPSHOT]: { level: 'L2', action: '创建云主机快照' },
  [DEMO_WORKFLOW_NAMES.AUTO_SCALE]: { level: 'L2', action: '调整弹性伸缩组' },
  [DEMO_WORKFLOW_NAMES.FULL_DEPLOY]: { level: 'L3', action: '应用全量发布' },
};

/** 演示流程库里某个流程的最新发布版本 */
function latestPublished(name: string): WorkflowDef | null {
  const entry = createDemoLibraryData().workflows.find((w) => w.name === name);
  const v = entry?.versions.filter((x) => x.status === 'PUBLISHED').at(-1);
  return (v?.record.def as WorkflowDef | undefined) ?? null;
}

/** 按设计 6.3 检查开放条件（与 SDK 的静态分析一致；真实服务端还会做更多检查） */
function analyzeDef(def: WorkflowDef | null, name: string): CapabilityAnalysis {
  const risk = DEMO_RISK[name] ?? { level: 'L1' as RiskLevel, action: '运行流程' };
  const blockers: CapabilityAnalysis['blockers'] = [];
  if (!def) {
    blockers.push({ message: '流程库里找不到这个流程的已发布版本，请先发布' });
  } else {
    const usage = analyzeCmasterUsage(def);
    if (usage.declaresReservedInput) {
      blockers.push({ message: '流程把 _cmaster 声明成了输入参数，请删除：操作用户由治理服务写入' });
    }
    if (!usage.readsCaller) {
      blockers.push({ message: '流程没有读取操作用户（${workflow.input._cmaster.caller.userId}），无法按调用人检查权限' });
    }
    for (const ref of usage.subWorkflowsMissingCmaster) {
      blockers.push({ taskRef: ref, message: `子流程 ${ref} 没有传入 _cmaster，子流程拿不到操作用户` });
    }
    for (const ref of usage.untrustedInConditions) {
      blockers.push({ taskRef: ref, message: `${ref} 用平台自报的信息（_cmaster.untrusted）做判断，请改用 _cmaster.caller` });
    }
    if (risk.level === 'L3') {
      blockers.push({ message: '不可逆操作（L3）在 v1.5.0 之前不经 MCP 开放' });
    }
  }
  const firstTask = def?.tasks?.[0]?.taskReferenceName ?? 'task';
  return { riskLevel: risk.level, riskReasons: [{ taskRef: firstTask, action: risk.action, level: risk.level }], blockers };
}

export function createMockCapabilityProvider(options: MockExposureOptions = {}): MockCapabilityProvider {
  const gate = createGate(options.latencyMs ?? 300);
  const defFor = (name: string): WorkflowDef | null => {
    const draft = options.getDraftDef?.(name);
    return draft && draft.name === name ? draft : latestPublished(name);
  };
  const user = options.user ?? { ...DEMO_USER };
  let isAdmin = options.isAdmin ?? true;
  const now = options.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  let seq = 0;

  const seedAt = new Date(now() - 3 * 86_400_000).toISOString();
  const exposures = new Map<string, CapabilityExposure>();
  const openList = new Map<string, OpenListEntry>();
  const changes = new Map<string, OpenListChange[]>();

  const seed = (
    name: string,
    displayName: string,
    reviewStatus: CapabilityExposure['reviewStatus'],
    entry: Pick<OpenListEntry, 'exposedViaMcp' | 'allowSharedClients' | 'clientTypes'> & { perMinute: number },
  ) => {
    const def = latestPublished(name);
    const version = def?.version ?? 1;
    seq += 1;
    const capabilityId = `cap-${seq}`;
    const riskLevel = DEMO_RISK[name]?.level ?? 'L1';
    exposures.set(name, {
      capabilityId,
      workflowName: name,
      version,
      description: `${displayName}。`,
      outputDisclosure: {},
      allowSharedClients: entry.allowSharedClients,
      owner: { id: 'u-zhangsan', name: '张三' },
      reviewStatus,
      riskLevel,
      updatedAt: seedAt,
    });
    if (reviewStatus === 'approved') {
      openList.set(capabilityId, {
        capabilityId,
        workflowName: name,
        version,
        displayName,
        riskLevel,
        exposedViaMcp: entry.exposedViaMcp,
        allowSharedClients: entry.allowSharedClients,
        clientTypes: [...entry.clientTypes],
        quota: { perMinute: entry.perMinute },
        updatedAt: seedAt,
        updatedBy: '张三',
      });
      changes.set(capabilityId, []);
    }
  };

  seed(DEMO_WORKFLOW_NAMES.METRIC, '查询监控指标', 'approved', {
    exposedViaMcp: true, allowSharedClients: true, clientTypes: ['registered', 'cimd', 'dcr'], perMinute: 60,
  });
  seed(DEMO_WORKFLOW_NAMES.ECS_SNAPSHOT, '云主机快照', 'approved', {
    exposedViaMcp: true, allowSharedClients: false, clientTypes: ['registered', 'cimd'], perMinute: 10,
  });
  seed(DEMO_WORKFLOW_NAMES.AUTO_SCALE, '告警自动扩容', 'pending', {
    exposedViaMcp: false, allowSharedClients: false, clientTypes: ['registered'], perMinute: 10,
  });

  const requireAdmin = () => {
    if (!isAdmin) throw new Error('只有 CMASTER 管理员可以修改开放清单');
  };

  return {
    ...gate.control,
    setAdmin(v) {
      isAdmin = v;
    },

    async getViewer(signal) {
      await gate.enter(signal);
      return { user: { ...user }, isAdmin };
    },

    async getExposure(workflowName, version, signal) {
      await gate.enter(signal);
      const e = exposures.get(workflowName);
      return e && e.version === version ? structuredClone(e) : null;
    },

    async analyze(workflowName, _version, signal) {
      await gate.enter(signal);
      return analyzeDef(defFor(workflowName), workflowName);
    },

    async submit(draft) {
      await gate.enter();
      const analysis = analyzeDef(defFor(draft.workflowName), draft.workflowName);
      if (analysis.blockers.length > 0) {
        throw new Error(`不满足开放条件：${analysis.blockers[0].message}`);
      }
      if (!draft.description.trim()) throw new Error('请填写给模型看的说明');
      const prev = exposures.get(draft.workflowName);
      seq += 1;
      const capabilityId = prev?.capabilityId ?? `cap-${seq}`;
      exposures.set(draft.workflowName, {
        ...structuredClone(draft),
        capabilityId,
        reviewStatus: 'pending',
        riskLevel: analysis.riskLevel,
        updatedAt: iso(),
      });
      return { capabilityId, reviewStatus: 'pending' };
    },

    async withdraw(capabilityId, reason) {
      await gate.enter();
      if (!reason.trim()) throw new Error('请填写撤回原因');
      for (const [name, e] of exposures) {
        if (e.capabilityId === capabilityId) {
          exposures.delete(name);
          openList.delete(capabilityId);
          return;
        }
      }
      throw new Error('能力不存在或已撤回');
    },

    async listOpenList(signal) {
      await gate.enter(signal);
      return [...openList.values()].map((e) => structuredClone(e));
    },

    async updateOpenListEntry(capabilityId, patch: OpenListPatch, reason) {
      await gate.enter();
      requireAdmin();
      if (!reason.trim()) throw new Error('请填写修改原因');
      const cur = openList.get(capabilityId);
      if (!cur) throw new Error('开放清单里没有这个能力');
      if (patch.riskOverride !== undefined && riskRank(patch.riskOverride) < riskRank(cur.riskLevel)) {
        throw new Error(`风险级别只能调高，不能低于计算结果 ${cur.riskLevel}`);
      }
      if (patch.quota !== undefined && !(Number.isInteger(patch.quota.perMinute) && patch.quota.perMinute > 0)) {
        throw new Error('每分钟配额必须是正整数');
      }
      if (patch.clientTypes !== undefined && patch.clientTypes.length === 0) {
        throw new Error('至少允许一种客户端类型；要停止开放请关闭「经 MCP 开放」');
      }
      const diff: OpenListChange['diff'] = {};
      const next: OpenListEntry = { ...cur };
      for (const k of Object.keys(patch) as (keyof OpenListPatch)[]) {
        const before = cur[k];
        const after = patch[k];
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        diff[k] = [structuredClone(before), structuredClone(after)];
        (next as unknown as Record<string, unknown>)[k] = structuredClone(after);
      }
      next.updatedAt = iso();
      next.updatedBy = user.name;
      openList.set(capabilityId, next);
      if (Object.keys(diff).length > 0) {
        changes.get(capabilityId)?.unshift({ at: next.updatedAt, by: user.name, reason: reason.trim(), diff });
      }
      return structuredClone(next);
    },

    async listOpenListChanges(capabilityId, signal) {
      await gate.enter(signal);
      return structuredClone(changes.get(capabilityId) ?? []);
    },
  };
}

export function createMockAgentGrantProvider(options: MockExposureOptions = {}): MockAgentGrantProvider {
  const gate = createGate(options.latencyMs ?? 300);
  const isAdmin = options.isAdmin ?? true;
  const now = options.now ?? Date.now;
  const day = 86_400_000;
  const at = (offsetMs: number) => new Date(now() + offsetMs).toISOString();

  const clients = new Map<string, AgentClient>([
    ['cl-opencode', {
      id: 'cl-opencode', name: 'opencode', registration: 'cimd', shared: false, status: 'active',
      grantCount: 1, createdAt: at(-20 * day), lastUsedAt: at(-3_600_000),
    }],
    ['cl-mcporter', {
      id: 'cl-mcporter', name: 'mcporter', registration: 'dcr', shared: false, status: 'active',
      grantCount: 1, createdAt: at(-6 * day), lastUsedAt: at(-2 * day),
    }],
    ['cl-ops-dh', {
      id: 'cl-ops-dh', name: '运维数字人', registration: 'registered', shared: true, status: 'active',
      owner: { id: 'demo-user', name: '演示用户' }, grantCount: 1, createdAt: at(-10 * day), lastUsedAt: at(-600_000),
    }],
  ]);

  const grants = new Map<string, AgentGrant>();
  const activity = new Map<string, AgentActivity[]>();
  const addGrant = (grantId: string, clientId: string, scopes: AgentGrant['scopes'], createdDaysAgo: number, items: AgentActivity[]) => {
    const c = clients.get(clientId)!;
    grants.set(grantId, {
      grantId,
      client: { id: c.id, name: c.name, registration: c.registration, shared: c.shared },
      scopes,
      createdAt: at(-createdDaysAgo * day),
      ...(c.lastUsedAt ? { lastUsedAt: c.lastUsedAt } : {}),
      expiresAt: at((30 - createdDaysAgo) * day),
    });
    activity.set(grantId, items);
  };
  addGrant('gr-1', 'cl-opencode', ['cmaster.capability.read', 'cmaster.run'], 12, [
    { at: at(-3_600_000), tool: 'apply_plan', capabilityId: 'cap-2', workflowId: 'wf-demo-1001', outcome: 'success' },
    { at: at(-3_700_000), tool: 'plan_capability_run', capabilityId: 'cap-2', outcome: 'success' },
    { at: at(-day), tool: 'apply_plan', capabilityId: 'cap-2', workflowId: 'wf-demo-0998', outcome: 'denied', reason: '演示用户 没有 订单系统 的快照权限' },
    { at: at(-2 * day), tool: 'search_capabilities', outcome: 'success' },
  ]);
  addGrant('gr-2', 'cl-mcporter', ['cmaster.capability.read'], 6, [
    { at: at(-2 * day), tool: 'search_capabilities', outcome: 'success' },
  ]);
  addGrant('gr-3', 'cl-ops-dh', ['cmaster.capability.read', 'cmaster.run'], 10, [
    { at: at(-600_000), tool: 'apply_plan', capabilityId: 'cap-1', workflowId: 'wf-demo-1003', outcome: 'success', untrustedRequester: '李四' },
    { at: at(-900_000), tool: 'apply_plan', capabilityId: 'cap-1', workflowId: 'wf-demo-1002', outcome: 'failed', reason: '监控服务超时', untrustedRequester: '王五' },
  ]);

  const PAGE = 20;
  const requireAdmin = () => {
    if (!isAdmin) throw new Error('只有 CMASTER 管理员可以管理客户端');
  };

  return {
    ...gate.control,

    async listMyGrants(signal) {
      await gate.enter(signal);
      return [...grants.values()].map((g) => structuredClone(g));
    },

    async revoke(grantId) {
      await gate.enter();
      const g = grants.get(grantId);
      if (!g) throw new Error('授权不存在或已撤销');
      grants.delete(grantId);
      activity.delete(grantId);
      const c = clients.get(g.client.id);
      if (c) c.grantCount = Math.max(0, c.grantCount - 1);
    },

    async listActivity(grantId, page, signal) {
      await gate.enter(signal);
      const items = activity.get(grantId);
      if (!items) throw new Error('授权不存在或已撤销');
      const start = page?.cursor ? Number(page.cursor) : 0;
      const slice = items.slice(start, start + PAGE);
      const next = start + PAGE < items.length ? String(start + PAGE) : undefined;
      return { items: structuredClone(slice), ...(next ? { nextCursor: next } : {}) };
    },

    async listClients(signal) {
      await gate.enter(signal);
      requireAdmin();
      return [...clients.values()].map((c) => structuredClone(c));
    },

    async disableClient(clientId, reason) {
      await gate.enter();
      requireAdmin();
      if (!reason.trim()) throw new Error('请填写停用原因');
      const c = clients.get(clientId);
      if (!c) throw new Error('客户端不存在');
      c.status = 'disabled';
      for (const [id, g] of grants) {
        if (g.client.id === clientId) {
          grants.delete(id);
          activity.delete(id);
        }
      }
      c.grantCount = 0;
    },
  };
}
