import { createHash } from 'node:crypto';

/**
 * RFC 8785（JSON Canonicalization Scheme）规范化。
 *
 * - 对象键按 UTF-16 码元排序（JavaScript 默认的字符串比较即是）；
 * - 数字用 ECMAScript 的 Number→String（与 JSON.stringify 一致），非有限数拒绝；
 * - 字符串用 JSON.stringify 的转义（与 RFC 8785 要求一致）；
 * - undefined 的对象成员省略，数组里的 undefined 拒绝（JSON 里没有）。
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalize: 不支持 NaN / Infinity');
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'bigint':
      throw new TypeError('canonicalize: 不支持 bigint，请先转成字符串');
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value
          .map((v) => {
            if (v === undefined) throw new TypeError('canonicalize: 数组里不能有 undefined');
            return canonicalize(v);
          })
          .join(',')}]`;
      }
      if (value instanceof Date) return JSON.stringify(value.toISOString());
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalize: 不支持的类型 ${typeof value}`);
  }
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** 规范化后取 SHA-256（十六进制），用于计划摘要与审计的参数摘要 */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalize(value));
}
