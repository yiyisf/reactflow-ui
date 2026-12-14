/** MCP 授权范围（设计 4.6） */
export const SCOPE_READ = 'cmaster.capability.read';
export const SCOPE_RUN = 'cmaster.run';
export const SCOPE_DRAFT = 'cmaster.draft.write';

export const ALL_SCOPES = [SCOPE_READ, SCOPE_RUN, SCOPE_DRAFT] as const;
export type CmasterScope = (typeof ALL_SCOPES)[number];

/**
 * 受保护资源元数据里的 scopes_supported 默认值：只读 + 运行。
 *
 * 设计 4.6 原定只列最小集合（只读）、其余靠 403 + insufficient_scope 按需升级。2026-12-13 实测：
 * TS SDK 1.32.2 收到 403 时如果手里有刷新令牌，只会刷新（范围不变）后重试，第二次 403 即放弃，
 * 首批调用方因此永远拿不到 cmaster.run。改为默认一次申请只读 + 运行，用户仍可在确认页去掉「运行」；
 * 403 质询保留，供支持按需升级的客户端使用。可用 PRM_SCOPES_SUPPORTED 改回只读。2026-12-14 确认，设计 4.6 已修订。
 */
export const SCOPES_ADVERTISED = [SCOPE_READ, SCOPE_RUN];

/** 每个工具需要的 scope；写类工具同时需要只读（便于确认页一次给全） */
export const TOOL_SCOPES: Record<string, readonly CmasterScope[]> = {
  search_capabilities: [SCOPE_READ],
  describe_capability: [SCOPE_READ],
  get_run: [SCOPE_READ],
  explain_workflow: [SCOPE_READ],
  plan_capability_run: [SCOPE_READ, SCOPE_RUN],
  apply_plan: [SCOPE_READ, SCOPE_RUN],
  cancel_run: [SCOPE_READ, SCOPE_RUN],
};

/** 会产生影响的工具：同步写审计、逐次查吊销、急停未知时拒绝 */
export const WRITE_TOOLS = new Set(['plan_capability_run', 'apply_plan', 'cancel_run']);

export function missingScopes(granted: readonly string[], tool: string): CmasterScope[] {
  const need = TOOL_SCOPES[tool];
  if (!need) return [];
  return need.filter((s) => !granted.includes(s));
}
