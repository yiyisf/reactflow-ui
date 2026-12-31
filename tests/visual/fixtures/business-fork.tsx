/**
 * 测试夹具：B23 / B24 业务模式。
 * - 并行组只等待部分泳道（joinOn 只含第 2 条泳道末尾、第 1 条泳道中间的任务），汇聚提示应如实写出；
 * - 试跑后修改流程，试跑徽标应显示「结果已过期」。
 * 主题由 URL 参数 ?theme=dark|light 决定；window.__store：画布 store。
 */
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import { WorkflowIDE } from '../../../src/WorkflowIDE';
import useWorkflowStore from '../../../src/store/workflowStore';
import type { WorkflowDef } from '../../../src/types/conductor';

const noop = (ref: string, name: string) => ({ name, taskReferenceName: ref, type: 'NOOP' });

const DEF = {
    name: 'business_fork_flow',
    description: '并行巡检',
    version: 1,
    schemaVersion: 2,
    tasks: [
        {
            name: 'parallel_check',
            taskReferenceName: 'parallel_check',
            type: 'FORK_JOIN',
            forkTasks: [
                [noop('check_disk', '检查磁盘'), noop('clean_logs', '清理日志')],
                [noop('check_cpu', '检查 CPU')],
                [noop('send_report', '发送报告')],
            ],
        },
        { name: 'parallel_check_join', taskReferenceName: 'parallel_check_join', type: 'JOIN', joinOn: ['check_disk', 'check_cpu'] },
        noop('finish', '收尾'),
    ],
} as unknown as WorkflowDef;

const theme = new URLSearchParams(location.search).get('theme') === 'light' ? 'light' : 'dark';
(window as unknown as Record<string, unknown>).__store = useWorkflowStore;

createRoot(document.getElementById('root')!).render(
    <WorkflowIDE workflowDef={DEF} uiMode="business" theme={theme} workflowStore={useWorkflowStore} />,
);
document.documentElement.dataset.fixtureReady = '1';
