import { createServer, type Server } from 'node:http';

/** 场景用的模拟云接口。只监听本机 */
export function startMockCloud(port = 0): Promise<{ url: string; server: Server; received: { path: string; body: any }[] }> {
    const received: { path: string; body: any }[] = [];
    let flaky = 0;
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            const path = req.url ?? '/';
            received.push({ path, body });
            const send = (status: number, payload: unknown) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            if (path === '/vm') {
                if (String(body.spec).includes('sold-out')) return send(409, { code: 'InsufficientStock', message: `规格 ${body.spec} 在当前可用区库存不足` });
                // c3 走新版接口，返回结构变了：id 放进了 data 里
                if (String(body.spec).startsWith('c3')) return send(200, { data: { instanceId: 'i-9f31' }, apiVersion: '2026-11' });
                return send(200, { instanceId: 'i-4a02' });
            }
            if (path === '/eip/bind' || path === '/vm/stop') return body.instanceId ? send(200, { ok: true }) : send(400, { code: 'MissingParameter', message: 'instanceId is required' });
            if (path === '/notify') return body.to ? send(200, { ok: true }) : send(400, { code: 'MissingParameter', message: 'to is required' });
            if (path === '/disks') return send(200, { disks: [{ id: 'd-1' }, { id: 'd-2' }] });
            if (path === '/snapshot/expired-token') return send(401, { code: 'TokenExpired', message: 'access token expired' });
            if (path === '/disk/mount-denied') return send(403, { code: 'Forbidden', message: 'role lab-runner lacks disk:Attach' });
            if (path.endsWith('/unavailable')) return send(503, { code: 'ServiceUnavailable', message: 'upstream connect error' });
            // 第一次失败，之后成功
            if (path === '/flaky') return flaky++ ? send(200, { ok: true }) : send(503, { code: 'ServiceUnavailable', message: 'try again' });
            if (path === '/backup/slow') return void setTimeout(() => send(200, { ok: true }), 2500);
            return send(404, { message: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
        const a = server.address();
        resolve({ url: `http://127.0.0.1:${typeof a === 'object' && a ? a.port : port}`, server, received });
    }));
}
