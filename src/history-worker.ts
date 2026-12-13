// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { parentPort, workerData } from 'node:worker_threads';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import initSqlJs, { Database, SqlJs } from 'sql.js';
import { safeSnapshot, HistorySnapshot } from './history-data';

const MAX_FILE = 32 * 1024 * 1024;
let engine: SqlJs; let db: Database | undefined; let directory: string | undefined;
let lockText: string | undefined; let days = 1; let limit = 5000;
async function privateRead(path: string, max: number): Promise<Uint8Array | undefined> {
    let handle;
    try {
        if ((await lstat(path)).isSymbolicLink()) throw new Error('unsafe');
        handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
        const stat = await handle.stat(); if (!stat.isFile() || stat.size > max) throw new Error('unsafe');
        const bytes = Buffer.alloc(max + 1); let size = 0;
        while (size < bytes.length) { const result = await handle.read(bytes, size, bytes.length - size, size); if (!result.bytesRead) break; size += result.bytesRead; }
        if (size > max) throw new Error('unsafe'); return bytes.subarray(0, size);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    finally { await handle?.close(); }
}
function create(bytes?: Uint8Array): Database {
    const result = new engine.Database(bytes);
    const version = result.exec('PRAGMA user_version')[0]?.values[0]?.[0];
    if (bytes && version !== 1) { result.close(); throw new Error('version'); }
    result.run('PRAGMA secure_delete=ON; PRAGMA cache_size=-4096; PRAGMA temp_store=MEMORY; PRAGMA max_page_count=8192;');
    result.run('CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, timestamp REAL NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_time ON events(timestamp); CREATE TABLE IF NOT EXISTS spans(id TEXT PRIMARY KEY, timestamp REAL NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS spans_time ON spans(timestamp); PRAGMA user_version=1;');
    return result;
}
function snapshot(): HistorySnapshot {
    if (!db) throw new Error('closed');
    const rows = (table: 'events' | 'spans', cap: number) => {
        const statement = db!.prepare(`SELECT data FROM ${table} WHERE timestamp >= ? ORDER BY timestamp DESC, id DESC LIMIT ?`);
        const data: unknown[] = [];
        try { statement.bind([Date.now() - days * 86400000, cap]); while (statement.step()) { const text = statement.getAsObject().data; if (typeof text !== 'string' || text.length > 4096) throw new Error('record'); data.push(JSON.parse(text)); } }
        finally { statement.free(); }
        return data;
    };
    return safeSnapshot({ events: rows('events', limit), spans: rows('spans', 2000) }, days * 86400000, limit);
}
function replace(target: Database, value: HistorySnapshot): void {
    target.run('BEGIN IMMEDIATE');
    try {
        for (const table of ['events', 'spans'] as const) {
            const existing = new Map<string, string>();
            const read = target.prepare('SELECT id,data FROM ' + table);
            try { while (read.step()) { const row = read.getAsObject(); existing.set(String(row.id), String(row.data)); } } finally { read.free(); }
            const wanted = new Set(value[table].map(record => record.id));
            const remove = target.prepare('DELETE FROM ' + table + ' WHERE id=?');
            try { for (const id of existing.keys()) if (!wanted.has(id)) { remove.bind([id]); remove.step(); } } finally { remove.free(); }
            const statement = target.prepare(`INSERT OR REPLACE INTO ${table}(id,timestamp,data) VALUES(?,?,?)`);
            try { for (const record of value[table]) { const text = JSON.stringify(record); if (existing.get(record.id) === text) continue; statement.bind([record.id, 'timestamp' in record ? record.timestamp : record.end, text]); statement.step(); } }
            finally { statement.free(); }
        }
        target.run('COMMIT');
    } catch (error) { target.run('ROLLBACK'); throw error; }
}
async function flush(): Promise<void> {
    if (!directory || !db) return;
    const bytes = db.export(); if (bytes.length > MAX_FILE) throw new Error('size');
    const path = join(directory, 'history.sqlite');
    const previous = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
    if (previous && (!previous.isFile() || previous.isSymbolicLink())) throw new Error('unsafe');
    const temp = join(directory, '.history-' + randomBytes(12).toString('hex') + '.tmp');
    try { const file = await open(temp, 'wx', 0o600); try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); } await rename(temp, path); }
    finally { await rm(temp, { force: true }); }
}
async function close(remove = false): Promise<void> {
    if (remove && directory) await rm(join(directory, 'history.sqlite'), { force: true });
    try {
        db?.close(); db = undefined;
    } finally {
        if (directory && lockText) {
            const current = await privateRead(join(directory, '.history.lock'), 512);
            if (current && Buffer.from(current).toString('utf8') === lockText) await rm(join(directory, '.history.lock'));
        }
        directory = undefined; lockText = undefined;
    }
}
async function run(operation: string, value: Record<string, unknown>): Promise<unknown> {
    if (operation === 'purge') {
        if (typeof value.directory !== 'string') throw new Error('options');
        const dir = value.directory; const stat = await lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe');
        const lock = await open(join(dir, '.history.lock'), 'wx', 0o600);
        directory = dir; lockText = randomBytes(24).toString('hex');
        try { await lock.writeFile(lockText); } finally { await lock.close(); }
        await close(true); return;
    }
    if (!engine) engine = await initSqlJs({ wasmBinary: await readFile(workerData.wasmPath), useOldExtensionFunctions: false });
    if (operation === 'open') {
        days = Number(value.days); limit = Number(value.limit);
        if (![1, 7, 30].includes(days) || !Number.isInteger(limit) || limit < 1000 || limit > 20000 || typeof value.directory !== 'string') throw new Error('options');
        const dir = value.directory; await mkdir(dir, { recursive: true, mode: 0o700 });
        const stat = await lstat(dir); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe');
        const token = randomBytes(24).toString('hex'); const lock = await open(join(dir, '.history.lock'), 'wx', 0o600);
        directory = dir; lockText = token; try { await lock.writeFile(token); } finally { await lock.close(); }
        try { db = create(await privateRead(join(dir, 'history.sqlite'), MAX_FILE)); const data = snapshot(); replace(db, data); await flush(); return data; }
        catch (error) { await close(); throw error; }
    }
    if (operation === 'replace') { if (!db) throw new Error('closed'); replace(db, safeSnapshot(value.snapshot, days * 86400000, limit)); await flush(); return; }
    if (operation === 'configure') { days = Number(value.days); limit = Number(value.limit); if (![1, 7, 30].includes(days) || !Number.isInteger(limit) || limit < 1000 || limit > 20000) throw new Error('options'); const data = snapshot(); replace(db!, data); await flush(); return data; }
    if (operation === 'close') { await close(value.remove === true); return; }
    if (operation === 'export') {
        const exportDb = create(); try { replace(exportDb, safeSnapshot(value.snapshot, 30 * 86400000, 20000)); return exportDb.export(); } finally { exportDb.close(); }
    }
    throw new Error('operation');
}
let queue = Promise.resolve();
parentPort!.on('message', (message: { id: number; operation: string; value: Record<string, unknown> }) => {
    queue = queue.then(async () => {
        try { parentPort!.postMessage({ id: message.id, result: await run(message.operation, message.value) }); }
        catch (error) { parentPort!.postMessage({ id: message.id, error: (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'locked' : (error as Error).message === 'version' ? 'version' : 'storage' }); }
    });
});
