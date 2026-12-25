import type { Execution } from '../../../src/core/incident';
import type { WorkflowDef } from '../../../src/types/conductor';

export interface PolledTask {
    taskId: string;
    workflowInstanceId: string;
    taskDefName: string;
    inputData: Record<string, any>;
    /** 已经重试过几次 */
    retryCount: number;
    workflowTask?: { retryCount?: number | null; taskDefinition?: { retryCount?: number } | null };
}
export interface TaskResult {
    status: 'COMPLETED' | 'FAILED' | 'FAILED_WITH_TERMINAL_ERROR';
    outputData?: Record<string, unknown>;
    reasonForIncompletion?: string;
    logs?: string[];
}

export class ConductorError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

/** Conductor OSS 3.21 REST 客户端，只包含本服务用到的接口 */
export class ConductorClient {
    private readonly base: string;
    private readonly headers: Record<string, string>;
    constructor(baseUrl: string, headers: Record<string, string> = {}) {
        this.base = baseUrl.replace(/\/+$/, '');
        this.headers = headers;
    }

    private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
        const res = await fetch(`${this.base}${path}`, {
            method,
            headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...this.headers },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if (!res.ok) throw new ConductorError(`Conductor ${method} ${path.split('?')[0]} 返回 HTTP ${res.status}：${text.slice(0, 300)}`, res.status);
        try {
            return (text ? JSON.parse(text) : null) as T;
        } catch {
            return text as T; // 启动流程等接口返回纯文本 ID
        }
    }

    getExecution(id: string) { return this.call<Execution>('GET', `/workflow/${encodeURIComponent(id)}?includeTasks=true`); }
    async getTaskLogs(taskId: string): Promise<string[]> {
        const logs = await this.call<{ log: string }[] | null>('GET', `/tasks/${encodeURIComponent(taskId)}/log`);
        return (logs ?? []).map((l) => l.log);
    }
    async search(query: string, size = 50, start = 0): Promise<{ workflowId: string; workflowType: string; status: string; updateTime?: string }[]> {
        const q = new URLSearchParams({ start: String(start), size: String(size), sort: 'startTime:DESC', freeText: '*', query });
        return (await this.call<{ results: any[] }>('GET', `/workflow/search?${q}`)).results;
    }
    /** 同一 correlationId 已有的运行（含已结束） */
    correlated(name: string, correlationId: string) {
        return this.call<{ workflowId: string }[]>('GET', `/workflow/${encodeURIComponent(name)}/correlated/${encodeURIComponent(correlationId)}?includeClosed=true`);
    }
    start(name: string, input: Record<string, unknown>, correlationId?: string) {
        return this.call<string>('POST', '/workflow', { name, input, ...(correlationId ? { correlationId } : {}) });
    }
    /** 批量接口部分失败时仍返回 200，错误只在 bulkErrorResults 里 */
    async saveWorkflows(defs: WorkflowDef[]): Promise<void> {
        const r = await this.call<{ bulkErrorResults?: Record<string, string> } | null>('PUT', '/metadata/workflow', defs);
        const failed = Object.entries(r?.bulkErrorResults ?? {});
        if (failed.length) throw new ConductorError(`流程定义保存失败：${failed.map(([n, m]) => `${n}（${m}）`).join('；')}`, 500);
    }
    async getWorkflowDef(name: string): Promise<WorkflowDef | null> {
        try {
            return await this.call<WorkflowDef>('GET', `/metadata/workflow/${encodeURIComponent(name)}`);
        } catch (e) {
            if (e instanceof ConductorError && e.status === 404) return null;
            throw e;
        }
    }
    async taskDefExists(name: string): Promise<boolean> {
        try {
            await this.call('GET', `/metadata/taskdefs/${encodeURIComponent(name)}`);
            return true;
        } catch (e) {
            if (e instanceof ConductorError && e.status === 404) return false;
            throw e;
        }
    }
    saveTaskDefs(defs: Record<string, unknown>[]) { return this.call<unknown>('POST', '/metadata/taskdefs', defs); }

    /** 长轮询：服务端最多等 waitMs 再返回空 */
    async poll(taskName: string, workerId: string, count: number, waitMs: number): Promise<PolledTask[]> {
        const q = new URLSearchParams({ workerid: workerId, count: String(count), timeout: String(waitMs) });
        return (await this.call<PolledTask[] | null>('GET', `/tasks/poll/batch/${encodeURIComponent(taskName)}?${q}`, undefined, waitMs + 10_000)) ?? [];
    }
    completeTask(task: PolledTask, workerId: string, r: TaskResult) {
        const createdTime = Date.now();
        return this.call<unknown>('POST', '/tasks', {
            taskId: task.taskId, workflowInstanceId: task.workflowInstanceId, workerId, status: r.status,
            outputData: r.outputData ?? {}, reasonForIncompletion: r.reasonForIncompletion?.slice(0, 500),
            logs: (r.logs ?? []).map((log) => ({ log, taskId: task.taskId, createdTime })),
        });
    }
}
