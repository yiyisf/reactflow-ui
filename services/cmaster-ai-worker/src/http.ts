import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AiTaskConfigError, ModelCallError, runAiTask, type AiTaskCard, type AiTaskRequest, type ModelPort } from '../../../src/core/aitask';
import { CATEGORY_LABELS, type Execution } from '../../../src/core/incident';
import { redactForModel } from '../../../src/services/ai/redact';
import type { IncidentStore } from './store';

const MAX_BODY = 256 * 1024;
class HttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readJson(req: IncomingMessage): Promise<any> {
    // 只接受 JSON：浏览器跨站表单发不出这个类型，避免本机页面被利用来写反馈
    if (!String(req.headers['content-type']).startsWith('application/json')) throw new HttpError(415, '请求体要用 application/json');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) throw new HttpError(413, '请求体超过 256 KB');
        chunks.push(c as Buffer);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, '请求体不是合法的 JSON'); }
}

export function createHttpServer(deps: { store: IncidentStore; model: ModelPort | null; modelName: string | null; cards: readonly AiTaskCard[]; token: string | null; getExecution: (id: string) => Promise<Execution> }): Server {
    const authorized = (req: IncomingMessage) => {
        if (!deps.token) return true;
        const [a, b] = [Buffer.from(req.headers.authorization ?? ''), Buffer.from(`Bearer ${deps.token}`)];
        return a.length === b.length && timingSafeEqual(a, b);
    };
    const handle = async (req: IncomingMessage): Promise<unknown> => {
        const path = (req.url ?? '/').split('?')[0];
        if (req.method === 'GET' && path === '/health') return { ok: true };
        if (!authorized(req)) throw new HttpError(401, '缺少或无效的 API_TOKEN');
        if (req.method === 'GET' && path === '/info') return { model: deps.modelName, cards: deps.cards };
        if (req.method === 'GET' && path === '/incidents') return deps.store.list().slice(0, 100);
        const run = /^\/incidents\/([\w-]+)\/execution$/.exec(path);
        if (req.method === 'GET' && run) {
            const incident = deps.store.get(run[1]);
            if (!incident) throw new HttpError(404, '找不到这条异常记录');
            return redactForModel(await deps.getExecution(incident.facts.failedWorkflowId));
        }
        // 试跑一次 AI 任务：密钥留在服务端
        if (req.method === 'POST' && path === '/ai/run') return runAiTask((await readJson(req)) as AiTaskRequest, { model: deps.model, cards: deps.cards, redact: redactForModel });
        const fb = /^\/incidents\/([\w-]+)\/feedback$/.exec(path);
        if (req.method === 'POST' && fb) {
            const incident = deps.store.get(fb[1]);
            if (!incident) throw new HttpError(404, '找不到这条异常记录');
            const b = await readJson(req);
            if (b?.verdict !== 'right' && b?.verdict !== 'wrong') throw new HttpError(400, 'verdict 只能是 right 或 wrong');
            if (b.category !== undefined && !(b.category in CATEGORY_LABELS)) throw new HttpError(400, `category 只能是 ${Object.keys(CATEGORY_LABELS).join('、')}`);
            const next = { ...incident, feedback: { verdict: b.verdict, category: b.category, note: typeof b.note === 'string' ? b.note.slice(0, 500) : undefined, at: Date.now() } };
            deps.store.save(next);
            return next;
        }
        throw new HttpError(404, '没有这个接口');
    };
    return createServer((req: IncomingMessage, res: ServerResponse) => {
        handle(req).then((body) => [200, body] as const, (e) => {
            const status = e instanceof HttpError ? e.status : e instanceof AiTaskConfigError ? 400 : e instanceof ModelCallError ? 502 : 500;
            return [status, { error: e instanceof Error ? e.message : String(e) }] as const;
        }).then(([status, body]) => {
            res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(body));
        });
    });
}
