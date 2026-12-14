import type { CallToolResult } from '@modelcontextprotocol/server';
import { GovernanceError, GovernanceUnavailableError } from '../governance/types.js';
import { AuditWriteError } from '../audit/writer.js';
import { RevocationUnavailableError } from '../auth/revocation.js';

/** 工具错误码（设计第 8 节），每个都附「下一步怎么做」的中文说明 */
export type ToolErrorCode =
  | 'consent_required'
  | 'forbidden'
  | 'plan_stale'
  | 'quota_exceeded'
  | 'budget_exhausted'
  | 'frozen'
  | 'channel_disabled'
  | 'not_found'
  | 'invalid_params'
  | 'unavailable';

export interface ToolErrorBody {
  code: ToolErrorCode;
  message: string;
  nextStep: string;
}

const DEFAULT_NEXT_STEP: Record<ToolErrorCode, string> = {
  consent_required: '请用户在授权页面同意所需的范围后重试。',
  forbidden: '用 search_capabilities 查看你可以使用的能力；需要开通时联系能力负责人。',
  plan_stale: '用 plan_capability_run 重新生成计划后再执行。',
  quota_exceeded: '稍后再试；如果需要更高的调用量，联系 CMASTER 管理员调整配额。',
  budget_exhausted: '今天的写操作预算已用完，请用户在 CMASTER 的授权管理里续期。',
  frozen: '这项操作已被急停，等管理员解除后再试。',
  channel_disabled: 'CMASTER 已暂停经 MCP 的调用，等管理员解除急停后再试。',
  not_found: '检查 ID 是否正确；能力 ID 用 search_capabilities 查询，运行 ID 来自 apply_plan 的结果。',
  invalid_params: '按 describe_capability 返回的 inputSchema 修改参数后重试。',
  unavailable: '稍后重试；持续失败时联系 CMASTER 管理员。没有执行任何变更。',
};

export class ToolError extends Error {
  readonly body: ToolErrorBody;
  constructor(code: ToolErrorCode, message: string, nextStep?: string) {
    super(message);
    this.name = 'ToolError';
    this.body = { code, message, nextStep: nextStep ?? DEFAULT_NEXT_STEP[code] };
  }
}

/** 把各种异常映射成工具错误；未知异常不透露细节 */
export function toToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  if (err instanceof GovernanceError) {
    const code: ToolErrorCode = err.code;
    return new ToolError(code, err.message, err.nextStep);
  }
  if (err instanceof GovernanceUnavailableError) {
    return new ToolError('unavailable', 'CMASTER 治理服务暂时不可用。');
  }
  if (err instanceof AuditWriteError) {
    return new ToolError('unavailable', '审计记录写入失败，为安全起见本次操作没有执行。');
  }
  if (err instanceof RevocationUnavailableError) {
    return new ToolError('unavailable', '无法确认授权状态，为安全起见本次操作没有执行。');
  }
  return new ToolError('unavailable', 'CMASTER MCP 服务内部错误。');
}

export function toolErrorResult(error: ToolError): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `${error.body.message}\n下一步：${error.body.nextStep}\n（错误码 ${error.body.code}）` }],
    structuredContent: { error: error.body },
  };
}
