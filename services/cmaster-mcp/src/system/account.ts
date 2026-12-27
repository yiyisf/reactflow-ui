import type { ClientRegistration } from '../governance/types.js';

/**
 * 系统账号（设计 4.9）：业务系统用现有 OpenAPI 账号调用 MCP，账号已由网关按 AK/SK 认证。
 * 没有 OAuth 客户端与授权记录，客户端 ID 与授权 ID 都取 `system:<账号>`：
 * 停用、急停、审计、预算因此沿用同一套键，也不会与其他客户端（cm- / dcr- / HTTPS 地址）重名。
 */
export const SYSTEM_REGISTRATION: ClientRegistration = 'system';
const PREFIX = 'system:';

/** 见过的系统账号，存在 oidc_payload 表里，供管理员的客户端列表展示 */
export const SYSTEM_ACCOUNT_MODEL = 'CmasterSystemAccount';

export const systemClientId = (account: string) => PREFIX + account;
export const isSystemClientId = (clientId: string) => clientId.startsWith(PREFIX);
export const accountOfClientId = (clientId: string) => clientId.slice(PREFIX.length);
