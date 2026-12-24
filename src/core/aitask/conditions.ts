import { AiTaskConfigError } from './types';

/**
 * 一行一条的条件，用于 must / reviewWhen。故意不支持脚本：能写进流程定义的内容不应该可执行。
 * @ 引用的输入为空时条件不成立：没有可比对的依据，就不拿它拦人。
 *   "amount > 10000"   "category = 其他"   "risk 属于 高,中"   "step 属于 @steps"（@ 引用输入）   "instanceId 为空"
 * 后面可以用「 — 」接一句说明，转人工时显示说明；发给模型的始终是条件本身。
 */
export interface Condition {
    text: string;
    /** 给人看的说明 */
    note?: string;
    field: string;
    op: '=' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | 'notIn' | 'contains' | 'empty' | 'notEmpty';
    operand: string;
}

const RE = /^([\p{L}_][\p{L}\p{N}_]*)\s*(>=|<=|!=|=|>|<|不属于|属于|包含|不为空|为空)\s*(.*)$/u;
const WORDS: Record<string, Condition['op']> = { 属于: 'in', 不属于: 'notIn', 包含: 'contains', 为空: 'empty', 不为空: 'notEmpty' };

export function parseCondition(text: string, fields: readonly string[]): Condition {
    // 字段名允许中文，所以「金额为空」这种紧挨着写的要先按已声明的字段切开
    const [src, note] = text.split(' — ').map((s) => s.trim());
    const known = [...fields].sort((a, b) => b.length - a.length).find((f) => src.startsWith(f));
    const m = RE.exec(known ? `${known} ${src.slice(known.length)}` : src);
    if (!m) throw new AiTaskConfigError(`条件「${text}」无法识别，写法示例：金额 > 10000、类别 属于 网络,存储、实例 为空`);
    const op = WORDS[m[2]] ?? (m[2] as Condition['op']);
    const operand = m[3].trim();
    if (!fields.includes(m[1])) throw new AiTaskConfigError(`条件「${text}」引用了未声明的输出字段「${m[1]}」`);
    if ((op === 'empty' || op === 'notEmpty') !== (operand === '')) throw new AiTaskConfigError(`条件「${text}」${operand ? '后面有多余内容' : '缺少比较值'}`);
    return { text: src, ...(note ? { note } : {}), field: m[1], op, operand };
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

export function evalCondition(c: Condition, result: Record<string, unknown>, input: Record<string, unknown>): boolean {
    const left = result[c.field];
    if (c.op === 'empty') return isEmpty(left);
    if (c.op === 'notEmpty') return !isEmpty(left);

    const right: unknown = c.operand.startsWith('@') ? input[c.operand.slice(1)] : c.operand;
    if (c.op !== 'in' && isEmpty(right)) return false;
    if (c.op === 'in' || c.op === 'notIn') {
        const list = Array.isArray(right) ? right.map(String) : String(right ?? '').split(/[,，]/).map((s) => s.trim());
        const hit = Array.isArray(left) ? left.every((x) => list.includes(String(x))) : list.includes(String(left));
        return c.op === 'in' ? hit : !hit;
    }
    if (c.op === 'contains') return Array.isArray(left) ? left.map(String).includes(String(right)) : String(left ?? '').includes(String(right));
    if (c.op === '=') return String(left) === String(right);
    if (c.op === '!=') return String(left) !== String(right);
    if (isEmpty(left) || isEmpty(right)) return false;
    const [a, b] = [Number(left), Number(right)];
    if (c.op === '>') return a > b;
    if (c.op === '>=') return a >= b;
    if (c.op === '<') return a < b;
    return a <= b;
}
