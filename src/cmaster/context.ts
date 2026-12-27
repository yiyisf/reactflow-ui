import type { WorkflowInstance } from '../types/conductor';
import {
    CMASTER_CONTEXT_VERSION,
    CMASTER_RESERVED_INPUT,
    type CmasterChannel,
    type CmasterContext,
} from './types';

const CHANNELS: readonly CmasterChannel[] = ['mcp', 'ide', 'openapi'];

const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const optStr = (v: unknown): string | undefined => (nonEmpty(v) ? v : undefined);

/** 未经核实的字段：只接受字符串，其他一律当作没有 */
const untrustedStr = (v: unknown): string | null => (nonEmpty(v) ? v : null);

/**
 * 解析 `_cmaster` 的值本身。格式不对、版本未知或缺少必填字段时返回 null，不抛错。
 * 只保留已知字段，并做一次复制，调用方可以放心持有。
 */
export function parseCmasterContext(raw: unknown): CmasterContext | null {
    if (!isObj(raw)) return null;
    if (raw.v !== CMASTER_CONTEXT_VERSION) return null;

    const caller = raw.caller;
    if (!isObj(caller) || !nonEmpty(caller.userId) || !nonEmpty(caller.userName)) return null;

    const via = raw.via;
    if (!isObj(via) || !CHANNELS.includes(via.channel as CmasterChannel)) return null;

    const ctx: CmasterContext = {
        v: CMASTER_CONTEXT_VERSION,
        caller: {
            userId: caller.userId,
            userName: caller.userName,
            ...(caller.type === 'system' ? { type: 'system' as const } : {}),
            ...(optStr(caller.orgId) ? { orgId: caller.orgId as string } : {}),
            ...(optStr(caller.orgName) ? { orgName: caller.orgName as string } : {}),
        },
        via: {
            channel: via.channel as CmasterChannel,
            ...(optStr(via.clientId) ? { clientId: via.clientId as string } : {}),
            ...(optStr(via.clientName) ? { clientName: via.clientName as string } : {}),
            ...(optStr(via.grantId) ? { grantId: via.grantId as string } : {}),
            ...(via.shared === true ? { shared: true } : {}),
        },
    };
    if (isObj(raw.untrusted)) {
        ctx.untrusted = {
            requester: untrustedStr(raw.untrusted.requester),
            conversationId: untrustedStr(raw.untrusted.conversationId),
        };
    }
    if (optStr(raw.requestId)) ctx.requestId = raw.requestId as string;
    if (optStr(raw.planId)) ctx.planId = raw.planId as string;
    if (optStr(raw.startedAt)) ctx.startedAt = raw.startedAt as string;
    if (raw.simulated === true) ctx.simulated = true;
    return ctx;
}

/** 从流程输入里读取 `_cmaster`；没有或格式不对时返回 null */
export function readCmasterContext(input: unknown): CmasterContext | null {
    if (!isObj(input)) return null;
    return parseCmasterContext(input[CMASTER_RESERVED_INPUT]);
}

/**
 * 去掉输入里的 `_cmaster`。操作用户只能由治理服务写入，SDK 交给宿主的输入里不应出现它。
 * 不修改传入的对象；没有 `_cmaster` 时原样返回同一个对象。
 */
export function stripReservedInput<T extends Record<string, unknown>>(input: T): { input: T; removed: boolean } {
    if (!isObj(input) || !Object.prototype.hasOwnProperty.call(input, CMASTER_RESERVED_INPUT)) {
        return { input, removed: false };
    }
    const { [CMASTER_RESERVED_INPUT]: _removed, ...rest } = input;
    return { input: rest as T, removed: true };
}

/** 运行视图展示用的调用链摘要 */
export interface CallerSummary {
    /** 例：「张三 · 通过 opencode」「运维数字人 代 张三」「张三 · 在 IDE 中运行」 */
    text: string;
    caller: CmasterContext['caller'];
    channel: CmasterChannel;
    shared: boolean;
    simulated: boolean;
    /** 平台自报的请求人，未核实，只能作为次要信息展示 */
    untrustedRequester?: string;
}

/** 把 `_cmaster` 转成一行可读的调用链 */
export function describeCaller(ctx: CmasterContext): CallerSummary {
    const { caller, via } = ctx;
    const shared = via.shared === true;
    const simulated = ctx.simulated === true;
    let text: string;
    if (caller.type === 'system') {
        text = `${caller.userName}（业务系统） · 通过 ${via.channel === 'openapi' ? 'OpenAPI' : 'MCP'}`;
    } else if (shared && via.clientName) {
        text = `${via.clientName} 代 ${caller.userName}`;
    } else if (via.channel === 'mcp') {
        text = via.clientName ? `${caller.userName} · 通过 ${via.clientName}` : `${caller.userName} · 通过智能体`;
    } else if (via.channel === 'openapi') {
        text = `${caller.userName} · 通过 OpenAPI`;
    } else {
        text = `${caller.userName} · 在 IDE 中运行`;
    }
    if (simulated) text = `${caller.userName} · 模拟操作用户`;
    const requester = ctx.untrusted?.requester ?? undefined;
    return {
        text,
        caller,
        channel: via.channel,
        shared,
        simulated,
        ...(requester ? { untrustedRequester: requester } : {}),
    };
}

/**
 * 运行实例的调用链来源：优先读输入里的 `_cmaster`；
 * 宿主出于数据保护剥掉了 `input` 时，用宿主填的 `delegation` 兜底。
 */
export function resolveRunCaller(instance: Pick<WorkflowInstance, 'input' | 'delegation'> | null | undefined): CmasterContext | null {
    if (!instance) return null;
    const fromInput = readCmasterContext(instance.input);
    if (fromInput) return fromInput;
    const d = instance.delegation;
    if (!d || !nonEmpty(d.principal?.id) || !nonEmpty(d.principal?.name)) return null;
    const kind = d.client?.kind;
    const channel: CmasterChannel = kind === 'ide' ? 'ide' : kind === 'openapi' ? 'openapi' : kind ? 'mcp' : 'ide';
    return {
        v: CMASTER_CONTEXT_VERSION,
        caller: { userId: d.principal.id, userName: d.principal.name },
        via: {
            channel,
            ...(d.client && channel === 'mcp' ? { clientId: d.client.id, clientName: d.client.name } : {}),
            ...(d.client?.shared ? { shared: true } : {}),
        },
        ...(d.untrustedRequester ? { untrusted: { requester: d.untrustedRequester, conversationId: null } } : {}),
        ...(d.planId ? { planId: d.planId } : {}),
    };
}
