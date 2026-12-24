import { createServer, type Server } from 'node:http';

export interface ModelCall { system: string; user: string; body: any }
/** OpenAI 兼容的假模型：由测试决定每次回答什么 */
export function startFakeModel(answer: (call: ModelCall, n: number) => unknown | { status: number }): Promise<{ url: string; server: Server; calls: ModelCall[] }> {
    const calls: ModelCall[] = [];
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
            const body = JSON.parse(raw);
            const call = { system: body.messages[0].content, user: body.messages[1].content, body };
            calls.push(call);
            const a: any = answer(call, calls.length);
            if (typeof a?.status === 'number') { res.writeHead(a.status); res.end('{"error":"fake"}'); return; }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ model: 'fake-model', choices: [{ finish_reason: 'stop', message: { content: typeof a === 'string' ? a : JSON.stringify(a) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
        });
    });
    return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(server.address() as any).port}/v1`, server, calls })));
}
