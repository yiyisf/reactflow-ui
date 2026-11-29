/**
 * B24：并行组各泳道是否被 JOIN 等待（按原 JOIN 的 joinOn，与编译结果一致）。
 *
 * - `waited`：JOIN 等待这条泳道的末尾任务，泳道跑完才继续；
 * - `partial`：JOIN 只等到泳道中间的某个任务，末尾部分可能在后续步骤开始后仍在运行；
 * - `unwaited`：JOIN 不等待这条泳道；
 * - `empty`：泳道里还没有步骤。
 * 没有原 JOIN（业务模式新建的并行组）或原 joinOn 为空时，按编译默认等待所有非空泳道。
 */
import type { ActionRegistry } from '../actions/registry';
import { defaultActionRegistry } from '../actions/registry';
import { collectTaskRefs } from '../parser/conductorGenerator';
import { compileStepList } from './compile';
import type { BusinessStep } from './types';

export type LaneJoinStatus = 'waited' | 'partial' | 'unwaited' | 'empty';

export function laneJoinStatus(step: BusinessStep, registry: ActionRegistry = defaultActionRegistry): LaneJoinStatus[] {
    const lanes = step.forkLanes ?? [];
    const raw = step.pairedJoinTaskDef?.joinOn;
    const joinOn = Array.isArray(raw) && raw.length > 0 ? new Set(raw) : null;
    return lanes.map((lane) => {
        if (!lane.steps || lane.steps.length === 0) return 'empty';
        if (!joinOn) return 'waited';
        const tasks = compileStepList(lane.steps, '', registry);
        const last = tasks[tasks.length - 1]?.taskReferenceName;
        if (last && joinOn.has(last)) return 'waited';
        const refs = collectTaskRefs(tasks);
        return [...refs].some((r) => joinOn.has(r)) ? 'partial' : 'unwaited';
    });
}

/** 汇聚说明文案 */
export function joinSummaryText(statuses: LaneJoinStatus[]): string {
    const total = statuses.length;
    const waited = statuses.filter((s) => s === 'waited').length;
    const nonEmpty = statuses.filter((s) => s !== 'empty').length;
    if (nonEmpty > 0 && waited === nonEmpty) {
        return `所有 ${nonEmpty} 条泳道执行完毕后再继续向下`;
    }
    const others = statuses
        .map((s, i) => ({ s, n: i + 1 }))
        .filter((x) => x.s === 'unwaited' || x.s === 'partial')
        .map((x) => `#${x.n}${x.s === 'partial' ? '（只等到中间步骤）' : ''}`);
    const tail = others.length > 0 ? `；泳道 ${others.join('、')} 不会被完整等待，可能在后续步骤开始后仍在运行` : '';
    return `等待 ${waited} / ${total} 条泳道执行完毕后继续向下${tail}`;
}
