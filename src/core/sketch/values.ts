import type { TaskType } from '../../types/conductor';

/** 速写里的引用（输入.x、步骤.字段）与 Conductor 表达式互转 */

export type RefKind = 'ai' | 'http' | 'other';
export const refKind = (type: TaskType | undefined, name?: string): RefKind => (type === 'HTTP' ? 'http' : name === 'cmaster_ai' ? 'ai' : 'other');

export interface ValueScope {
    /** 已知步骤引用名 → 种类 */
    kinds: Map<string, RefKind>;
    onUse?: (ref: string) => void;
    onUnknown?: (text: string) => void;
}

const PATH = /^([\p{L}_][\p{L}\p{N}_]*)((?:\.[\p{L}\p{N}_-]+|\[\d+\])+)$/u;
const HTTP_STATUS = '状态码';

/** `triage.category` → `${triage.output.result.category}`；不是引用则返回 null */
export function toExpression(text: string, scope: ValueScope): string | null {
    const m = PATH.exec(text.trim());
    if (!m) return null;
    const [, head, rest] = m;
    if (head === '输入') return `\${workflow.input${rest}}`;
    const kind = scope.kinds.get(head);
    if (!kind) return null;
    scope.onUse?.(head);
    if (kind === 'http') return `\${${head}.output.response.${rest === `.${HTTP_STATUS}` ? 'statusCode' : `body${rest}`}}`;
    if (kind === 'ai') return `\${${head}.output${/^\.(decision|reasons|citations|trace)\b/.test(rest) ? '' : '.result'}${rest}}`;
    return `\${${head}.output${rest}}`;
}

function fromExpression(expr: string, scope: ValueScope): string | null {
    const m = /^workflow\.input([.[].+)$/.exec(expr);
    if (m) return `输入${m[1]}`;
    const t = /^([A-Za-z0-9_]+)\.output([.[].+)$/.exec(expr);
    if (!t) return null;
    const kind = scope.kinds.get(t[1]);
    if (kind === 'http') return t[2] === '.response.statusCode' ? `${t[1]}.${HTTP_STATUS}` : t[2].startsWith('.response.body') ? `${t[1]}${t[2].slice('.response.body'.length)}` : null;
    if (kind === 'ai') return `${t[1]}${t[2].replace(/^\.result(?=[.[])/, '')}`;
    return kind ? `${t[1]}${t[2]}` : null;
}

/** 文本里的 {引用} 换成表达式；已经是 ${...} 的原样保留 */
export function interpolate(text: string, scope: ValueScope): string {
    return text.replace(/(\$?)\{([^{}]+)\}/g, (all, dollar: string, inner: string) => {
        if (dollar) return all;
        const expr = toExpression(inner, scope);
        if (!expr) scope.onUnknown?.(inner.trim());
        return expr ?? all;
    });
}

export function parseValue(raw: string, scope: ValueScope): unknown {
    const text = raw.trim();
    if (/^["[{]/.test(text) || /^(true|false|null|-?\d+(\.\d+)?)$/.test(text)) {
        try {
            return JSON.parse(text);
        } catch {
            // 不是 JSON：可能是以 {引用} 开头的文本，按普通文本处理
        }
    }
    return toExpression(text, scope) ?? interpolate(text, scope);
}

const silent = (scope: ValueScope): ValueScope => ({ kinds: scope.kinds });

function printText(value: string, scope: ValueScope): string {
    return value.replace(/\$\{([^{}]+)\}/g, (all, expr: string) => {
        const short = fromExpression(expr, scope);
        return short ? `{${short}}` : all;
    });
}

/** 打印后再解析必须得到原值，否则退回 JSON 写法 */
export function printValue(value: unknown, scope: ValueScope): string {
    if (typeof value !== 'string') return JSON.stringify(value) ?? 'null';
    const whole = /^\$\{([^{}]+)\}$/.exec(value);
    for (const c of [whole ? fromExpression(whole[1], scope) : null, printText(value, scope)]) {
        if (c && !/[\r\n]/.test(c) && parseValue(c, silent(scope)) === value) return c;
    }
    return JSON.stringify(value);
}

/** 地址等始终按文本处理的位置 */
export function printTemplate(value: string, scope: ValueScope): string {
    const c = printText(value, scope);
    return interpolate(c, silent(scope)) === value ? c : value;
}
