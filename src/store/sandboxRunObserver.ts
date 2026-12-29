/**
 * store 动作的观察者（专业模式埋点用）。
 *
 * - 试跑：专业模式的本地试跑统一经过 store 的 `runLocalSandboxDryRun`（ActionBar 一键试跑与
 *   SandboxConfigModal 都走它），在那里通知即可，不必在每个入口各自埋点。只传最终状态（或 'error'），
 *   不传输入 / 输出数据。业务模式（StepFlowEditor）与模板试跑不经过该 action，由各自的回调上报，因此不会重复。
 * - 新增步骤：画布「+」与 Cmd+K 内联 Copilot 都经过 store 的 `addNode`，来源固定为 'builtin'。
 *
 * 模块级集合：IDE 挂载时订阅、卸载时取消。store 本身是页面内单例，同一页面同时挂载 WorkflowIDE 与 AiWorkflowIDE
 * 时两者都会订阅；一次试跑只应上报一次，所以每次通知只交给最近订阅的那一个观察者（它卸载后，前一个接替）。
 */
export type SandboxRunObserver = (result: string) => void;
export type StepAddedObserver = (source: 'builtin') => void;

const sandboxObservers = new Set<SandboxRunObserver>();
const stepObservers = new Set<StepAddedObserver>();
const scopedSandboxObservers = new WeakMap<object, Set<SandboxRunObserver>>();
const scopedStepObservers = new WeakMap<object, Set<StepAddedObserver>>();

function getOrCreateScopedSet<T>(map: WeakMap<object, Set<T>>, scope: object): Set<T> {
    let s = map.get(scope);
    if (!s) {
        s = new Set<T>();
        map.set(scope, s);
    }
    return s;
}

/** 只通知最近订阅的观察者（Set 保持插入顺序）：一个 store 事件只上报一次 */
function emit<T>(set: Set<(v: T) => void>, value: T): void {
    let latest: ((v: T) => void) | undefined;
    set.forEach((fn) => { latest = fn; });
    if (!latest) return;
    try {
        latest(value);
    } catch (err) {
        console.warn('[reactflow-ui] 埋点观察者出错，已忽略：', err);
    }
}

/** 订阅试跑结果；传入 scope（store 实例）时仅接收该实例的通知；返回取消订阅函数 */
export function subscribeSandboxRun(observer: SandboxRunObserver, scope?: object): () => void {
    const targetSet = scope ? getOrCreateScopedSet(scopedSandboxObservers, scope) : sandboxObservers;
    targetSet.add(observer);
    return () => {
        targetSet.delete(observer);
    };
}

/** 通知试跑结果；若有该实例专属观察者则只通知该实例，否则回退全局观察者 */
export function notifySandboxRun(result: string, scope?: object): void {
    const scoped = scope ? scopedSandboxObservers.get(scope) : undefined;
    if (scoped && scoped.size > 0) {
        emit(scoped, result);
        return;
    }
    emit(sandboxObservers, result);
}

/** 订阅专业模式新增步骤；传入 scope（store 实例）时仅接收该实例的通知；返回取消订阅函数 */
export function subscribeStepAdded(observer: StepAddedObserver, scope?: object): () => void {
    const targetSet = scope ? getOrCreateScopedSet(scopedStepObservers, scope) : stepObservers;
    targetSet.add(observer);
    return () => {
        targetSet.delete(observer);
    };
}

export function notifyStepAdded(source: 'builtin', scope?: object): void {
    const scoped = scope ? scopedStepObservers.get(scope) : undefined;
    if (scoped && scoped.size > 0) {
        emit(scoped, source);
        return;
    }
    emit(stepObservers, source);
}
