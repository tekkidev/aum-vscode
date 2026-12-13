// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const MAX_FILE = 16 * 1024 * 1024;
const MAX_LINE = 64 * 1024;
/** Follows only the explicitly configured regular file. No directory scans or transcript discovery. */
export class AssistantReader {
    private timer?: ReturnType<typeof setTimeout>;
    private active = false;
    private offset = 0;
    private identity?: string;
    private partial = '';
    private dropping = false;
    private decoder = new StringDecoder('utf8');
    private reading?: Promise<void>;
    constructor(private readonly path: string, private readonly consume: (value: unknown) => void,
        private readonly failed: (message: string) => void, private readonly interval = 750) {}
    async start(): Promise<void> {
        if (this.active) return;
        this.active = true;
        // A resumed reader follows new events; existing source contents are not backfilled.
        try { await this.poll(true); } catch (error) { this.active = false; throw error; }
        this.schedule();
    }
    private schedule(): void {
        if (!this.active) return;
        this.timer = setTimeout(() => {
            this.reading = this.poll().catch(() => {
                if (this.active) { this.active = false; this.failed('Cannot read the local assistant export. Check its permissions and reopen assistant setup.'); }
            }).finally(() => { this.reading = undefined; this.schedule(); });
        }, this.interval); this.timer.unref();
    }
    private reset(): void { this.partial = ''; this.dropping = false; this.decoder = new StringDecoder('utf8'); }
    private async poll(initial = false): Promise<void> {
        let file;
        try {
            const state = await lstat(this.path);
            if (state.isSymbolicLink() || !state.isFile()) throw new Error('Not a regular file');
            file = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
            const stat = await file.stat(); if (!stat.isFile() || stat.dev !== state.dev || stat.ino !== state.ino) throw new Error('Source changed while opening');
            if (stat.size > MAX_FILE) {
                this.active = false; this.failed('The assistant export reached the 16 MiB read limit. Apply assistant setup to create a fresh export, then reload the window.'); return;
            }
            const identity = stat.dev + ':' + stat.ino;
            if (initial) { this.identity = identity; this.offset = stat.size; this.reset(); return; }
            if (identity !== this.identity || stat.size < this.offset) { this.identity = identity; this.offset = 0; this.reset(); }
            const bytes = Buffer.alloc(Math.min(512 * 1024, Math.max(0, stat.size - this.offset)));
            if (!bytes.length) return;
            const result = await file.read(bytes, 0, bytes.length, this.offset); this.offset += result.bytesRead;
            if (!this.active) return;
            const parts = this.decoder.write(bytes.subarray(0, result.bytesRead)).split('\n');
            for (let i = 0; i < parts.length; i++) {
                const last = i === parts.length - 1; const text = parts[i]!;
                if (!this.dropping && this.partial.length + text.length <= MAX_LINE) this.partial += text;
                else { this.partial = ''; this.dropping = true; }
                if (!last) {
                    if (!this.dropping && this.partial.trim()) {
                        try { this.consume(JSON.parse(this.partial)); } catch { /* Ignore malformed records without logging their contents. */ }
                    }
                    this.partial = ''; this.dropping = false;
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        } finally { await file?.close(); }
    }
    get running(): boolean { return this.active; }
    async stop(): Promise<void> {
        this.active = false; if (this.timer) clearTimeout(this.timer); this.timer = undefined;
        await this.reading; this.reset();
    }
}
