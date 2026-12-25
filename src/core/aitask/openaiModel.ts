import { ModelCallError, type ModelPort } from './types';

interface ChatResponse {
    model?: string;
    choices?: { finish_reason?: string; message?: { content?: unknown; refusal?: unknown } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface OpenAiModelConfig {
    /** 例如 https://gateway.example.com/v1 */
    baseUrl: string;
    apiKey?: string;
    model: string;
    /** 网关支持的结构化输出方式。none 时只靠提示词约束，仍会在本地校验 */
    structured?: 'json_schema' | 'json_object' | 'none';
    fetch?: typeof fetch;
}

/** OpenAI 兼容的 /chat/completions。其他协议自行实现 ModelPort 即可 */
export function createOpenAiModel(cfg: OpenAiModelConfig): ModelPort {
    const structured = cfg.structured ?? 'json_schema';
    const doFetch = cfg.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    return async (req) => {
        const system = structured === 'json_schema' ? req.system : `${req.system}\n\n只输出一个 JSON 对象，符合以下 JSON Schema：\n${JSON.stringify(req.schema)}`;
        let res: Response;
        try {
            res = await doFetch(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
                signal: req.signal,
                body: JSON.stringify({
                    model: cfg.model,
                    messages: [{ role: 'system', content: system }, { role: 'user', content: req.user }],
                    max_tokens: req.maxOutputTokens,
                    ...(structured === 'json_schema' ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: req.schema } } }
                        : structured === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
                }),
            });
        } catch (e) {
            throw new ModelCallError(`无法连接模型服务：${e instanceof Error ? e.message : String(e)}`, true);
        }
        if (!res.ok) {
            const detail = (await res.text().catch(() => '')).slice(0, 300);
            throw new ModelCallError(`模型服务返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`, res.status === 408 || res.status === 429 || res.status >= 500);
        }
        const body = (await res.json().catch(() => null)) as ChatResponse | null;
        const choice = body?.choices?.[0];
        if (typeof choice?.message?.content !== 'string') {
            throw new ModelCallError(choice?.message?.refusal ? '模型拒绝回答' : '模型返回内容为空', false);
        }
        if (choice.finish_reason === 'length') throw new ModelCallError(`回答超过 ${req.maxOutputTokens} token 被截断，调大 budget.maxOutputTokens`, false);
        return { text: choice.message.content, model: body?.model ?? cfg.model, inputTokens: body?.usage?.prompt_tokens ?? 0, outputTokens: body?.usage?.completion_tokens ?? 0 };
    };
}
