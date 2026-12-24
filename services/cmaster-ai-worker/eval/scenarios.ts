import type { WorkflowDef, TaskDef } from '../../../src/types/conductor';

/** 一个故障场景：在真实 Conductor 上跑出一次失败，并附上人工标注的正确答案 */
export interface Scenario {
    id: string;
    title: string;
    defs: WorkflowDef[];
    input: Record<string, unknown>;
    /** 先用这份输入跑出一次成功，作为「最近一次成功运行」 */
    baselineInput?: Record<string, unknown>;
    expect: { category: string[]; rootStep: string[]; nextAction: string[] };
}

const http = (ref: string, path: string, extra: { method?: string; body?: unknown; readTimeOut?: number; retryCount?: number } = {}): TaskDef => ({
    name: ref, taskReferenceName: ref, type: 'HTTP',
    inputParameters: {
        http_request: {
            uri: `\${workflow.input.cloud}${path}`, method: extra.method ?? 'POST',
            headers: { Authorization: 'Bearer demo-secret-token-1234' },
            ...(extra.body ? { body: extra.body } : {}), connectionTimeOut: 1000, readTimeOut: extra.readTimeOut ?? 3000,
        },
    },
    // 没有任务定义时，Conductor 3.21 会忽略 WorkflowTask.retryCount，所以重试策略写在内嵌的任务定义里
    ...(extra.retryCount ? { taskDefinition: { name: ref, retryCount: extra.retryCount, retryLogic: 'FIXED', retryDelaySeconds: 1, timeoutSeconds: 60, responseTimeoutSeconds: 30, ownerEmail: 'lab@example.com' } } : {}),
});
const wf = (name: string, tasks: TaskDef[], extra: Partial<WorkflowDef> = {}): WorkflowDef => ({
    name, version: 1, schemaVersion: 2, ownerEmail: 'lab@example.com', description: name, inputParameters: ['cloud'], tasks,
    timeoutSeconds: 600, timeoutPolicy: 'TIME_OUT_WF', ...extra,
});

export const SCENARIOS: Scenario[] = [
    {
        id: 'mapping', title: '上游换了返回结构，下游取到空值',
        defs: [wf('lab_vm_with_eip', [
            http('create_vm', '/vm', { body: { spec: '${workflow.input.spec}' } }),
            http('bind_eip', '/eip/bind', { body: { instanceId: '${create_vm.output.response.body.instanceId}' } }),
        ])],
        baselineInput: { spec: 'c2.large' }, input: { spec: 'c3.large' },
        expect: { category: ['data'], rootStep: ['create_vm', 'bind_eip'], nextAction: ['fix_definition', 'contact_owner'] },
    },
    {
        id: 'missing-input', title: '启动时漏传入参',
        defs: [wf('lab_stop_vm', [http('stop_vm', '/vm/stop', { body: { instanceId: '${workflow.input.instanceId}' } })])],
        input: {},
        expect: { category: ['data'], rootStep: ['stop_vm'], nextAction: ['fix_input'] },
    },
    {
        id: 'auth', title: '调用凭据过期',
        defs: [wf('lab_snapshot', [http('list_disks', '/disks', { method: 'GET' }), http('create_snapshot', '/snapshot/expired-token', { body: { diskId: 'd-1' } })])],
        input: {},
        expect: { category: ['auth'], rootStep: ['create_snapshot'], nextAction: ['contact_owner', 'fix_definition'] },
    },
    {
        id: 'dependency', title: '下游服务持续 503',
        defs: [wf('lab_dns_update', [http('update_dns', '/dns/unavailable', { body: { host: 'web.example.com' }, retryCount: 2 })])],
        input: {},
        expect: { category: ['dependency'], rootStep: ['update_dns'], nextAction: ['wait', 'retry', 'contact_owner'] },
    },
    {
        id: 'quota', title: '规格库存不足',
        defs: [wf('lab_scale_out', [http('create_node', '/vm', { body: { spec: '${workflow.input.spec}' } })])],
        baselineInput: { spec: 'c2.large' }, input: { spec: 'g9.sold-out' },
        expect: { category: ['quota'], rootStep: ['create_node'], nextAction: ['fix_input', 'wait'] },
    },
    {
        id: 'timeout', title: '接口响应太慢，读取超时',
        defs: [wf('lab_backup', [http('start_backup', '/backup/slow', { body: { db: 'orders' }, readTimeOut: 500 })])],
        input: {},
        expect: { category: ['timeout'], rootStep: ['start_backup'], nextAction: ['wait', 'retry', 'contact_owner', 'fix_definition'] },
    },
    {
        id: 'script', title: '脚本在空值上取属性',
        defs: [wf('lab_calc_cost', [
            http('list_disks', '/disks', { method: 'GET' }),
            { name: 'sum_cost', taskReferenceName: 'sum_cost', type: 'INLINE', inputParameters: { disks: '${list_disks.output.response.body.items}', evaluatorType: 'javascript', expression: '(function(){ return $.disks.length * 2; })()' } },
        ])],
        input: {},
        expect: { category: ['data', 'script'], rootStep: ['list_disks', 'sum_cost'], nextAction: ['fix_definition'] },
    },
    {
        id: 'subworkflow', title: '故障发生在子流程里',
        defs: [
            wf('lab_child_mount', [http('mount_disk', '/disk/mount-denied', { body: { instanceId: 'i-1' } })]),
            wf('lab_parent_setup', [
                http('create_vm', '/vm', { body: { spec: 'c2.large' } }),
                { name: 'setup_disk', taskReferenceName: 'setup_disk', type: 'SUB_WORKFLOW', subWorkflowParam: { name: 'lab_child_mount', version: 1 }, inputParameters: { cloud: '${workflow.input.cloud}' } },
            ]),
        ],
        input: {},
        expect: { category: ['auth'], rootStep: ['mount_disk'], nextAction: ['contact_owner', 'fix_definition'] },
    },
    {
        id: 'optional-upstream', title: '可选步骤失败被忽略，后面才报错',
        defs: [wf('lab_release_vm', [
            { ...http('query_owner', '/owner/unavailable', { method: 'GET' }), optional: true },
            http('notify_owner', '/notify', { body: { to: '${query_owner.output.response.body.owner}' } }),
        ])],
        input: {},
        expect: { category: ['dependency', 'data'], rootStep: ['query_owner'], nextAction: ['wait', 'retry', 'contact_owner', 'fix_definition'] },
    },
    {
        id: 'terminate', title: '业务检查不通过，流程主动终止',
        defs: [wf('lab_precheck', [
            http('list_disks', '/disks', { method: 'GET' }),
            { name: 'reject', taskReferenceName: 'reject', type: 'TERMINATE', inputParameters: { terminationStatus: 'FAILED', terminationReason: '磁盘数量超过上限 1，禁止释放' } },
        ])],
        input: {},
        expect: { category: ['config', 'data', 'quota', 'unknown'], rootStep: ['reject'], nextAction: ['fix_input', 'contact_owner'] },
    },
];
