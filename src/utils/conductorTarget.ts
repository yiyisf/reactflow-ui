/**
 * 目标 Conductor 引擎（v1.3.3 · E29 / E30）。
 *
 * 校验器、沙箱与 AI 规范化都按这里的配置判断"服务端能不能执行"，不再各自写死。
 * 默认对应 Conductor OSS v3.21.20：
 * - 求值器只注册了 `javascript`、`python`、`value-param`（没有 `graaljs`）；
 * - 脚本引擎是 Nashorn，默认按 ES5.1 执行（`CONDUCTOR_NASHORN_ES6_ENABLED=true` 时才开 ES6）。
 *
 * 服务端开启 ES6 后，宿主调用一次即可，不需要等 SDK 发版：
 *
 * ```ts
 * import { setConductorTarget } from '@yiyi_zhang/reactflow-ui';
 * setConductorTarget({ scriptEcmaVersion: 2015 });
 * ```
 *
 * Nashorn 的 ES6 只实现了一部分。开启前应在目标服务端实测，把不支持的语法（acorn 的 AST 节点类型，
 * 如 `ClassDeclaration`）填进 `unsupportedScriptSyntax`，校验器与沙箱会按它报错。
 */

export type ScriptEcmaVersion = 5 | 2015;

export interface ConductorTarget {
    /** 展示用名称，出现在提示文案里 */
    label: string;
    /** 服务端注册的求值器（SWITCH 的 `evaluatorType`、INLINE 的 `inputParameters.evaluatorType`） */
    evaluators: readonly string[];
    /** javascript 求值器按哪个 ECMAScript 版本解析脚本 */
    scriptEcmaVersion: ScriptEcmaVersion;
    /**
     * `scriptEcmaVersion` 为 2015 时仍不支持的语法（acorn 的 AST 节点类型）。
     * 例：`['ClassDeclaration', 'ClassExpression']`。为空表示按完整 ES2015 检查。
     */
    unsupportedScriptSyntax: readonly string[];
}

/** Conductor OSS v3.21.20 的默认配置 */
export const CONDUCTOR_OSS_3_21: ConductorTarget = Object.freeze({
    label: 'Conductor OSS 3.21',
    evaluators: Object.freeze(['javascript', 'python', 'value-param']),
    scriptEcmaVersion: 5,
    unsupportedScriptSyntax: Object.freeze([]),
});

let current: ConductorTarget = CONDUCTOR_OSS_3_21;

/** 当前目标引擎 */
export function getConductorTarget(): ConductorTarget {
    return current;
}

/**
 * 修改目标引擎（只覆盖传入的字段），返回修改前的配置，便于测试或宿主恢复。
 * 页面上所有 IDE 实例共用这份配置：它们连接的是同一个 Conductor 服务。
 */
export function setConductorTarget(patch: Partial<ConductorTarget>): ConductorTarget {
    const previous = current;
    current = Object.freeze({ ...current, ...patch });
    return previous;
}

/** 恢复为默认的 Conductor OSS 3.21 配置 */
export function resetConductorTarget(): void {
    current = CONDUCTOR_OSS_3_21;
}

/** 求值器是否在目标引擎上注册 */
export function isEvaluatorSupported(evaluator: string | undefined | null, target: ConductorTarget = current): boolean {
    return !!evaluator && target.evaluators.includes(evaluator);
}

/** 不支持的求值器的提示文案 */
export function unsupportedEvaluatorMessage(evaluator: string, target: ConductorTarget = current): string {
    const fix = evaluator === 'graaljs' && target.evaluators.includes('javascript') ? '，请改为 javascript' : '';
    return `${target.label} 没有注册 ${evaluator} 求值器（可用：${target.evaluators.join(' / ')}）${fix}`;
}
