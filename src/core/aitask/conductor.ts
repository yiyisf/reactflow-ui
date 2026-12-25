import type { TaskDef } from '../../types/conductor';
import type { AiTaskRequest } from './types';

/** 所有 AI 任务共用的 worker 任务名：新增一种判断不需要新增 worker */
export const AI_TASK_NAME = 'cmaster_ai';

export function aiTaskDef(ref: string, request: AiTaskRequest, description?: string): TaskDef {
    return { name: AI_TASK_NAME, taskReferenceName: ref, type: 'SIMPLE', ...(description ? { description } : {}), inputParameters: { ...request } };
}
