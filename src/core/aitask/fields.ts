import { AiTaskConfigError, type FieldSpec } from './types';

/**
 * 输出字段简写：`类型[?] [— 说明]`
 *   "网络|存储|其他"            枚举
 *   "string?"                   可空文本
 *   "string(80) — 一句话结论"   限长文本
 *   "number" "integer" "boolean" "string[]"
 */
export function parseField(name: string, raw: string | FieldSpec): FieldSpec {
    if (typeof raw !== 'string') {
        if (!raw || typeof raw !== 'object' || !raw.type) throw new AiTaskConfigError(`输出字段「${name}」的声明无效`);
        if (raw.type === 'enum' && !raw.values?.length) throw new AiTaskConfigError(`输出字段「${name}」是枚举，但没有列出可选值`);
        return raw;
    }
    const [head, ...rest] = raw.split(/\s+(?:—|--)\s+/);
    const description = rest.join(' — ').trim() || undefined;
    let t = head.trim();
    const optional = t.endsWith('?');
    if (optional) t = t.slice(0, -1).trim();
    const common = { ...(optional ? { optional } : {}), ...(description ? { description } : {}) };

    if (t.includes('|')) {
        const values = t.split('|').map((v) => v.trim()).filter(Boolean);
        if (values.length < 2 || new Set(values).size !== values.length) {
            throw new AiTaskConfigError(`输出字段「${name}」的可选值至少要两个，且不能重复：${raw}`);
        }
        return { type: 'enum', values, ...common };
    }
    const limited = /^string\((\d+)\)$/.exec(t);
    if (limited) return { type: 'string', maxLength: Number(limited[1]), ...common };
    if (t === 'string' || t === 'number' || t === 'integer' || t === 'boolean' || t === 'string[]') return { type: t, ...common };
    throw new AiTaskConfigError(`输出字段「${name}」的类型「${t}」无法识别，可用：string、string(80)、number、integer、boolean、string[]，或用 | 分隔的可选值`);
}

export function parseFields(output: Record<string, string | FieldSpec>): Record<string, FieldSpec> {
    return Object.fromEntries(Object.entries(output).map(([k, v]) => [k, parseField(k, v)]));
}

/** 所有字段都列为 required、可空用 null 表示：这是各家结构化输出严格模式的共同子集 */
export function toJsonSchema(fields: Record<string, FieldSpec>): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(fields)) {
        const nullable = (type: string) => (f.optional ? [type, 'null'] : type);
        const base: Record<string, unknown> =
            f.type === 'enum' ? { type: nullable('string'), enum: f.optional ? [...f.values!, null] : f.values }
                : f.type === 'string[]' ? { type: nullable('array'), items: { type: 'string' } }
                    : { type: nullable(f.type) };
        const notes = [f.description, f.maxLength ? `不超过 ${f.maxLength} 字` : ''].filter(Boolean).join('；');
        properties[k] = notes ? { ...base, description: notes } : base;
    }
    return { type: 'object', properties, required: Object.keys(fields), additionalProperties: false };
}

/** 返回问题列表；空数组表示符合声明 */
export function checkFields(fields: Record<string, FieldSpec>, value: unknown): string[] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ['result 必须是对象'];
    const v = value as Record<string, unknown>;
    const errors: string[] = [];
    for (const [k, f] of Object.entries(fields)) {
        const x = v[k];
        if (x === undefined || x === null || (x === '' && !f.optional)) {
            if (!f.optional) errors.push(`${k} 不能为空`);
            continue;
        }
        if (f.type === 'enum') {
            if (!f.values!.includes(x as string)) errors.push(`${k} 只能是 ${f.values!.join(' / ')}，实际是 ${JSON.stringify(x)}`);
        } else if (f.type === 'string[]') {
            if (!Array.isArray(x) || x.some((i) => typeof i !== 'string')) errors.push(`${k} 必须是文本数组`);
        } else if (f.type === 'integer') {
            if (!Number.isInteger(x)) errors.push(`${k} 必须是整数`);
        } else if (f.type === 'number') {
            if (typeof x !== 'number' || !Number.isFinite(x)) errors.push(`${k} 必须是数字`);
        } else if (typeof x !== f.type) {
            errors.push(`${k} 必须是 ${f.type}`);
        } else if (f.maxLength && [...(x as string)].length > f.maxLength) {
            errors.push(`${k} 不能超过 ${f.maxLength} 字，实际 ${[...(x as string)].length} 字`);
        }
    }
    for (const k of Object.keys(v)) if (!(k in fields)) errors.push(`多出未声明的字段 ${k}`);
    return errors;
}
