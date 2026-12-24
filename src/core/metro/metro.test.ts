import { describe, expect, it } from 'vitest';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../../template/builtin/templates';
import { compileSketch, SKETCH_EXAMPLES } from '../sketch';
import { buildMetro, overlayRun } from './index';

const metro = (text: string) => buildMetro(compileSketch(text).def);
const NESTED = `任务 a @a = w
判断 a.kind @s1
  甲:
    任务 b @b = w
    判断 a.level @s2
      高:
        人工 审批 @h
      其余:
        任务 c @c = w
  乙:
    结束 失败 不支持 @stop
任务 d @d = w`;

describe('线路', () => {
    it('每个分支至少有一条线经过，线数等于非默认分支数加一', () => {
        const m = metro(NESTED);
        // s1：甲 / 乙 / 其余（空），s2：高 / 其余
        expect(m.lines).toHaveLength(1 + 2 + 1);
        const covered = new Set(m.lines.flatMap((l) => l.tracks));
        expect(covered.size).toBe(m.tracks.length);
        expect(new Set(m.lines.flatMap((l) => l.stations)).size).toBe(m.stations.length);
    });
    it('说清条件、终点、写操作与等待人处理的步骤', () => {
        const m = metro(NESTED);
        const by = (id: string) => m.lines.find((l) => l.id === id)!;
        expect(by('main').stations).toEqual(expect.arrayContaining(['a', 'b', 'd', '__end']));
        expect(by('s1=乙')).toMatchObject({ outcome: 'failure', conditions: [{ subject: 'a.kind', value: '乙' }], writes: ['a'] });
        expect(by('s1=乙').stations).not.toContain('d');
        expect([by('main'), by('s2=高') ?? by('s2=其余')].flatMap((l) => l.waitsFor)).toContain('h');
        expect(by('s1=其余').stations).toEqual(expect.arrayContaining(['a', 's1', 'd']));
        expect(by('s1=其余').stations).not.toContain('b');
    });
    it('主线优先选成功结束、不用人处理的走法', () => {
        const m = metro('任务 a @a = w\n判断 a.d\n  auto:\n  其余:\n    人工 看 @h\n判断 a.n > 1\n  是:\n    任务 回滚 @r = w\n    结束 失败 超限\n  否:\n    结束 成功 @ok');
        expect(m.lines[0]).toMatchObject({ outcome: 'success', waitsFor: [] });
        expect(m.stations.find((s) => s.id === 'ok')!.label).toBe('成功结束');
    });
    it('并行的各路属于同一条线', () => {
        const m = metro('并行 @p\n  任务 a @a = w\n  任务 b @b = w');
        expect(m.lines).toHaveLength(1);
        expect(m.lines[0].stations).toEqual(expect.arrayContaining(['a', 'b', 'p_join']));
    });
    it('循环体标出范围，结束后的步骤不画', () => {
        const m = metro('循环 3 次 @l\n  任务 a @a = w\n  任务 b @b = w\n结束 成功 @e\n任务 永远不到 @z = w');
        expect(m.loops).toEqual([expect.objectContaining({ ref: 'l', fromCol: 1, toCol: 2 })]);
        expect(m.stations.map((s) => s.id)).not.toContain('z');
        expect(m.lines[0].outcome).toBe('success');
    });
});

describe('布局', () => {
    it.each([...SKETCH_EXAMPLES.map((e) => [e.title, compileSketch(e.text).def] as const), ...BUILTIN_WORKFLOW_TEMPLATES.map((t) => [t.title, t.definition] as const)])('%s：站点不重叠，轨道始终向右，主干在第一行', (_n, def) => {
        const m = buildMetro(def);
        expect(new Set(m.stations.map((s) => `${s.col},${s.row}`)).size).toBe(m.stations.length);
        const at = new Map(m.stations.map((s) => [s.id, s]));
        for (const t of m.tracks) expect(at.get(t.from)!.col).toBeLessThan(at.get(t.to)!.col);
        expect(new Set(m.lines.flatMap((l) => l.tracks)).size).toBe(m.tracks.length);
        // 同一对站之间有多条轨道（空分支）时，各走各的行
        expect(new Set(m.tracks.map((t) => `${t.from}>${t.to}>${t.lane}`)).size).toBe(m.tracks.length);
        expect(m.lines[0].stations.filter((id) => at.get(id)!.row === 0).length).toBeGreaterThan(1);
    });
});

describe('点亮执行记录', () => {
    it('失败后没走到的轨道不亮', () => {
        const m = metro(NESTED);
        const o = overlayRun(m, [{ referenceTaskName: 'a', status: 'COMPLETED' }, { referenceTaskName: 's1', status: 'COMPLETED' }, { referenceTaskName: 'b', status: 'FAILED' }], false);
        expect(o.status.b).toBe('FAILED');
        expect(o.tracks.map((i) => `${m.tracks[i].from}>${m.tracks[i].to}`)).toEqual(['__start>a', 'a>s1', 's1>b']);
    });
});
