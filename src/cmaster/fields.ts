/**
 * 流程里可以读取的 `_cmaster` 字段（设计 6.2）。
 * 专业模式补全、任务面板快捷片段、业务模式数据胶囊共用这一份清单。
 */

export interface CmasterFieldInfo {
    /** 相对 `workflow.input` 的路径，如 `_cmaster.caller.userId` */
    path: string;
    label: string;
    description: string;
    valueType: 'string' | 'boolean';
    /** false：平台自报、未经核实，不能用于权限判断 */
    trusted: boolean;
}

export const CMASTER_FIELDS: readonly CmasterFieldInfo[] = [
    { path: '_cmaster.caller.userId', label: '操作用户 ID', valueType: 'string', trusted: true,
        description: '由 CMASTER 写入的已认证用户（团队数字人调用时是负责人），用于权限检查' },
    { path: '_cmaster.caller.userName', label: '操作用户姓名', valueType: 'string', trusted: true,
        description: '由 CMASTER 写入的操作用户姓名' },
    { path: '_cmaster.caller.orgId', label: '操作用户所在组织 ID', valueType: 'string', trusted: true,
        description: '由 CMASTER 写入的组织 ID，可用于按组织检查权限' },
    { path: '_cmaster.caller.orgName', label: '操作用户所在组织', valueType: 'string', trusted: true,
        description: '由 CMASTER 写入的组织名称' },
    { path: '_cmaster.via.channel', label: '发起入口', valueType: 'string', trusted: true,
        description: 'mcp（智能体）、ide（人在 IDE 中运行）或 openapi（系统调用）' },
    { path: '_cmaster.via.clientName', label: '智能体客户端', valueType: 'string', trusted: true,
        description: '经 MCP 调用时的客户端名称，如 opencode；其他入口为空' },
    { path: '_cmaster.via.shared', label: '是否团队数字人', valueType: 'boolean', trusted: true,
        description: '共享客户端（团队数字人）调用时为 true，此时操作用户是负责人' },
    { path: '_cmaster.untrusted.requester', label: '群内请求人（未核实）', valueType: 'string', trusted: false,
        description: '平台自报、未经核实，只能展示或记录，不能用于权限或分支判断' },
];

/** `${workflow.input._cmaster.caller.userId}` 这样的完整表达式 */
export const cmasterExpr = (path: string): string => `\${workflow.input.${path}}`;
