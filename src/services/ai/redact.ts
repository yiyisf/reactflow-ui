/**
 * A24：发给模型的上下文打码，以及模型写回时还原。
 *
 * 流程定义里手写的凭据（HTTP 请求头 Authorization、请求体里的 password、apiKey 字段等）不发给模型服务：
 * - 字段名命中敏感名单（与接口导入同一套规则 `import/sensitive`）时，值替换为 `REDACTED`；
 *   敏感字段下面的对象 / 数组，所有标量都替换；
 * - `Bearer xxx` / `Basic xxx` 这类值无论字段名是什么都替换；后面还有文字时只替换凭据，保留报错内容；
 * - 字符串里的 `password=…`、`"token": "…"`、`<secret>…</secret>` 只替换值部分。
 * `${...}` 引用不是凭据，原样保留。
 *
 * 模型看到的是打码后的定义，可能原样写回（replace_workflow、AI 填充整体替换入参）。
 * `restoreRedacted` 按任务引用名与字段路径把它还原成原值；对不上的（模型把占位挪到了别处）列在 unresolved 里。
 */

import { maskSecretsInText } from '../../import/common';
import { isSensitiveHeader } from '../../import/sensitive';

/** 打码后的占位文本 */
export const REDACTED = '[已隐藏]';

const AUTH_VALUE_RE = /^\s*(bearer|basic|token|digest)\s+(\S{4,})(\s+\S[\s\S]*)?$/i;
/** 普通单词，例如 `Token expired`、`Basic authentication` 里的第二个词 */
const PLAIN_WORD_RE = /^[a-z]{1,15}[.,:;!]?$|^[A-Z][a-z]{1,14}[.,:;!]?$/;

/** 不是凭据时返回 null */
function redactAuthValue(text: string): string | null {
    const m = AUTH_VALUE_RE.exec(text);
    if (!m) return null;
    const [, scheme, credential, rest] = m;
    const kind = scheme.toLowerCase();
    // Bearer 后面一律当作凭据；Digest 的凭据由多段 key=value 组成，整体替换
    if (kind === 'digest' && text.includes('=')) return REDACTED;
    if (kind !== 'bearer' && PLAIN_WORD_RE.test(credential)) return null;
    return rest ? `${scheme} ${REDACTED}${rest}` : REDACTED;
}

const isScalar = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const isPlaceholder = (v: unknown) => typeof v === 'string' && v.includes('${');

function redactValue(value: unknown, sensitive: boolean): unknown {
    if (Array.isArray(value)) return value.map((v) => redactValue(v, sensitive));
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = redactValue(v, sensitive || isSensitiveHeader(k));
        }
        return out;
    }
    if (sensitive && isScalar(value) && value !== '' && !isPlaceholder(value)) return REDACTED;
    if (typeof value === 'string') {
        const text = (isPlaceholder(value) ? null : redactAuthValue(value)) ?? value;
        return /[=:<]/.test(text) ? maskSecretsInText(text, () => REDACTED) : text;
    }
    return value;
}

/** 返回打码后的深拷贝，不修改入参 */
export function redactForModel<T>(value: T): T {
    return redactValue(value, false) as T;
}

/** 收集任务树（含嵌套分支 / 循环体）里所有带引用名的任务 */
function collectTasksByRef(node: unknown, acc: Map<string, unknown> = new Map()): Map<string, unknown> {
    if (Array.isArray(node)) {
        node.forEach((n) => collectTasksByRef(n, acc));
    } else if (node && typeof node === 'object') {
        const ref = (node as { taskReferenceName?: unknown }).taskReferenceName;
        if (typeof ref === 'string' && !acc.has(ref)) acc.set(ref, node);
        for (const v of Object.values(node as Record<string, unknown>)) {
            if (v && typeof v === 'object') collectTasksByRef(v, acc);
        }
    }
    return acc;
}

export interface RestoreResult<T> {
    value: T;
    /** 含占位但找不到原值的位置（如 `task:notify.inputParameters.http_request.headers.Authorization`） */
    unresolved: string[];
}

/**
 * 把 `proposed` 里的打码占位还原成 `original` 对应位置的原值。
 * 带 `taskReferenceName` 的对象按引用名对齐（任务可能被移动或嵌进分支），其余按字段名 / 下标对齐。
 * 只有当 `proposed` 在该位置的值恰好等于原值打码后的样子时才还原，模型真的改了的值不动。
 */
export function restoreRedacted<T>(proposed: T, original: unknown): RestoreResult<T> {
    const unresolved: string[] = [];
    if (original === undefined || original === null) {
        scanUnresolved(proposed, '', unresolved);
        return { value: proposed, unresolved };
    }
    const masked = redactForModel(original);
    const origTasks = collectTasksByRef(original);
    const maskedTasks = collectTasksByRef(masked);

    const walk = (p: unknown, o: unknown, m: unknown, path: string): unknown => {
        if (typeof p === 'string') {
            if (!p.includes(REDACTED)) return p;
            if (p === m && o !== undefined) return o;
            unresolved.push(path || '(root)');
            return p;
        }
        if (Array.isArray(p)) {
            return p.map((item, i) => walk(item, Array.isArray(o) ? o[i] : undefined, Array.isArray(m) ? m[i] : undefined, `${path}[${i}]`));
        }
        if (p && typeof p === 'object') {
            let oo = o as Record<string, unknown> | undefined;
            let mm = m as Record<string, unknown> | undefined;
            let base = path;
            const ref = (p as { taskReferenceName?: unknown }).taskReferenceName;
            if (typeof ref === 'string') {
                base = `task:${ref}`;
                if (origTasks.has(ref)) {
                    oo = origTasks.get(ref) as Record<string, unknown>;
                    mm = maskedTasks.get(ref) as Record<string, unknown>;
                } else {
                    oo = undefined;
                    mm = undefined;
                }
            }
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
                const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
                out[k] = walk(v, isObj(oo) ? oo[k] : undefined, isObj(mm) ? mm[k] : undefined, base ? `${base}.${k}` : k);
            }
            return out;
        }
        return p;
    };

    return { value: walk(proposed, original, masked, '') as T, unresolved };
}

function scanUnresolved(node: unknown, path: string, acc: string[]): void {
    if (typeof node === 'string') {
        if (node.includes(REDACTED)) acc.push(path || '(root)');
    } else if (Array.isArray(node)) {
        node.forEach((n, i) => scanUnresolved(n, `${path}[${i}]`, acc));
    } else if (node && typeof node === 'object') {
        const ref = (node as { taskReferenceName?: unknown }).taskReferenceName;
        const base = typeof ref === 'string' ? `task:${ref}` : path;
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) scanUnresolved(v, base ? `${base}.${k}` : k, acc);
    }
}

/** 还原失败时给方案附带的说明 */
export function unresolvedRedactionMessage(paths: string[]): string {
    const shown = paths.slice(0, 5).join('、');
    return `方案里有 ${paths.length} 处敏感值显示为「${REDACTED}」，无法自动还原（${shown}${paths.length > 5 ? ' 等' : ''}）：采纳后请在任务里重新填写这些值`;
}
