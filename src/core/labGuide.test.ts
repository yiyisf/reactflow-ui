import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { BUILTIN_CARDS, resolveTask, type AiTaskCard } from './aitask';
import { compileSketch } from './sketch';

/** 使用指南里的示例要能直接用：语法或卡片改了，这里会提醒同步文档 */
const guide = readFileSync(new URL('../../docs/ai-lab-guide.md', import.meta.url), 'utf8');
const blocks = (lang: string) => [...guide.matchAll(new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\`\`\``, 'g'))].map((m) => m[1]);

it('速写示例没有错误和提醒', () => {
    const sketches = blocks('text').filter((b) => b.startsWith('流程 '));
    expect(sketches).toHaveLength(1);
    for (const s of sketches) expect(compileSketch(s).issues).toEqual([]);
});
it('AI 任务和任务卡示例符合声明要求', () => {
    const [task, cards] = blocks('json').map((b) => JSON.parse(b));
    expect(() => resolveTask(task.inputParameters, BUILTIN_CARDS)).not.toThrow();
    for (const c of cards as AiTaskCard[]) expect(() => resolveTask({ card: `${c.id}@${c.version}`, input: { log: 'x' } }, cards)).not.toThrow();
});
it('列出全部内置任务卡及其字段', () => {
    for (const c of BUILTIN_CARDS) expect(guide).toContain(`\`${c.id}@${c.version}\``);
    for (const id of ['ticket.triage', 'request.extract', 'change.review']) {
        const row = guide.split('\n').find((l) => l.startsWith(`| \`${id}@`))!;
        const c = BUILTIN_CARDS.find((x) => x.id === id)!;
        for (const f of [...Object.keys(c.input), ...Object.keys(c.output)]) expect(row).toContain(`\`${f}\``);
    }
});
