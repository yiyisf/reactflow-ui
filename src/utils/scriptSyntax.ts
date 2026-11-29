/**
 * 脚本语法检查（v1.3.3 · E30）：按目标 Conductor 引擎的 ECMAScript 版本解析脚本，
 * 找出服务端会拒绝保存或运行时失败的写法。校验器与沙箱共用。
 *
 * Conductor 用 `engine.eval(script)` 直接执行脚本（script 模式，不包函数），所以：
 * - 顶层 `return` 是语法错误；
 * - 只有 INLINE 的 `expression` 在 `inputParameters` 里，执行前会把 `${...}` 替换成值；
 *   SWITCH 的 `expression`、DECISION 的 `caseExpression`、DO_WHILE 的 `loopCondition` 都按原文执行，
 *   出现 `${...}` 就是语法错误，应改用 `$.xxx` 读取输入。
 */

import { parse, type Node } from 'acorn';
import { getConductorTarget, type ConductorTarget } from './conductorTarget';

/** 脚本所在位置，决定 `${...}` 是否会在执行前被替换 */
export type ScriptKind = 'inline' | 'lambda' | 'switch' | 'decision' | 'loopCondition';

export type ScriptCheck =
    | { ok: true }
    | { ok: false; message: string; line?: number; column?: number };

const KIND_LABEL: Record<ScriptKind, string> = {
    inline: 'INLINE 脚本',
    lambda: 'LAMBDA 脚本',
    switch: 'SWITCH 条件表达式',
    decision: 'DECISION 条件表达式（caseExpression）',
    loopCondition: '循环条件（loopCondition）',
};

/** 执行前会做参数替换的脚本：`${...}` 换成等长的标识符再解析，保留错误的行列位置 */
const SUBSTITUTED: ReadonlySet<ScriptKind> = new Set(['inline']);

function locate(err: unknown): { line?: number; column?: number } {
    const loc = (err as { loc?: { line: number; column: number } })?.loc;
    return loc ? { line: loc.line, column: loc.column + 1 } : {};
}

function at(loc: { line?: number; column?: number }): string {
    return loc.line ? `第 ${loc.line} 行第 ${loc.column} 列：` : '';
}

function tryParse(code: string, ecmaVersion: 5 | 2015 | 'latest'): { ast?: Node; error?: unknown } {
    try {
        return { ast: parse(code, { ecmaVersion, sourceType: 'script', allowReturnOutsideFunction: false, locations: true }) };
    } catch (error) {
        return { error };
    }
}

/** 找出 AST 中第一个属于 `types` 的节点 */
function findNode(node: unknown, types: ReadonlySet<string>): Node | undefined {
    if (!node || typeof node !== 'object') return undefined;
    const n = node as Node & Record<string, unknown>;
    if (typeof n.type === 'string' && types.has(n.type)) return n;
    for (const key of Object.keys(n)) {
        if (key === 'loc' || key === 'start' || key === 'end') continue;
        const child = n[key];
        if (Array.isArray(child)) {
            for (const c of child) {
                const hit = findNode(c, types);
                if (hit) return hit;
            }
        } else if (child && typeof child === 'object') {
            const hit = findNode(child, types);
            if (hit) return hit;
        }
    }
    return undefined;
}

/**
 * 检查脚本能否在目标 Conductor 引擎上执行。空脚本返回 ok（是否必填由其他规则判断）。
 * 失败时 `message` 已是面向用户的中文说明：哪里不行、怎么改。
 */
export function checkConductorScript(
    code: unknown,
    kind: ScriptKind,
    target: ConductorTarget = getConductorTarget(),
): ScriptCheck {
    if (typeof code !== 'string' || !code.trim()) return { ok: true };
    const label = KIND_LABEL[kind];

    let source = code;
    if (SUBSTITUTED.has(kind)) {
        source = code.replace(/\$\{[^}]*\}/g, (m) => '_'.repeat(m.length));
    } else {
        const idx = code.indexOf('${');
        if (idx >= 0) {
            const before = code.slice(0, idx).split('\n');
            return {
                ok: false,
                line: before.length,
                column: before[before.length - 1].length + 1,
                message: `${label}里不能写 \${...}：Conductor 按原文执行，不会替换参数。改用 $.xxx 读取输入${kind === 'loopCondition' ? '（$ 里是本轮各任务的输出）' : '（$ 里是 inputParameters）'}`,
            };
        }
    }

    const version = target.scriptEcmaVersion;
    const { ast, error } = tryParse(source, version);
    if (error) {
        const loc = locate(error);
        const modern = tryParse(source, 'latest');
        if (!modern.error) {
            const what = version === 5 ? 'ES5.1' : 'ES2015';
            return {
                ok: false,
                ...loc,
                message: `${at(loc)}${label}用了 ${target.label} 不支持的写法（只支持 ${what}，如 const / let、箭头函数、模板字符串、解构都不能用）。请改成 var 与 function 的写法`,
            };
        }
        const raw = error instanceof Error ? error.message.replace(/\s*\(\d+:\d+\)$/, '') : String(error);
        if (/return/i.test(raw) && /outside/i.test(raw)) {
            return {
                ok: false,
                ...loc,
                message: `${at(loc)}${label}在顶层用了 return：Conductor 直接执行脚本，最后一个表达式的值就是结果。去掉 return，或包成函数后调用，如 (function () { return ...; })()`,
            };
        }
        return { ok: false, ...loc, message: `${at(loc)}${label}语法错误：${raw}` };
    }

    if (version !== 5 && target.unsupportedScriptSyntax.length > 0) {
        const hit = findNode(ast, new Set(target.unsupportedScriptSyntax));
        if (hit) {
            const loc = (hit as Node & { loc?: { start: { line: number; column: number } } }).loc?.start;
            const pos = loc ? { line: loc.line, column: loc.column + 1 } : {};
            return { ok: false, ...pos, message: `${at(pos)}${label}用了 ${target.label} 不支持的语法 ${hit.type}，请换一种写法` };
        }
    }
    return { ok: true };
}
