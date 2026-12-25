import { describe, expect, it } from 'vitest';
import { rcaWorkflowDef } from '../incident';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../../template/builtin/templates';
import { validateWorkflow } from '../../utils/validator';
import type { WorkflowDef } from '../../types/conductor';
import { compileSketch, printSketch, sameJson, SKETCH_EXAMPLES } from './index';

const compile = (t: string, base?: WorkflowDef) => compileSketch(t, base);
const only = (t: string) => compile(t).def.tasks[0];

describe('编译', () => {
    it.each(SKETCH_EXAMPLES.map((e) => [e.title, e.text]))('示例「%s」没有问题，并通过 Conductor 结构校验', (_t, text) => {
        const r = compile(text);
        expect(r.issues).toEqual([]);
        expect(validateWorkflow(r.def).errors).toEqual([]);
    });
    it('引用按步骤种类展开', () => {
        const { def } = compile('调用 查 @a GET https://x\nAI 判 @b\n  材料 s = a.list\n  材料 c = a.状态码\n  得到 k = 甲|乙\n任务 做 = w\n  x = b.k\n  y = b.decision\n  z = 输入.u.id\n  t = 结果 {b.k}，原样 c2.large\n  n = 3\n  q = "3"');
        expect(def.tasks[1].inputParameters!.input).toEqual({ s: '${a.output.response.body.list}', c: '${a.output.response.statusCode}' });
        expect(def.tasks[2].inputParameters).toEqual({ x: '${b.output.result.k}', y: '${b.output.decision}', z: '${workflow.input.u.id}', t: '结果 ${b.output.result.k}，原样 c2.large', n: 3, q: '3' });
    });
    it('并行自动补汇聚，嵌套并行取内层汇聚', () => {
        const { def } = compile('并行 @p\n  任务 a @a = w\n  第二路:\n    任务 b @b = w\n    并行 @q\n      任务 c @c = w\n      任务 d @d = w');
        expect(def.tasks.map((t) => t.type)).toEqual(['FORK_JOIN', 'JOIN']);
        expect(def.tasks[1].joinOn).toEqual(['a', 'q_join']);
    });
    it('比较条件写成 ES5 脚本', () => {
        const t = only('判断 输入.amount >= 100\n  是:\n    结束 成功\n  否:\n    结束 失败 金额不足');
        expect(t).toMatchObject({ evaluatorType: 'javascript', expression: "$.left >= $.right ? '是' : '否'", inputParameters: { left: '${workflow.input.amount}', right: 100 } });
    });
    it.each([
        ['查询主机', '看不懂'],
        ['调用 查询主机', '缺少请求地址'],
        ['判断 天气', '写明按什么判断'],
        ['任务 a @x = w\n任务 b @x = w', '已在第 1 行用过'],
        ['任务 a = w\n  t = 你好 {nope.x}', '不是已有的步骤或输入'],
        ['任务 a @a = w\n  t = b.x\n任务 b @b = w', '取到的会是空值'],
        ['AI 判\n  材料 a = 输入.a', '至少声明一个输出字段'],
        ['AI 判\n  材料 a = 输入.a\n  得到 k = 甲|乙\n  转人工 z = 甲', '未声明的输出字段'],
        ['原样 a @a', '只能用于现有流程'],
    ])('指出问题：%s', (text, message) => expect(compile(text).issues.map((i) => i.message).join()).toContain(message));
});

describe('往返', () => {
    const defs: [string, WorkflowDef][] = [
        ['值班流程', rcaWorkflowDef('a@example.com')],
        ...BUILTIN_WORKFLOW_TEMPLATES.map((t): [string, WorkflowDef] => [t.title, t.definition]),
        ...SKETCH_EXAMPLES.map((e): [string, WorkflowDef] => [e.title, compile(e.text).def]),
    ];
    it.each(defs)('%s 打印后再编译与原定义一致', (_n, def) => {
        const r = compile(printSketch(def), def);
        expect(r.def).toEqual(def);
        expect(sameJson(r.def, def)).toBe(true);
        expect(r.issues.filter((i) => i.level === 'error')).toEqual([]);
    });
    it('改一行只影响那一处，未管理的配置保留', () => {
        const def: WorkflowDef = { name: 'w', version: 3, schemaVersion: 2, tasks: [
            { name: 'n', taskReferenceName: 'a', type: 'HTTP', optional: true, inputParameters: { http_request: { method: 'GET', uri: 'https://x', readTimeOut: 9 } }, taskDefinition: { retryCount: 4 } },
            { name: 'jq', taskReferenceName: 'j', type: 'JSON_JQ_TRANSFORM', inputParameters: { queryExpression: '.a' } },
        ] };
        const text = printSketch(def);
        expect(text).toContain('原样 jq @j');
        const next = compile(text.replace('https://x', 'https://y'), def).def;
        const expected = structuredClone(def);
        expected.tasks[0].inputParameters!.http_request.uri = 'https://y';
        expect(next).toEqual(expected);
    });
    it('容易混淆的值不会变样', () => {
        const values = { a: '3', b: 'true', c: '输入.x', d: ' 前后空格 ', e: '第一行\n第二行', f: '${unknown.output.x}', g: '{x}', h: null, i: { k: [1] }, j: '"引号"', k: '', l: 'a = b', m: '[x', n: '${s.output.y} 与 ${workflow.input.z}' };
        const def: WorkflowDef = { name: 'w', version: 1, schemaVersion: 2, tasks: [{ name: 'w', taskReferenceName: 's', type: 'SIMPLE' }, { name: 'w', taskReferenceName: 't', type: 'SIMPLE', inputParameters: values }] };
        const text = printSketch(def);
        expect(text).toContain('任务 w @t');
        expect(compile(text, def).def).toEqual(def);
    });
    it('自定义任务卡只提醒，不当作错误', () => {
        const { issues } = compileSketch('AI 分类 @a\n  卡片 log.classify@1\n  材料 log = 文本');
        expect(issues).toEqual([expect.objectContaining({ level: 'warning', message: expect.stringContaining('CARDS_FILE') })]);
        expect(compileSketch('AI 分诊 @a\n  卡片 ticket.triage@9\n  材料 ticket = 文本').issues[0].level).toBe('error');
    });
    it('写到一半的内容只提示问题，不抛出异常', () => {
        for (const { text } of SKETCH_EXAMPLES) for (let i = 0; i <= text.length; i++) expect(() => compileSketch(text.slice(0, i))).not.toThrow();
        for (const key of ['"甲', '"', '"甲" x', '"\\u"']) {
            expect(compileSketch(`任务 a @a = w\n判断 a.x\n  ${key}:\n    任务 b = w`).issues).toEqual([expect.objectContaining({ level: 'error', line: 3, message: expect.stringContaining('引号') })]);
        }
    });
    it('分支名和引用名可以是 constructor 这类词', () => {
        const { def, issues } = compileSketch('任务 a @constructor = w\n判断 constructor.x\n  constructor:\n    任务 b = w');
        expect(issues).toEqual([]);
        expect(Object.keys(def.tasks[1].decisionCases!)).toEqual(['constructor']);
    });
});
