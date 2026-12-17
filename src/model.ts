// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { createHmac } from 'node:crypto';

export type Outcome = 'success' | 'error' | 'unknown';
export interface ActivityEvent {
    id: string;
    adapter: string;
    kind: 'session' | 'api' | 'model' | 'tool' | 'decision' | 'file' | 'web' | 'compaction';
    timestamp: number;
    session?: string;
    tool?: string;
    model?: string;
    outcome: Outcome;
    durationMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    firstTokenMs?: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
    costUsdMicros?: number;
    toolInputBytes?: number;
    toolOutputBytes?: number;
    preTokens?: number;
    postTokens?: number;
    compactionCount?: number;
    compactionType?: 'auto' | 'manual' | 'local' | 'remote';
    decision?: 'approved' | 'denied' | 'unknown';
    fileCategory?: 'sensitive-pattern' | 'other';
    operation?: 'read' | 'write' | 'unknown';
    filePath?: string;
    fileType?: 'documentation' | 'source' | 'other';
    targetType?: 'file' | 'directory';
    domain?: string;
    httpStatus?: number;
    attempt?: number;
}
export type Identity = (value: string) => string;
export const identity = (key: string): Identity => value => createHmac('sha256', key).update(value).digest('hex').slice(0, 24);
export function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function label(value: unknown): string | undefined {
    return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : undefined;
}
export function count(value: unknown): number | undefined {
    const n = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e12 ? n : undefined;
}
export function duration(value: unknown): number | undefined {
    const n = typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 86400000 ? n : undefined;
}
/** Provider estimates use integer microdollars, including a reported zero. */
export function costMicros(micros: unknown, dollars?: unknown): number | undefined {
    const direct = count(micros);
    if (direct !== undefined) return direct;
    const value = typeof dollars === 'string' && /^\d+(\.\d+)?$/.test(dollars) ? Number(dollars) : dollars;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? count(Math.round(value * 1e6)) : undefined;
}

/** Sanitized metadata only, with bounded retention and best-effort retry deduplication. */
export class ActivityStore {
    private events: ActivityEvent[] = [];
    private readonly seen = new Set<string>();
    constructor(private limit = 5000, private retentionMs = 86400000) {}
    configure(retentionMs: number, limit: number): void { this.retentionMs = retentionMs; this.limit = limit; this.prune(Date.now()); while (this.events.length > limit) this.seen.delete(this.events.shift()!.id); }
    restore(events: readonly ActivityEvent[], now = Date.now()): void {
        const combined = new Map(events.map(event => [event.id, event]));
        for (const event of this.events) combined.set(event.id, event);
        this.events = [...combined.values()].filter(event => event.timestamp >= now - this.retentionMs && event.timestamp <= now + 60000)
            .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id)).slice(-this.limit);
        this.seen.clear(); for (const event of this.events) this.seen.add(event.id);
    }
    add(events: readonly ActivityEvent[], now = Date.now()): number {
        this.prune(now);
        let added = 0;
        for (const event of events) {
            if (event.timestamp < now - this.retentionMs || event.timestamp > now + 60000 || this.seen.has(event.id)) { continue; }
            this.events.push(event); this.seen.add(event.id); added++;
            if (this.events.length > this.limit) { this.seen.delete(this.events.shift()!.id); }
        }
        return added;
    }
    redactTargets(options: { fileNames?: boolean; domains?: boolean }, adapter?: string): void {
        this.events = this.events.filter(event => adapter !== undefined && event.adapter !== adapter || options.domains === true || event.kind !== 'web').map(event => {
            if (adapter !== undefined && event.adapter !== adapter || options.fileNames === true || event.filePath === undefined) { return event; }
            const { filePath: _path, ...safe } = event; return safe;
        });
        this.seen.clear(); for (const event of this.events) { this.seen.add(event.id); }
    }
    clear(): void { this.events = []; this.seen.clear(); }
    snapshot(now = Date.now()): ActivityEvent[] { this.prune(now); return this.events.map(event => ({ ...event })); }
    private prune(now: number): void {
        this.events = this.events.filter(event => {
            if (event.timestamp >= now - this.retentionMs) { return true; }
            this.seen.delete(event.id); return false;
        });
    }
}
