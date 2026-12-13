/** MCP 授权范围（设计 4.6） */
export const SCOPE_READ = 'cmaster.capability.read';
export const SCOPE_RUN = 'cmaster.run';
export const SCOPE_DRAFT = 'cmaster.draft.write';

export const ALL_SCOPES = [SCOPE_READ, SCOPE_RUN, SCOPE_DRAFT] as const;
export type CmasterScope = (typeof ALL_SCOPES)[number];

/** 受保护资源元数据里只列最小集合，其余通过 403 + insufficient_scope 按需升级（设计 4.6） */
export const SCOPES_ADVERTISED = [SCOPE_READ];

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
