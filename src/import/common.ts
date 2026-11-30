/** 各格式解析器共用的收尾逻辑（纯函数）。 */

import type { ImportedOperation } from './types';
import type { ImportedParam } from './types';
import { inputPlaceholder, isSensitiveName, sanitizeHeaders } from './sensitive';
import { inferSchema, isPlainObject, safeDecode } from './util';


/** 收尾：替换固定请求头里的敏感值，并把提示并入接口的 warnings */
export function finishOperation(op: ImportedOperation): ImportedOperation {
    const { headers, warnings } = sanitizeHeaders(op.headers);
    return {
        ...op,
        headers,
        warnings: Array.from(new Set([...op.warnings, ...warnings])),
    };
}

/** 接口的展示标识：`GET /tickets/{id}` */
export function operationLabel(op: Pick<ImportedOperation, 'method' | 'path'>): string {
    return `${op.method} ${op.path}`;
}

/** 汇总所有接口的提示（带接口前缀，去重） */
export function collectWarnings(ops: ImportedOperation[], extra: string[] = []): string[] {
    const out: string[] = [...extra];
    const seen = new Set(out);
    for (const op of ops) {
        for (const w of op.warnings) {
            const line = `${operationLabel(op)}：${w}`;
            if (!seen.has(line)) {
                seen.add(line);
                out.push(line);
            }
        }
    }
    return out;
}

/**
 * 把 JSON 示例的顶层属性作为默认值写入 schema；敏感字段（任意层级，R7）的默认值换成占位。
 * 嵌套字段的占位名取路径（`credentials.password` → `${workflow.input.credentialsPassword}`）；
 * 敏感名下面的所有标量值都视为敏感（如 `credentials: { user, pass }`）。
 */
export function schemaWithDefaults(example: unknown, warnings: string[]): Record<string, any> {
    const schema = inferSchema(example);
    if (isPlainObject(example) && schema.properties) {
        for (const [k, v] of Object.entries(example)) {
            schema.properties[k].default = redactSensitive(v, [k], isSensitiveName(k), warnings);
        }
    }
    return schema;
}

/** 递归替换敏感值；返回新值，不修改入参 */
export function redactSensitive(value: unknown, path: string[], underSensitive: boolean, warnings: string[]): unknown {
    const name = path[path.length - 1] ?? '';
    const sensitive = underSensitive || isSensitiveName(name);
    if (Array.isArray(value)) {
        return value.map((item, i) => redactSensitive(item, [...path, String(i)], sensitive, warnings));
    }
    if (isPlainObject(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = redactSensitive(v, [...path, k], sensitive, warnings);
        return out;
    }
    if (sensitive && (typeof value === 'string' || typeof value === 'number') && !String(value).includes('${')) {
        const placeholderName = path.filter((p) => !/^\d+$/.test(p)).join('_');
        const placeholder = inputPlaceholder(placeholderName);
        warnings.push(`请求体字段 ${path.join('.')} 疑似敏感信息，默认值已替换为 ${placeholder}`);
        return placeholder;
    }
    return value;
}

/** 把查询串解析为 query 参数（字面量作为默认值；敏感参数名的值替换为占位） */
export function queryParamsFromString(query: string, warnings: string[]): ImportedParam[] {
    const out: ImportedParam[] = [];
    if (!query) return out;
    for (const pair of query.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        const name = safeDecode(eq >= 0 ? pair.slice(0, eq) : pair);
        const value = eq >= 0 ? safeDecode(pair.slice(eq + 1)) : '';
        if (!name) continue;
        let defaultValue = value;
        if (isSensitiveName(name) && !value.includes('${')) {
            defaultValue = inputPlaceholder(name);
            warnings.push(`查询参数 ${name} 疑似敏感信息，默认值已替换为 ${defaultValue}，请在流程入参中提供`);
        }
        out.push({ name, in: 'query', required: false, schema: { type: 'string' }, defaultValue: defaultValue || undefined });
    }
    return out;
}

/** Content-Type / Accept 由 body.contentType 与 accept 统一输出，不再作为固定头 */
export function dropContentHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        if (!/^(content-type|accept)$/i.test(k)) out[k] = v;
    }
    return out;
}


/** 不区分大小写取请求头的值 */
export function findHeader(headers: Record<string, string>, name: string): string | undefined {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : headers[key];
}

const NOT_PLACEHOLDER = (v: string) => !v.includes('${');

/**
 * R24：文本请求体（表单、XML、不是合法 JSON 的文本）里的敏感值替换为 `${workflow.input.xxx}` 占位。
 *
 * - `application/x-www-form-urlencoded`：按 `&` 拆分，敏感字段名的值替换为占位。
 * - 其他文本：扫描 `"key": "value"` / `"key": value`、`<key>value</key>`、`key=value` 三种写法。
 * - 非表单文本无论是否替换都提示一次：扫描不能覆盖所有写法，请导入后检查。
 * 已是 `${...}` 的值视为已处理，原样保留。返回新字符串，不修改入参。
 */
export function maskTextBodySecrets(text: string, contentType: string, warnings: string[]): string {
    const masked = new Set<string>();
    const mark = (name: string) => {
        if (!masked.has(name)) {
            masked.add(name);
            warnings.push(`请求体字段 ${name} 疑似敏感信息，已替换为 ${inputPlaceholder(name)}`);
        }
        return inputPlaceholder(name);
    };

    if (/x-www-form-urlencoded/i.test(contentType)) {
        return text
            .split('&')
            .map((pair) => {
                const eq = pair.indexOf('=');
                if (eq <= 0) return pair;
                const name = safeDecode(pair.slice(0, eq));
                const value = pair.slice(eq + 1);
                return isSensitiveName(name) && NOT_PLACEHOLDER(value) ? `${pair.slice(0, eq)}=${mark(name)}` : pair;
            })
            .join('&');
    }

    const out = maskSecretsInText(text, mark);
    warnings.push('请求体按文本整体导入，已替换能识别出的敏感字段；其他写法里的凭据识别不到，请导入后检查请求体');
    return out;
}

/**
 * 在文本中查找 `"key": "value"` / `"key": value`、`<key>value</key>`、`key=value` 三种写法，
 * 敏感字段名的值交给 `replace(name)` 生成替换文本。已是 `${...}` 的值原样保留。
 * 接口导入（替换为 `${workflow.input.xxx}`）与发给模型前打码（替换为「已隐藏」）共用。
 */
export function maskSecretsInText(text: string, replace: (name: string) => string): string {
    let out = text;
    // "key": "value"  /  "key": 123 / true / 裸值
    out = out.replace(/"([^"\\]+)"(\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\]\s]+)/g, (whole, name: string, sep: string, value: string) => {
        if (!isSensitiveName(name) || !NOT_PLACEHOLDER(value)) return whole;
        return `"${name}"${sep}"${replace(name)}"`;
    });
    // <key>value</key>
    out = out.replace(/<([A-Za-z_][\w.-]*)(\s[^>]*)?>([^<]*)<\/\1>/g, (whole, name: string, attrs: string | undefined, value: string) => {
        if (!isSensitiveName(name) || !value.trim() || !NOT_PLACEHOLDER(value)) return whole;
        return `<${name}${attrs ?? ''}>${replace(name)}</${name}>`;
    });
    // key=value（以 & ; 换行 空白分隔）
    out = out.replace(/(^|[&;\s?])([A-Za-z_][\w.-]*)=([^&;\s]+)/g, (whole, lead: string, name: string, value: string) => {
        if (!isSensitiveName(name) || !NOT_PLACEHOLDER(value)) return whole;
        return `${lead}${name}=${replace(name)}`;
    });

    return out;
}
