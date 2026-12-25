import type { AiTaskOutput, AiTaskRequest } from '../../core/aitask';
import type { Execution, IncidentFacts } from '../../core/incident';

/** services/cmaster-ai-worker 的 HTTP 接口，经 Vite 代理访问；模型密钥只在服务端 */
export interface LabIncident {
    id: string;
    facts: IncidentFacts;
    firstAt: number;
    lastAt: number;
    count: number;
    diagnosis: AiTaskOutput | null;
    notifiedAt: number | null;
    feedback: { verdict: 'right' | 'wrong' } | null;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`/lab-api${path}`, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) throw new Error(data?.error ?? `服务返回 HTTP ${res.status}`);
    return data as T;
}

/** 部署到网站的版本是纯静态的：没有 AI 服务，也不去请求它 */
export const STATIC_DEMO = import.meta.env.PROD;

export const labApi = {
    info: () => (STATIC_DEMO ? Promise.reject(new Error('在线演示不连接服务')) : call<{ model: string | null }>('/info')),
    run: (req: AiTaskRequest) => call<AiTaskOutput>('/ai/run', req),
    incidents: () => call<LabIncident[]>('/incidents'),
    execution: (id: string) => call<Execution>(`/incidents/${id}/execution`),
    feedback: (id: string, verdict: 'right' | 'wrong') => call<LabIncident>(`/incidents/${id}/feedback`, { verdict }),
};

/** offline：服务没启动；model 为 null：服务已启动但没有配置模型 */
export type ServiceState = { online: false } | { online: true; model: string | null };
export const modelHint = (s: ServiceState) => (STATIC_DEMO ? '在线演示不连接模型，在本机启动 AI 服务后可用' : !s.online ? '启动 AI worker 并配置模型后可用' : s.model ? '' : 'AI worker 没有配置模型，设置 AI_BASE_URL 和 AI_MODEL 后可用');
