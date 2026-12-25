import type { WorkflowDef } from '../../types/conductor';
import { aiTaskDef } from '../aitask/conductor';

export const RCA_WORKFLOW = 'cmaster_incident_rca';
export const COLLECT_TASK = 'cmaster_incident_collect';
export const NOTIFY_TASK = 'cmaster_incident_notify';

/**
 * 异常值班流程：接收 → 收集事实 → AI 诊断 → 通知。
 * 把业务流程的 failureWorkflow 设为它，或由 worker 巡检自动启动。它自己不设 failureWorkflow，避免循环触发。
 */
export function rcaWorkflowDef(ownerEmail: string): WorkflowDef {
    return {
        name: RCA_WORKFLOW,
        version: 1,
        schemaVersion: 2,
        ownerEmail,
        description: '流程异常值班：收集事实、AI 诊断、通知',
        inputParameters: ['workflowId'],
        timeoutPolicy: 'TIME_OUT_WF',
        timeoutSeconds: 3600,
        tasks: [
            { name: COLLECT_TASK, taskReferenceName: 'collect', type: 'SIMPLE', description: '收集事实并合并重复', inputParameters: { workflowId: '${workflow.input.workflowId}', rcaWorkflowId: '${workflow.workflowId}' } },
            {
                name: 'route', taskReferenceName: 'route', type: 'SWITCH', description: '是否需要诊断',
                evaluatorType: 'value-param', expression: 'route', inputParameters: { route: '${collect.output.route}' },
                decisionCases: {
                    diagnose: [
                        aiTaskDef('diagnose', {
                            card: 'incident.diagnose@1',
                            input: { workflow: '${collect.output.workflow}', steps: '${collect.output.steps}', evidence: '${collect.output.evidence}', _ruleCategory: '${collect.output.ruleCategory}' } as Record<string, unknown>,
                            fallback: '${collect.output.ruleDiagnosis}' as unknown as Record<string, unknown>,
                        }, 'AI 诊断根因'),
                        { name: NOTIFY_TASK, taskReferenceName: 'notify', type: 'SIMPLE', description: '通知负责人', inputParameters: { incidentId: '${collect.output.incidentId}', diagnosis: '${diagnose.output}' } },
                    ],
                },
                defaultCase: [],
            },
        ],
        outputParameters: { route: '${collect.output.route}', incidentId: '${collect.output.incidentId}', decision: '${diagnose.output.decision}', diagnosis: '${diagnose.output.result}' },
    };
}
