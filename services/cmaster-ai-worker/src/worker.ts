import { setTimeout as sleep } from 'node:timers/promises';
import { AiTaskConfigError, ModelCallError, runAiTask, type AiTaskCard, type AiTaskRequest, type ModelPort } from '../../../src/core/aitask';
import { redactForModel } from '../../../src/services/ai/redact';
import type { ConductorClient, PolledTask, TaskResult } from './conductor';

export type Handler = (task: PolledTask) => Promise<TaskResult>;
export type Log = (level: 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void;

/** 注册任务定义时的默认重试次数，使用方可以在引擎里改 */
export const AI_TASK_RETRIES = 2;

/** 引擎实际会重试几次：步骤上的设置优先于任务定义；任务定义不存在时引擎不重试 */
export function maxRetries(task: PolledTask): number {
    const def = task.workflowTask?.taskDefinition;
    return def ? task.workflowTask?.retryCount ?? def.retryCount ?? 0 : 0;
}

export function createAiHandler(deps: { model: ModelPort | null; cards: readonly AiTaskCard[] }): Handler {
    return async (task) => {
        try {
            const out = await runAiTask(task.inputData as unknown as AiTaskRequest, {
                ...deps, redact: redactForModel, finalAttempt: task.retryCount >= maxRetries(task),
            });
            return {
                status: 'COMPLETED', outputData: out as unknown as Record<string, unknown>,
                logs: [`决定 ${out.decision}${out.reasons.length ? `：${out.reasons.join('；')}` : ''}`, `模型 ${out.trace.model ?? '未使用'}，调用 ${out.trace.calls} 次，输入 ${out.trace.inputTokens} token，输出 ${out.trace.outputTokens} token`],
            };
        } catch (e) {
            // 声明写错了、模型拒绝：重试也不会成功
            const terminal = e instanceof AiTaskConfigError || (e instanceof ModelCallError && !e.retryable);
            return { status: terminal ? 'FAILED_WITH_TERMINAL_ERROR' : 'FAILED', reasonForIncompletion: e instanceof Error ? e.message : String(e) };
        }
    };
}

/** 每种任务一个轮询循环；停止时等手上的任务做完 */
export class WorkerPool {
    private readonly client: ConductorClient;
    private readonly workerId: string;
    private readonly log: Log;
    private stopping = false;
    private readonly loops: Promise<void>[] = [];

    constructor(client: ConductorClient, workerId: string, log: Log) {
        this.client = client;
        this.workerId = workerId;
        this.log = log;
    }

    run(taskName: string, handler: Handler, concurrency: number) { this.loops.push(this.loop(taskName, handler, concurrency)); }
    async stop() {
        this.stopping = true;
        await Promise.all(this.loops);
    }

    private async loop(taskName: string, handler: Handler, concurrency: number) {
        const active = new Set<Promise<void>>();
        let backoff = 1000;
        while (!this.stopping) {
            const free = concurrency - active.size;
            if (free <= 0) { await Promise.race(active); continue; }
            try {
                const tasks = await this.client.poll(taskName, this.workerId, free, 1000);
                backoff = 1000;
                for (const t of tasks) {
                    const p: Promise<void> = this.execute(t, handler).finally(() => active.delete(p));
                    active.add(p);
                }
                if (!tasks.length) await sleep(100);
            } catch (e) {
                this.log('warn', `领取任务 ${taskName} 失败，${backoff / 1000} 秒后重试`, { error: String(e) });
                await sleep(backoff);
                backoff = Math.min(backoff * 2, 30_000);
            }
        }
        await Promise.all(active);
    }

    private async execute(task: PolledTask, handler: Handler) {
        let result: TaskResult;
        try {
            result = await handler(task);
        } catch (e) {
            result = { status: 'FAILED', reasonForIncompletion: e instanceof Error ? e.message : String(e) };
        }
        if (result.status !== 'COMPLETED') this.log('warn', `任务 ${task.taskDefName} 未完成：${result.reasonForIncompletion}`, { taskId: task.taskId });
        for (let i = 0; i < 4; i++) {
            try {
                await this.client.completeTask(task, this.workerId, result);
                return;
            } catch (e) {
                this.log('warn', `回写任务结果失败（第 ${i + 1} 次）`, { taskId: task.taskId, error: String(e) });
                await sleep(500 * 2 ** i);
            }
        }
        // 放弃回写：到 responseTimeoutSeconds 后由 Conductor 重新派发
        this.log('error', '任务结果没有写回，等待 Conductor 超时后重新派发', { taskId: task.taskId });
    }
}
