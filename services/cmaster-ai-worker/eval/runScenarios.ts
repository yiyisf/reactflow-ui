import type { ConductorClient } from '../src/conductor';
import type { Execution } from '../../../src/core/incident';
import type { Scenario } from './scenarios';

const DONE = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'TERMINATED'];
export async function waitDone(client: ConductorClient, id: string, timeoutMs = 45_000): Promise<Execution> {
    const until = Date.now() + timeoutMs;
    for (;;) {
        const e = await client.getExecution(id);
        if (DONE.includes(e.status)) return e;
        if (Date.now() > until) throw new Error(`运行 ${id} 在 ${timeoutMs / 1000} 秒内没有结束，当前 ${e.status}`);
        await new Promise((r) => setTimeout(r, 300));
    }
}
/** 注册定义并跑出一次失败；有基线输入的先跑一次成功。返回失败的运行 ID */
export async function runScenario(client: ConductorClient, s: Scenario, cloud: string, patch?: { failureWorkflow: string }): Promise<{ failedId: string; baselineId?: string }> {
    const defs = s.defs.map((d, i) => (patch && i === s.defs.length - 1 ? { ...d, ...patch } : d));
    await client.saveWorkflows(defs);
    const main = defs[defs.length - 1].name;
    let baselineId: string | undefined;
    if (s.baselineInput) {
        baselineId = await client.start(main, { cloud, ...s.baselineInput });
        const b = await waitDone(client, baselineId);
        if (b.status !== 'COMPLETED') throw new Error(`场景 ${s.id} 的基线运行没有成功：${b.reasonForIncompletion}`);
    }
    const failedId = await client.start(main, { cloud, ...s.input });
    const f = await waitDone(client, failedId);
    if (f.status === 'COMPLETED') throw new Error(`场景 ${s.id} 本应失败，但运行成功了`);
    return { failedId, baselineId };
}
