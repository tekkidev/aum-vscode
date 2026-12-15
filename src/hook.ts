// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { request } from 'node:http';
import { observeTargets } from './adapters/codex';
import { identity, object } from './model';

/** Observation must never deny a tool or write tool data to stdout/stderr. */
export async function runHook(args = process.argv.slice(2)): Promise<void> {
    if (args.length !== 2 || args[0] !== '--config') { return; }
    const path = args[1]!;
    if ((await lstat(path)).isSymbolicLink()) return;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    let text: string;
    try {
        const stat = await file.stat(); if (!stat.isFile() || stat.size > 4096) return;
        const bytes = Buffer.alloc(4097); let size = 0;
        while (size < bytes.length) { const result = await file.read(bytes, size, bytes.length - size, size); if (!result.bytesRead) break; size += result.bytesRead; }
        if (size > 4096) return;
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
    } finally { await file.close(); }
    const config = object(JSON.parse(text));
    if (typeof config?.endpoint !== 'string' || typeof config.token !== 'string' || !/^[a-f0-9]{64}$/.test(config.token)) { return; }
    const url = new URL(config.endpoint);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash || url.pathname !== '/') { return; }
    const input = await new Promise<string | undefined>(resolve => {
        const chunks: Buffer[] = []; let size = 0;
        const done = (value?: string) => { clearTimeout(timer); process.stdin.removeAllListeners(); process.stdin.pause(); resolve(value); };
        const timer = setTimeout(() => done(), 500);
        process.stdin.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 262144) { done(); return; }
            chunks.push(chunk);
        });
        process.stdin.on('end', () => done(Buffer.concat(chunks, size).toString('utf8'))); process.stdin.on('error', () => done());
    });
    if (!input) { return; }
    const events = observeTargets(JSON.parse(input), identity(config.token), Date.now(), { fileNames: config.fileNames === true, domains: config.domains === true, relativeNamesOnly: config.relativeNamesOnly !== false });
    if (!events.length) { return; }
    const body = JSON.stringify({ events });
    await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); resolve(); };
        const req = request(new URL('/v1/hooks', url), { method: 'POST',
            headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
        res => { res.resume(); res.on('end', done); res.on('close', done); res.on('error', done); });
        const timer = setTimeout(() => { req.destroy(); done(); }, 500);
        req.on('error', done); req.end(body);
    });
}
if (require.main === module) { void runHook().catch(() => undefined); }
