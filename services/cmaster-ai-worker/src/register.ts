import { AI_TASK_NAME } from '../../../src/core/aitask';
import { COLLECT_TASK, NOTIFY_TASK, rcaWorkflowDef } from '../../../src/core/incident';
import type { ConductorClient } from './conductor';
import { AI_TASK_RETRIES, type Log } from './worker';

/** 首次启动时注册任务定义与值班流程；同版本已存在的不覆盖，保留使用方的调整 */
export async function registerDefinitions(client: ConductorClient, ownerEmail: string, log: Log): Promise<void> {
    const base = { ownerEmail, retryLogic: 'EXPONENTIAL_BACKOFF', timeoutPolicy: 'TIME_OUT_WF' };
    const defs = [
        { ...base, name: AI_TASK_NAME, description: 'CMASTER AI 任务', retryCount: AI_TASK_RETRIES, retryDelaySeconds: 5, responseTimeoutSeconds: 180, timeoutSeconds: 600 },
        { ...base, name: COLLECT_TASK, description: '收集流程异常的事实', retryCount: 3, retryDelaySeconds: 5, responseTimeoutSeconds: 60, timeoutSeconds: 600 },
        { ...base, name: NOTIFY_TASK, description: '发送流程异常通知', retryCount: 5, retryDelaySeconds: 10, responseTimeoutSeconds: 60, timeoutSeconds: 1800 },
    ];
    for (const d of defs) {
        if (await client.taskDefExists(d.name)) continue;
        await client.saveTaskDefs([d]);
        log('info', `已注册任务定义 ${d.name}`);
    }
    const wf = rcaWorkflowDef(ownerEmail);
    // 内置流程升级时版本号加一，注册成新版本；旧版本留在引擎里
    const current = await client.getWorkflowDef(wf.name);
    if (!current || (current.version ?? 1) < (wf.version ?? 1)) {
        await client.saveWorkflows([wf]);
        log('info', `已注册值班流程 ${wf.name} v${wf.version ?? 1}`);
    }
}
