/**
 * 操作用户标准字段 `_cmaster`（v1）。
 *
 * 治理服务在 MCP、IDE、OpenAPI 三个入口启动运行时写入流程输入，流程从这里读取操作用户。
 * 设计见 docs/design/v1.4.0-MCP能力开放与权限管控设计.md 第 6.2 节。
 */

/** 流程输入里的保留字段名。流程定义不能把它声明为输入参数，任何入口传入的同名字段都会被丢弃重写 */
export const CMASTER_RESERVED_INPUT = '_cmaster' as const;

/** 当前支持的字段格式版本 */
export const CMASTER_CONTEXT_VERSION = 1 as const;

/** 运行从哪个入口启动 */
export type CmasterChannel = 'mcp' | 'ide' | 'openapi';

/** 操作用户：已认证的身份。团队数字人（共享客户端）调用时是负责人 */
export interface CmasterCaller {
    /** 缺省为 user；system 是业务系统的 OpenAPI 账号（设计 4.9），没有组织信息 */
    type?: 'user' | 'system';
    userId: string;
    userName: string;
    orgId?: string;
    orgName?: string;
}

/** 经哪个入口、哪个智能体客户端发起 */
export interface CmasterVia {
    channel: CmasterChannel;
    clientId?: string;
    clientName?: string;
    grantId?: string;
    /** 共享客户端（团队数字人，以负责人名义授权） */
    shared?: boolean;
}

/** 平台自报、未经核实的信息。只能展示与记录，不能用于权限判断 */
export interface CmasterUntrusted {
    /** 团队数字人所在群里实际发起请求的人 */
    requester?: string | null;
    conversationId?: string | null;
}

export interface CmasterContext {
    v: typeof CMASTER_CONTEXT_VERSION;
    caller: CmasterCaller;
    via: CmasterVia;
    untrusted?: CmasterUntrusted;
    requestId?: string;
    planId?: string;
    /** ISO 8601 */
    startedAt?: string;
    /** 浏览器沙箱注入的模拟值，不是治理服务写入的 */
    simulated?: boolean;
}
