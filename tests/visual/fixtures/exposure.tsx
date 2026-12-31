/**
 * 视觉测试夹具：v1.4.0 AI 能力开放（批次 3）。
 *   ?theme=dark|light
 * - 工具栏「登记为 AI 能力」打开登记面板（模拟实现按当前画布检查开放条件）
 * - window.__showRun(kind) 进入运行视图，显示调用链与流程终止原因：kind = mcp | shared
 */
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import { WorkflowIDE } from '../../../src/WorkflowIDE';
import type { WorkflowDef, WorkflowInstance } from '../../../src/types/conductor';
import useWorkflowStore from '../../../src/store/workflowStore';
import { createMockCapabilityProvider } from '../../../src/demo/mockGovernance/mockExposureProviders';

const theme = new URLSearchParams(location.search).get('theme') === 'light' ? 'light' : 'dark';

const DEF: WorkflowDef = {
    name: 'std-L1-应用运维-app-metric_check',
    version: 1,
    schemaVersion: 2,
    description: '查询应用的监控指标',
    inputParameters: ['appId'],
    outputParameters: { cpu: '${query.output.cpu}', raw: '${query.output.raw}' },
    tasks: [
        {
            name: 'check_permission', taskReferenceName: 'check_permission', type: 'HTTP',
            inputParameters: { http_request: { uri: 'https://perm.internal/check', method: 'POST', body: { user: '${workflow.input._cmaster.caller.userId}', app: '${workflow.input.appId}' } } },
        },
        { name: 'query', taskReferenceName: 'query', type: 'HTTP', inputParameters: { http_request: { uri: 'https://metric.internal/q', method: 'GET' } } },
        { name: 'detail', taskReferenceName: 'detail', type: 'SUB_WORKFLOW', subWorkflowParam: { name: 'metric_detail', version: 1 }, inputParameters: {} },
    ],
} as WorkflowDef;

const capabilities = createMockCapabilityProvider({
    latencyMs: 0,
    now: () => Date.parse('2027-01-05T10:00:00+08:00'),
    getDraftDef: () => useWorkflowStore.getState().workflowDef,
});

const ctx = (shared: boolean) => ({
    v: 1,
    caller: { userId: 'u123', userName: '张三', orgId: 'o45', orgName: '应用运维部' },
    via: shared
        ? { channel: 'mcp', clientId: 'cl-ops-dh', clientName: '运维数字人', shared: true }
        : { channel: 'mcp', clientId: 'cl-opencode', clientName: 'opencode' },
    untrusted: { requester: shared ? '李四' : null, conversationId: null },
    requestId: 'req-1',
});

function instance(kind: 'mcp' | 'shared'): WorkflowInstance {
    const t0 = Date.parse('2027-01-05T10:00:00+08:00');
    return {
        workflowId: `wf-fixture-${kind}`,
        workflowName: DEF.name,
        workflowVersion: 1,
        status: 'FAILED',
        reasonForIncompletion: '张三 没有 订单系统 的查询权限',
        input: { appId: 'order', _cmaster: ctx(kind === 'shared') },
        startTime: t0,
        endTime: t0 + 1200,
        createTime: t0,
        tasks: [
            { taskId: 't1', referenceTaskName: 'check_permission', taskDefName: 'check_permission', taskType: 'HTTP', status: 'COMPLETED', startTime: t0, endTime: t0 + 800, outputData: { allowed: false } },
        ],
        workflowDefinition: DEF,
    } as unknown as WorkflowInstance;
}

Object.assign(window, {
    __store: useWorkflowStore,
    __showRun: (kind: 'mcp' | 'shared') => {
        const s = useWorkflowStore.getState();
        s.setMode('run');
        s.importExecutionJSON(instance(kind));
    },
});

createRoot(document.getElementById('root')!).render(
    <WorkflowIDE workflowDef={DEF} theme={theme} themeColor="orange" uiMode="pro" onSave={() => {}} providers={{ capabilities }} workflowStore={useWorkflowStore} />,
);
