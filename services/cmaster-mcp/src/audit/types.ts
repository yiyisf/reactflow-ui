/** 审计事件（设计 11.2、11.3）。不写令牌、授权码、交接码、密码与参数明文。 */
export type AuditCategory = 'auth' | 'mcp_call' | 'decision' | 'run' | 'admin';

export interface AuditEvent {
  category: AuditCategory;
  /** 如 tool_call、token_issued、grant_revoked、scope_challenge */
  eventType: string;
  requestId?: string;
  traceId?: string;
  principalId?: string;
  clientId?: string;
  grantId?: string;
  capabilityId?: string;
  capabilityVer?: number;
  toolOrAction?: string;
  planId?: string;
  approvalId?: string;
  workflowId?: string;
  taskId?: string;
  resources?: unknown;
  /** 规范化参数的 SHA-256 */
  paramsDigest?: string;
  decision?: 'allow' | 'deny' | 'approval_required' | 'n/a';
  reasonCode?: string;
  policyVersion?: string;
  outcome?: string;
  latencyMs?: number;
  /** 打码后的补充信息；共享客户端的平台自报请求人放这里，标注未核实 */
  detail?: Record<string, unknown>;
}

/** 已进入哈希链的一行 */
export interface AuditRow extends AuditEvent {
  eventTime: string;
  writer: string;
  writerSeq: number;
  /** 十六进制 */
  prevHash: string;
  hash: string;
}

export interface ChainHead {
  writerSeq: number;
  hash: string;
}

export interface AuditStore {
  loadHead(writer: string): Promise<ChainHead | null>;
  /** 在一个事务里追加，全部成功或全部失败 */
  append(rows: AuditRow[]): Promise<void>;
}
