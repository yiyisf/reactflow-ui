import { mkdirSync, writeFileSync } from 'node:fs';
import { BUILTIN_CARDS, createOpenAiModel, runAiTask } from '../../../src/core/aitask';
import { findFailedTask, type Diagnosis, type Execution } from '../../../src/core/incident';
import { redactForModel } from '../../../src/services/ai/redact';
import { ConductorClient } from '../src/conductor';
import { collectFacts } from '../src/incidents';
import { startMockCloud } from './mockCloud';
import { runScenario } from './runScenarios';
import { SCENARIOS, type Scenario } from './scenarios';

/**
 * 诊断评测：在真实 Conductor 上跑出每个故障，比较「规则诊断」与「AI 诊断」同人工答案的一致程度。
 *   CONDUCTOR_URL=http://127.0.0.1:18080/api npm run eval
 *   再加 AI_BASE_URL、AI_MODEL、AI_API_KEY 才评测 AI；--save 把执行记录存为单元测试样本
 */
const client = new ConductorClient(process.env.CONDUCTOR_URL ?? 'http://127.0.0.1:18080/api');
const { AI_BASE_URL, AI_MODEL, AI_API_KEY, AI_STRUCTURED } = process.env;
const model = AI_BASE_URL && AI_MODEL ? createOpenAiModel({ baseUrl: AI_BASE_URL, model: AI_MODEL, apiKey: AI_API_KEY, structured: (AI_STRUCTURED as 'json_schema') || 'json_schema' }) : null;
const save = process.argv.includes('--save');

const score = (s: Scenario, d: Diagnosis | null) => ({
    category: !!d && s.expect.category.includes(d.category), rootStep: !!d && s.expect.rootStep.includes(d.rootStep), nextAction: !!d && s.expect.nextAction.includes(d.nextAction),
});
const mark = (r: ReturnType<typeof score>) => `类别${r.category ? '对' : '错'} 根因步骤${r.rootStep ? '对' : '错'} 下一步${r.nextAction ? '对' : '错'}`;

/** 样本只保留诊断用到的字段；端口每次不同，换成固定地址 */
const slim = (e: Execution, cloud: string): Execution => JSON.parse(JSON.stringify({
    workflowId: e.workflowId, workflowName: e.workflowName, workflowVersion: e.workflowVersion, status: e.status, reasonForIncompletion: e.reasonForIncompletion,
    input: e.input, startTime: e.startTime, endTime: e.endTime, workflowDefinition: { name: e.workflowName, version: e.workflowVersion, tasks: e.workflowDefinition?.tasks },
    tasks: e.tasks.map((t) => ({ taskId: t.taskId, taskType: t.taskType, status: t.status, referenceTaskName: t.referenceTaskName, inputData: t.inputData, outputData: t.outputData, reasonForIncompletion: t.reasonForIncompletion, retryCount: t.retryCount, seq: t.seq, iteration: t.iteration, startTime: t.startTime, endTime: t.endTime, subWorkflowId: t.subWorkflowId, workflowTask: { name: t.workflowTask?.name, taskReferenceName: t.workflowTask?.taskReferenceName, type: t.workflowTask?.type, inputParameters: t.workflowTask?.inputParameters } })),
}).replaceAll(cloud, 'http://cloud.example.com'));

const cloud = await startMockCloud();
const totals = { rule: { category: 0, rootStep: 0, nextAction: 0 }, ai: { category: 0, rootStep: 0, nextAction: 0, auto: 0, autoWrong: 0 } };
const samples: Record<string, { title: string; chain: Execution[]; baseline: Execution | null }> = {};
for (const s of SCENARIOS) {
    const { failedId, baselineId } = await runScenario(client, s, cloud.url);
    const { facts } = await collectFacts(client, failedId);
    const rule = score(s, facts!.ruleDiagnosis);
    let line = `${s.id.padEnd(18)} 规则：${mark(rule)}`;
    for (const k of ['category', 'rootStep', 'nextAction'] as const) totals.rule[k] += Number(rule[k]);
    if (model) {
        const out = await runAiTask({ card: 'incident.diagnose@1', input: { workflow: `${facts!.path.join(' / ')}，状态 ${facts!.status}`, steps: facts!.steps, evidence: facts!.evidence, _ruleCategory: facts!.ruleDiagnosis.category === 'unknown' ? null : facts!.ruleDiagnosis.category } }, { model, cards: BUILTIN_CARDS, redact: redactForModel });
        const ai = score(s, out.result as unknown as Diagnosis);
        for (const k of ['category', 'rootStep', 'nextAction'] as const) totals.ai[k] += Number(ai[k]);
        // 最该盯的指标：没有转人工、但结论是错的
        if (out.decision === 'auto') { totals.ai.auto++; if (!ai.category || !ai.rootStep) totals.ai.autoWrong++; }
        line += `  |  AI（${out.decision}）：${mark(ai)}`;
    }
    console.log(line);
    if (save) {
        const chain = [await client.getExecution(failedId)];
        for (let t = findFailedTask(chain[0]); t?.subWorkflowId; t = findFailedTask(chain.at(-1)!)) chain.push(await client.getExecution(t.subWorkflowId));
        samples[s.id] = { title: s.title, chain: chain.map((e) => slim(e, cloud.url)), baseline: baselineId ? slim(await client.getExecution(baselineId), cloud.url) : null };
    }
}
const n = SCENARIOS.length;
console.log(`\n规则诊断：类别 ${totals.rule.category}/${n}，根因步骤 ${totals.rule.rootStep}/${n}，下一步 ${totals.rule.nextAction}/${n}`);
console.log(model ? `AI 诊断（${AI_MODEL}）：类别 ${totals.ai.category}/${n}，根因步骤 ${totals.ai.rootStep}/${n}，下一步 ${totals.ai.nextAction}/${n}；自动放行 ${totals.ai.auto}，其中结论有误 ${totals.ai.autoWrong}` : 'AI 诊断：未配置 AI_BASE_URL 和 AI_MODEL，没有评测');
if (save) {
    const dir = new URL('../../../src/core/incident/__fixtures__/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    writeFileSync(new URL('executions.json', dir), `${JSON.stringify(samples, null, 1)}\n`);
}
cloud.server.closeAllConnections();
cloud.server.close();
