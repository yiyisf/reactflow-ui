import type { WebhookKind } from '../../../src/core/incident';
import type { OpenAiModelConfig } from '../../../src/core/aitask';

export interface NotifyRoute { match: string; kind: WebhookKind; url: string }
export interface Config {
    conductorUrl: string;
    conductorHeaders: Record<string, string>;
    model: OpenAiModelConfig | null;
    cardsFile: string | null;
    concurrency: number;
    ownerEmail: string;
    dataDir: string;
    mergeWindowMs: number;
    notifyRoutes: NotifyRoute[];
    executionUrl: string | null;
    sweepIntervalMs: number;
    http: { host: string; port: number; token: string | null };
}

const KINDS: WebhookKind[] = ['dingtalk', 'wecom', 'feishu', 'json'];

export function loadConfig(env: NodeJS.ProcessEnv): Config {
    const problems: string[] = [];
    const num = (key: string, fallback: number, min: number) => {
        const v = env[key] === undefined || env[key] === '' ? fallback : Number(env[key]);
        if (!Number.isFinite(v) || v < min) problems.push(`${key} 必须是不小于 ${min} 的数字`);
        return v;
    };
    const json = <T>(key: string, fallback: T): T => {
        if (!env[key]) return fallback;
        try {
            return JSON.parse(env[key]!) as T;
        } catch {
            problems.push(`${key} 不是合法的 JSON`);
            return fallback;
        }
    };
    if (!env.CONDUCTOR_URL) problems.push('缺少 CONDUCTOR_URL，例如 http://conductor:8080/api');
    if (!env.OWNER_EMAIL) problems.push('缺少 OWNER_EMAIL：注册值班流程和任务定义时，Conductor 要求填写负责人邮箱');
    if (Boolean(env.AI_BASE_URL) !== Boolean(env.AI_MODEL)) problems.push('AI_BASE_URL 和 AI_MODEL 要同时填写；都不填则只用规则诊断');
    const structured = (env.AI_STRUCTURED || 'json_schema') as NonNullable<OpenAiModelConfig['structured']>;
    if (!['json_schema', 'json_object', 'none'].includes(structured)) problems.push('AI_STRUCTURED 只能是 json_schema、json_object 或 none');

    const notifyRoutes = json<NotifyRoute[]>('NOTIFY_ROUTES', []);
    if (!Array.isArray(notifyRoutes) || notifyRoutes.some((r) => !r?.match || !r.url || !KINDS.includes(r.kind))) {
        problems.push(`NOTIFY_ROUTES 每一项都要有 match、kind（${KINDS.join(' / ')}）、url`);
    }
    const host = env.HTTP_HOST || '127.0.0.1';
    const token = env.API_TOKEN || null;
    if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !token) problems.push('HTTP_HOST 对外监听时必须设置 API_TOKEN');

    const config: Config = {
        conductorUrl: env.CONDUCTOR_URL ?? '',
        conductorHeaders: json('CONDUCTOR_HEADERS', {}),
        model: env.AI_BASE_URL && env.AI_MODEL ? { baseUrl: env.AI_BASE_URL, model: env.AI_MODEL, apiKey: env.AI_API_KEY, structured } : null,
        cardsFile: env.CARDS_FILE || null,
        concurrency: num('CONCURRENCY', 4, 1),
        ownerEmail: env.OWNER_EMAIL ?? '',
        dataDir: env.DATA_DIR || './data',
        mergeWindowMs: num('MERGE_WINDOW_MINUTES', 30, 0) * 60_000,
        notifyRoutes,
        executionUrl: env.EXECUTION_URL || null,
        sweepIntervalMs: num('SWEEP_INTERVAL_SECONDS', 60, 0) * 1000,
        http: { host, port: num('HTTP_PORT', 8090, 0), token },
    };
    if (problems.length) throw new Error(`配置有误：\n- ${problems.join('\n- ')}`);
    return config;
}
