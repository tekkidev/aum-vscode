// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AgentAdapter } from './adapters/types';
import { ActivityStore, identity } from './model';

const MAX_BODY = 1024 * 1024;
export class LocalReceiver {
    private server?: Server;
    private port?: number;
    constructor(private readonly adapter: AgentAdapter, private readonly store: ActivityStore,
        private readonly token: string, private readonly changed: () => void, private readonly failed: (error: Error) => void = () => {}) {
        if (!/^[a-f0-9]{64}$/.test(token)) { throw new Error('Invalid receiver credential.'); }
    }
    get endpoint(): string | undefined { return this.port === undefined ? undefined : `http://127.0.0.1:${this.port}`; }
    async start(port: number): Promise<void> {
        if (this.server) { throw new Error('The receiver is already started.'); }
        if (!Number.isInteger(port) || port < 0 || port > 65535) { throw new Error('Invalid receiver port.'); }
        this.adapter.resetMetrics?.();
        const server = createServer({ connectionsCheckingInterval: 250 }, (req, res) => {
            res.setHeader('content-type', 'application/json');
            res.setHeader('cache-control', 'no-store');
            res.setHeader('x-content-type-options', 'nosniff');
            const reject = (status: number) => { res.writeHead(status, { connection: 'close' }).end('{}'); req.resume(); };
            if (req.headers.host !== `127.0.0.1:${this.port}` || req.headers.origin !== undefined) { reject(403); return; }
            const auth = req.headers.authorization;
            const expected = Buffer.from(`Bearer ${this.token}`);
            const supplied = typeof auth === 'string' ? Buffer.from(auth) : Buffer.alloc(0);
            if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { reject(401); return; }
            if (req.method !== 'POST' || !['/v1/logs', '/v1/hooks', ...(this.adapter.decodeMetrics ? ['/v1/metrics'] : [])].includes(req.url ?? '')) { reject(404); return; }
            if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '') ||
                (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) { reject(415); return; }
            if (Number(req.headers['content-length']) > MAX_BODY) { reject(413); return; }
            const timer = setTimeout(() => { req.destroy(); }, 3000); timer.unref();
            void this.read(req).then(body => {
                if (res.destroyed) { return; }
                const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
                const identify = identity(this.token);
                const decoded = req.url === '/v1/logs' ? this.adapter.decodeLogs(payload, identify) : req.url === '/v1/metrics' ? this.adapter.decodeMetrics!(payload, identify) : this.adapter.decodeHookRecords(payload);
                const added = this.store.add(decoded);
                res.setHeader('content-type', 'application/json');
                res.end('{}'); if (added) { this.changed(); }
            }).catch(error => {
                if (!res.destroyed) { reject(error instanceof RangeError ? 413 : 400); }
            }).finally(() => { clearTimeout(timer); });
        });
        server.requestTimeout = 4000; server.headersTimeout = 5000;
        server.setTimeout(5000, socket => { socket.destroy(); });
        server.keepAliveTimeout = 1000; server.maxConnections = 16; server.maxHeadersCount = 32;
        server.on('clientError', (_error, socket) => { socket.destroy(); });
        server.on('error', error => { if (this.server === server && this.port !== undefined) { this.failed(error); } });
        this.server = server;
        try {
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
            });
            const address = server.address();
            if (!address || typeof address === 'string') { throw new Error('Cannot start the local receiver.'); }
            this.port = address.port;
        } catch (error) { this.server = undefined; server.close(); throw error; }
    }
    private async read(request: IncomingMessage): Promise<Buffer> {
        const chunks: Buffer[] = []; let size = 0;
        for await (const raw of request) {
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            size += chunk.length;
            if (size > MAX_BODY) { throw new RangeError('Request is too large.'); }
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    }
    async stop(): Promise<void> {
        const server = this.server; this.server = undefined; this.port = undefined;
        if (server) {
            await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
        }
    }
}
