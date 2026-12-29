/**
 * 测试夹具：E28 任务面板「AI 填充」的建议只能应用到生成它的任务。
 * AI 通过 custom transport 返回，测试用 window.__releaseAi(reply) 决定何时返回、返回什么；
 * window.__store：画布 store。
 */
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import { WorkflowIDE } from '../../../src/WorkflowIDE';
import useWorkflowStore from '../../../src/store/workflowStore';
import type { WorkflowDef } from '../../../src/types/conductor';
import type { AiConfig } from '../../../src/services/ai/protocolAdapter';

const DEF = {
    name: 'ai_fill_flow',
    version: 1,
    schemaVersion: 2,
    tasks: [
        { name: 'task_a', taskReferenceName: 'task_a', type: 'SIMPLE', inputParameters: { a: 'original-a' } },
        { name: 'task_b', taskReferenceName: 'task_b', type: 'SIMPLE', inputParameters: { b: 'original-b' } },
    ],
} as unknown as WorkflowDef;

const w = window as unknown as Record<string, unknown>;
w.__store = useWorkflowStore;

const pending: Array<(reply: string) => void> = [];
w.__pendingAiCalls = () => pending.length;
w.__releaseAi = (reply: Record<string, unknown>) => pending.shift()?.(JSON.stringify(reply));

const aiConfig = {
    transport: {
        type: 'custom',
        stream: async function* () {
            const text = await new Promise<string>((resolve) => pending.push(resolve));
            yield { type: 'text', content: text };
            yield { type: 'done' };
        },
    },
} as unknown as AiConfig;

createRoot(document.getElementById('root')!).render(
    <WorkflowIDE workflowDef={DEF} uiMode="pro" theme="dark" aiConfig={aiConfig} workflowStore={useWorkflowStore} />,
);
document.documentElement.dataset.fixtureReady = '1';
