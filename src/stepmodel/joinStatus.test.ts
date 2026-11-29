import { describe, expect, it } from 'vitest';
import { decompileWorkflowDefToStepModel } from './decompile';
import { joinSummaryText, laneJoinStatus } from './joinStatus';
import { runStatusBadge, STALE_RUN_STATUS } from '../components/business/runStatus';
import type { WorkflowDef } from '../types/conductor';

const noop = (ref: string) => ({ name: ref, taskReferenceName: ref, type: 'NOOP' });
const forkDef = (joinOn?: string[]): WorkflowDef => ({
    name: 'wf', version: 1, schemaVersion: 2,
    tasks: [
        { name: 'f', taskReferenceName: 'f', type: 'FORK_JOIN', forkTasks: [[noop('a1'), noop('a2')], [noop('b1')], [noop('c1')]] },
        { name: 'j', taskReferenceName: 'j', type: 'JOIN', ...(joinOn ? { joinOn } : {}) },
    ],
} as unknown as WorkflowDef);

const forkStep = (def: WorkflowDef) => decompileWorkflowDefToStepModel(def).steps.find(s => s.controlType === 'fork')!;

describe('B24 并行组各泳道的等待状态', () => {
    it('joinOn 等待全部泳道末尾：全部 waited，文案保持「所有 N 条」', () => {
        const st = laneJoinStatus(forkStep(forkDef(['a2', 'b1', 'c1'])));
        expect(st).toEqual(['waited', 'waited', 'waited']);
        expect(joinSummaryText(st)).toBe('所有 3 条泳道执行完毕后再继续向下');
    });

    it('只等部分泳道：写出等待几条，并点名不等待与只等到中间步骤的泳道', () => {
        const st = laneJoinStatus(forkStep(forkDef(['a1', 'b1'])));
        expect(st).toEqual(['partial', 'waited', 'unwaited']);
        const text = joinSummaryText(st);
        expect(text).toContain('等待 1 / 3 条泳道');
        expect(text).toContain('#1（只等到中间步骤）');
        expect(text).toContain('#3');
    });

    it('没有 joinOn（新建并行组）按编译默认等待全部非空泳道', () => {
        expect(laneJoinStatus(forkStep(forkDef()))).toEqual(['waited', 'waited', 'waited']);
    });

    it('空泳道标为 empty，不计入「所有 N 条」', () => {
        const step = forkStep(forkDef(['a2', 'b1', 'c1']));
        step.forkLanes = [...step.forkLanes!, { laneId: 'lane_x', laneLabel: '并发泳道 #4', steps: [] }];
        const st = laneJoinStatus(step);
        expect(st[3]).toBe('empty');
        expect(joinSummaryText(st)).toBe('所有 3 条泳道执行完毕后再继续向下');
    });
});

describe('B23 试跑结果过期徽标', () => {
    it('STALE 显示为「结果已过期」：灰色 + 图标 + 中文', () => {
        const b = runStatusBadge(STALE_RUN_STATUS);
        expect(b.label).toBe('结果已过期');
        expect(b.color).toBe('var(--cm-status-skipped)');
        expect(b.icon).toBe('history');
    });
});
