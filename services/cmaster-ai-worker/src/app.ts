import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { AI_TASK_NAME, BUILTIN_CARDS, createOpenAiModel, resolveTask, type AiTaskCard, type AiTaskOutput } from '../../../src/core/aitask';
import { COLLECT_TASK, NOTIFY_TASK } from '../../../src/core/incident';
import { ConductorClient } from './conductor';
import type { Config } from './config';
import { createHttpServer } from './http';
import { IncidentService } from './incidents';
import { registerDefinitions } from './register';
import { FileIncidentStore, SweepCursor } from './store';
import { createAiHandler, WorkerPool, type Log } from './worker';

/** 停机再久也只补查这么长时间，避免一次涌入大量旧故障 */
const MAX_CATCH_UP_MS = 24 * 3600_000;

/** 启动时就检查每张卡，写错的卡不会等到流程运行时才暴露 */
export function loadCards(file: string | null): AiTaskCard[] {
    const extra: AiTaskCard[] = file ? JSON.parse(readFileSync(file, 'utf8')) : [];
    const cards = [...BUILTIN_CARDS, ...extra];
    const seen = new Set<string>();
    for (const c of cards) {
        const key = `${c.id}@${c.version}`;
        if (seen.has(key)) throw new Error(`任务卡 ${key} 重复；修改已有的卡请新增版本`);
        seen.add(key);
        resolveTask({ card: key, input: Object.fromEntries(Object.keys(c.input).map((k) => [k, '示例'])) }, cards);
    }
    return cards;
}

export async function startApp(config: Config, log: Log) {
    const client = new ConductorClient(config.conductorUrl, config.conductorHeaders);
    const cards = loadCards(config.cardsFile);
    const model = config.model ? createOpenAiModel(config.model) : null;
    const store = new FileIncidentStore(config.dataDir);
    const incidents = new IncidentService(client, store, { mergeWindowMs: config.mergeWindowMs, routes: config.notifyRoutes, executionUrl: config.executionUrl });

    await registerDefinitions(client, config.ownerEmail, log);

    const pool = new WorkerPool(client, `cmaster-ai-${hostname()}-${process.pid}`, log);
    pool.run(AI_TASK_NAME, createAiHandler({ model, cards }), config.concurrency);
    pool.run(COLLECT_TASK, async (t) => ({
        status: 'COMPLETED', outputData: { ...(await incidents.collect(String(t.inputData.workflowId), t.inputData.rcaWorkflowId ?? null)) },
    }), config.concurrency);
    pool.run(NOTIFY_TASK, async (t) => ({ status: 'COMPLETED', outputData: await incidents.notify(String(t.inputData.incidentId), t.inputData.diagnosis as AiTaskOutput) }), config.concurrency);

    const stop = new AbortController();
    const sweeper = config.sweepIntervalMs > 0 ? (async () => {
        const cursor = new SweepCursor(config.dataDir);
        let since = cursor.load() ?? Date.now();
        cursor.save(since);
        while (!stop.signal.aborted) {
            await sleep(config.sweepIntervalMs, undefined, { signal: stop.signal }).catch(() => undefined);
            if (stop.signal.aborted) return;
            try {
                const next = Date.now();
                // 往回多看两个周期，覆盖索引延迟；重复的由记录与 correlationId 排除
                const n = await incidents.sweep(Math.max(since, next - MAX_CATCH_UP_MS) - 2 * config.sweepIntervalMs);
                since = next;
                cursor.save(since);
                if (n) log('info', `巡检发现 ${n} 个未处理的失败运行`);
            } catch (e) {
                log('warn', '巡检失败，下个周期重试', { error: String(e) });
            }
        }
    })() : Promise.resolve();

    const http: Server = createHttpServer({ store, model, modelName: config.model?.model ?? null, cards, token: config.http.token, getExecution: (id) => client.getExecution(id) });
    await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(config.http.port, config.http.host, resolve); });
    const addr = http.address();
    const port = typeof addr === 'object' && addr ? addr.port : config.http.port;
    log('info', `AI worker 已启动，接口 http://${config.http.host}:${port}，模型 ${config.model?.model ?? '未配置，只用规则诊断'}`);

    return {
        port, store, client,
        async stop() {
            stop.abort();
            http.closeAllConnections();
            http.close();
            await Promise.all([pool.stop(), sweeper]);
        },
    };
}
