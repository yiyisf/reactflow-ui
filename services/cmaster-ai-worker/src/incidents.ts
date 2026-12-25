import { randomUUID } from 'node:crypto';
import type { AiTaskOutput } from '../../../src/core/aitask';
import { buildIncidentFacts, buildNotice, findFailedTask, isUserTermination, RCA_WORKFLOW, toWebhookBody, type Execution, type IncidentFacts } from '../../../src/core/incident';
import { redactForModel } from '../../../src/services/ai/redact';
import type { NotifyRoute } from './config';
import type { ConductorClient } from './conductor';
import type { Incident, IncidentStore } from './store';

const MAX_DEPTH = 5;
const SWEEP_PAGE = 100;
const MAX_SWEEP_PAGES = 10;

/** 从执行记录提取事实：下钻到真正失败的子流程，并找最近一次成功运行作对照 */
export async function collectFacts(client: ConductorClient, workflowId: string): Promise<{ facts: IncidentFacts | null; execution: Execution }> {
    const chain = [await client.getExecution(workflowId)];
    if (chain[0].status === 'COMPLETED' || chain[0].status === 'RUNNING' || isUserTermination(chain[0])) return { facts: null, execution: chain[0] };
    while (chain.length < MAX_DEPTH) {
        const t = findFailedTask(chain[chain.length - 1]);
        const childId = t?.taskType === 'SUB_WORKFLOW' ? (t.subWorkflowId ?? (t.outputData?.subWorkflowId as string | undefined)) : undefined;
        if (!childId) break;
        chain.push(await client.getExecution(childId));
    }
    const deepest = chain[chain.length - 1];
    const failed = findFailedTask(deepest);
    // 对照与日志只是补充线索，取不到不影响诊断
    const [baseline, logs] = await Promise.all([
        client.search(`workflowType IN (${deepest.workflowName}) AND status IN (COMPLETED)`, 1)
            .then((r) => (r[0] ? client.getExecution(r[0].workflowId) : null)).catch(() => null),
        failed ? client.getTaskLogs(failed.taskId).catch(() => []) : Promise.resolve([]),
    ]);
    return { facts: buildIncidentFacts({ chain, baseline, logs, redact: redactForModel }), execution: chain[0] };
}

export type CollectOutput =
    | { route: 'ignore'; reason: string }
    | { route: 'duplicate'; incidentId: string; count: number }
    | { route: 'diagnose'; incidentId: string; workflow: string; steps: string[]; evidence: IncidentFacts['evidence']; ruleDiagnosis: IncidentFacts['ruleDiagnosis']; ruleCategory: string | null };

export class IncidentService {
    private readonly client: ConductorClient;
    private readonly store: IncidentStore;
    private readonly opts: { mergeWindowMs: number; routes: NotifyRoute[]; executionUrl: string | null; now?: () => number };
    /** 同一签名的收集串行处理，避免并发失败时各自新建一条 */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(client: ConductorClient, store: IncidentStore, opts: { mergeWindowMs: number; routes: NotifyRoute[]; executionUrl: string | null; now?: () => number }) {
        this.client = client;
        this.store = store;
        this.opts = opts;
    }

    async collect(workflowId: string, rcaWorkflowId: string | null): Promise<CollectOutput> {
        const { facts, execution } = await collectFacts(this.client, workflowId);
        if (execution.workflowName === RCA_WORKFLOW) return { route: 'ignore', reason: '值班流程自身的失败不再触发诊断' };
        if (!facts) return { route: 'ignore', reason: execution.status === 'TERMINATED' ? '由人工终止，不是故障' : `流程状态为 ${execution.status}，不需要诊断` };
        const job = this.queue.then(() => this.register(facts, rcaWorkflowId));
        this.queue = job.catch(() => undefined);
        return job;
    }

    private register(facts: IncidentFacts, rcaWorkflowId: string | null): CollectOutput {
        const now = (this.opts.now ?? Date.now)();
        const diagnose = (i: Incident): CollectOutput => ({
            route: 'diagnose', incidentId: i.id, workflow: `${facts.path.join(' / ')}，版本 ${facts.workflowVersion ?? '未知'}，状态 ${facts.status}`,
            steps: facts.steps, evidence: facts.evidence, ruleDiagnosis: facts.ruleDiagnosis,
            ruleCategory: facts.ruleDiagnosis.category === 'unknown' ? null : facts.ruleDiagnosis.category,
        });
        const seen = this.store.byWorkflow(facts.workflowId) ?? this.store.byWorkflow(facts.failedWorkflowId);
        if (seen) {
            // 同一值班流程重试本步骤时要得到同样的结果；其他触发来源按重复处理
            return seen.rcaWorkflowId === rcaWorkflowId && !seen.diagnosis ? diagnose(seen) : { route: 'duplicate', incidentId: seen.id, count: seen.count };
        }
        const same = this.store.latestBySignature(facts.signature);
        // 窗口从首次出现算起：持续发生的故障每个窗口都会重新通知一次，不会永远静默
        if (same && now - same.firstAt < this.opts.mergeWindowMs) {
            const merged = { ...same, count: same.count + 1, lastAt: now, workflowIds: [...same.workflowIds, facts.workflowId].slice(-50) };
            this.store.save(merged);
            return { route: 'duplicate', incidentId: merged.id, count: merged.count };
        }
        const incident: Incident = {
            id: randomUUID(), facts, firstAt: now, lastAt: now, workflowIds: [...new Set([facts.workflowId, facts.failedWorkflowId])], count: 1,
            rcaWorkflowId, previousCount: same?.count ?? 0, diagnosis: null, notifiedAt: null, feedback: null,
        };
        this.store.save(incident);
        return diagnose(incident);
    }

    async notify(incidentId: string, diagnosis: AiTaskOutput): Promise<{ sent: boolean; channel: string }> {
        const found = this.store.get(incidentId);
        if (!found) throw new Error(`找不到异常记录 ${incidentId}`);
        if (found.notifiedAt) return { sent: true, channel: '已通知过，跳过' };
        this.store.save({ ...found, diagnosis });
        const { facts } = found;
        const url = this.opts.executionUrl?.replace('{workflowId}', encodeURIComponent(facts.workflowId));
        const notice = buildNotice(facts, diagnosis, { executionUrl: url });
        if (found.previousCount > 1) notice.markdown += `\n\n上一个时间窗口内，同类故障发生了 ${found.previousCount} 次`;

        const route = this.opts.routes.find((r) => r.match === '*' || (r.match.endsWith('*') ? facts.path[0].startsWith(r.match.slice(0, -1)) : r.match === facts.path[0]));
        if (route) {
            const res = await fetch(route.url, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
                body: JSON.stringify(toWebhookBody(route.kind, notice, { incidentId, signature: facts.signature, workflowId: facts.workflowId, decision: diagnosis.decision, diagnosis: diagnosis.result })),
            });
            const text = await res.text();
            // 群机器人业务失败时也返回 200，要看响应体里的错误码。报错里不带 URL，它含有机器人密钥
            let code = 0;
            try { const b = JSON.parse(text); code = Number(b.errcode ?? b.code ?? 0); } catch { /* 通用 webhook 可以返回任意内容 */ }
            if (!res.ok || (route.kind !== 'json' && code !== 0)) throw new Error(`通知发送失败：HTTP ${res.status} ${text.slice(0, 200)}`);
        }
        const latest = this.store.get(incidentId)!;
        this.store.save({ ...latest, diagnosis, notifiedAt: route ? (this.opts.now ?? Date.now)() : null });
        return { sent: Boolean(route), channel: route?.kind ?? '没有匹配的通知路由，只保存了记录' };
    }

    /** 巡检：没有配置 failureWorkflow 的流程也能被发现。返回新启动的诊断数 */
    async sweep(since: number): Promise<number> {
        const rows: Awaited<ReturnType<ConductorClient['search']>> = [];
        for (let page = 0; page < MAX_SWEEP_PAGES; page++) {
            const batch = await this.client.search(`status IN (FAILED,TIMED_OUT) AND updateTime>${since}`, SWEEP_PAGE, page * SWEEP_PAGE);
            // 部分索引后端（如 SQLite）的时间条件不精确，会带回当天更早的记录，这里再按时间筛一次
            rows.push(...batch.filter((r) => !r.updateTime || Date.parse(r.updateTime) >= since));
            if (batch.length < SWEEP_PAGE) break;
        }
        let started = 0;
        const errors: string[] = [];
        const handle = async (row: (typeof rows)[number]) => {
            if (row.workflowType === RCA_WORKFLOW || this.store.byWorkflow(row.workflowId)) return;
            const e = await this.client.getExecution(row.workflowId);
            // 子流程的失败由最外层流程统一诊断；配置了 failureWorkflow 的由引擎触发
            if (e.parentWorkflowId || e.workflowDefinition?.failureWorkflow === RCA_WORKFLOW) return;
            if ((await this.client.correlated(RCA_WORKFLOW, row.workflowId)).length) return;
            await this.client.start(RCA_WORKFLOW, { workflowId: row.workflowId }, row.workflowId);
            started++;
        };
        for (const row of rows) {
            // 一条取不到不影响其余；最后报错，让进度停在原处，下个周期再查
            await handle(row).catch((e) => errors.push(`${row.workflowId}：${e instanceof Error ? e.message : String(e)}`));
        }
        if (errors.length) throw new Error(`${errors.length} 个失败运行没有处理：${errors.slice(0, 3).join('；')}`);
        return started;
    }
}
