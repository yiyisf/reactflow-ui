import type { TaskDef, WorkflowDef } from '../../types/conductor';

/** Conductor 执行记录里本模块用到的字段（GET /api/workflow/{id}?includeTasks=true） */
export interface ExecutionTask {
    taskId: string;
    taskType: string;
    status: string;
    referenceTaskName: string;
    taskDefName?: string;
    inputData?: Record<string, unknown>;
    outputData?: Record<string, unknown>;
    reasonForIncompletion?: string;
    retryCount?: number;
    seq?: number;
    iteration?: number;
    scheduledTime?: number;
    startTime?: number;
    endTime?: number;
    subWorkflowId?: string;
    workflowTask?: TaskDef;
}
export interface Execution {
    workflowId: string;
    workflowName: string;
    workflowVersion?: number;
    status: string;
    reasonForIncompletion?: string;
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
    tasks: ExecutionTask[];
    startTime?: number;
    endTime?: number;
    parentWorkflowId?: string;
    correlationId?: string;
    workflowDefinition?: WorkflowDef;
}

export type IncidentCategory = 'dependency' | 'data' | 'auth' | 'timeout' | 'config' | 'quota' | 'script' | 'unknown';
export type IncidentAction = 'retry' | 'fix_input' | 'fix_definition' | 'contact_owner' | 'wait';

/** 任务卡 incident.diagnose@1 的输出；规则诊断用同一结构，可直接作保底结果 */
export interface Diagnosis {
    category: IncidentCategory;
    rootStep: string;
    rootCause: string;
    suggestion: string;
    nextAction: IncidentAction;
}

/** 程序提取的一条事实；AI 只能引用这里出现过的原文 */
export interface Evidence {
    id: string;
    title: string;
    text: string;
    step?: string;
}

export interface IncidentFacts {
    /** 触发诊断的运行（最外层） */
    workflowId: string;
    /** 真正失败的那次运行；故障在子流程里时与 workflowId 不同 */
    failedWorkflowId: string;
    /** 从外到内的流程名 */
    path: string[];
    workflowVersion?: number;
    status: string;
    failedStep: string;
    failedStepType: string;
    /** 失败的那次运行涉及的步骤 */
    steps: string[];
    occurredAt: number;
    evidence: Evidence[];
    /** 失败前已执行成功、可能有写操作的步骤 */
    doneWrites: string[];
    /** 同一类故障得到同一个签名，用于合并通知 */
    signature: string;
    /** 不依赖模型的规则诊断 */
    ruleDiagnosis: Diagnosis;
}
