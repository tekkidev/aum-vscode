// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { SetupError } from './configuration';
import { HistorySnapshot } from './history-data';

/** Serializes disk operations in a local worker; database contents never enter Settings Sync. */
export class LocalHistory {
    private fingerprint?: string;
    private worker?: Worker; private next = 0; private active = false;
    private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    constructor(private readonly workerPath: string, private readonly directory: string | undefined) {}
    get enabled(): boolean { return this.active; }
    private start(): void {
        if (this.worker) return;
        const worker = this.worker = new Worker(this.workerPath, { workerData: { wasmPath: join(this.workerPath, '..', 'sqlite.wasm') }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
        worker.on('message', (message: { id: number; error?: string; result?: unknown }) => {
            const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); clearTimeout(pending.timer);
            if (message.error) pending.reject(new SetupError(message.error === 'locked' ? 'Local history is in use by another window. Stop collection in that window before retrying. A lock left after a crash requires checking that no writer is running before removal.' : message.error === 'version' ? 'This history database uses an unsupported schema. Keep it intact and use a compatible extension version.' : 'Cannot read or write local history. Check extension storage permissions, free space and the 32 MiB database limit.'));
            else pending.resolve(message.result);
        });
        const failed = () => {
            if (this.worker !== worker) return; this.worker = undefined; this.active = false;
            for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new SetupError('The local history worker stopped. Reopen settings and check extension storage before retrying.')); }
            this.pending.clear();
        };
        worker.on('error', failed); worker.on('exit', failed);
    }
    private request(operation: string, value: Record<string, unknown> = {}): Promise<unknown> {
        this.start(); const id = ++this.next;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new SetupError('Local history did not respond in time. Close collection and check extension storage.')); void this.worker?.terminate(); }, 15000);
            this.pending.set(id, { resolve, reject, timer }); this.worker!.postMessage({ id, operation, value });
        });
    }
    async configure(days: number, limit: number): Promise<HistorySnapshot | undefined> {
        this.fingerprint = undefined;
        if (!days) {
            if (!this.active && this.directory) {
                const exists = await lstat(join(this.directory, 'history.sqlite')).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
                if (exists) await this.request('purge', { directory: this.directory });
            }
            if (this.active) { await this.request('close', { remove: true }); this.active = false; }
            await this.stop(); return;
        }
        if (!this.directory) throw new SetupError('Open a workspace folder before enabling local history.');
        const result = await this.request(this.active ? 'configure' : 'open', { directory: this.directory, days, limit }); this.active = true;
        return result as HistorySnapshot;
    }
    async save(snapshot: HistorySnapshot): Promise<void> {
        if (!this.active) return;
        const fingerprint = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
        if (fingerprint === this.fingerprint) return;
        await this.request('replace', { snapshot }); this.fingerprint = fingerprint;
    }
    async exportSqlite(snapshot: HistorySnapshot): Promise<Uint8Array> {
        try { return await this.request('export', { snapshot }) as Uint8Array; }
        finally { if (!this.active) await this.stop(); }
    }
    private async stop(): Promise<void> { const worker = this.worker; this.worker = undefined; if (worker) await worker.terminate(); }
    async close(): Promise<void> { try { if (this.active) await this.request('close'); } finally { this.active = false; await this.stop(); } }
}
