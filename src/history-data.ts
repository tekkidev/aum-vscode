// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { isProvider } from './providers';
import { ActivityEvent, count, duration, label, object } from './model';
import { AgentSpan } from './adapters/copilot';
import { domainName, targetPath } from './adapters/codex-targets';
export interface HistorySnapshot { events: ActivityEvent[]; spans: AgentSpan[]; }
const outcomes = ['success', 'error', 'unknown'];
const opaque = (value: unknown): value is string => typeof value === 'string' && /^(?:copilot:)?[a-f0-9]{24}$/.test(value);
/** Persistence and exports use an allowlist independent of transport payloads. */
export function safeSnapshot(value: unknown, retentionMs: number, limit: number, now = Date.now()): HistorySnapshot {
    const data = object(value); const events: ActivityEvent[] = []; const spans: AgentSpan[] = [];
    if (!data || !Array.isArray(data.events) || !Array.isArray(data.spans) || data.events.length > 20000 || data.spans.length > 2000) throw new Error('Invalid history snapshot.');
    const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= now - retentionMs && value <= now + 60000;
    for (const raw of data.events) {
        const v = object(raw);
        if (!v || !opaque(v.id) || !isProvider(v.adapter) || !['session', 'api', 'model', 'tool', 'decision', 'file', 'web', 'compaction'].includes(String(v.kind)) || !outcomes.includes(String(v.outcome)) || !validTime(v.timestamp)) continue;
        const e: ActivityEvent = { id: v.id, adapter: String(v.adapter), kind: v.kind as ActivityEvent['kind'], outcome: v.outcome as ActivityEvent['outcome'], timestamp: v.timestamp };
        if (opaque(v.session)) e.session = v.session;
        for (const key of ['tool', 'model'] as const) { const name = label(v[key]); if (name) e[key] = name; }
        for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'costUsdMicros', 'toolInputBytes', 'toolOutputBytes', 'preTokens', 'postTokens', 'compactionCount', 'attempt'] as const) { const n = count(v[key]); if (n !== undefined) e[key] = n; }
        if (e.kind === 'model') {
            const reasoning = count(v.reasoningTokens);
            if (reasoning !== undefined && (e.outputTokens === undefined || reasoning <= e.outputTokens)) e.reasoningTokens = reasoning;
            const firstToken = duration(v.firstTokenMs);
            const totalDuration = duration(v.durationMs);
            if (firstToken !== undefined && (totalDuration === undefined || firstToken <= totalDuration)) e.firstTokenMs = firstToken;
        }
        if (e.cachedTokens !== undefined && (e.inputTokens === undefined || e.cachedTokens > e.inputTokens)) delete e.cachedTokens;
        if (e.cacheWriteTokens !== undefined && (e.inputTokens === undefined || e.cacheWriteTokens + (e.cachedTokens ?? 0) > e.inputTokens)) { delete e.cacheWriteTokens; delete e.cachedTokens; }
        if (e.compactionCount !== undefined && e.compactionCount > 1000000) delete e.compactionCount;
        if (['auto', 'manual', 'local', 'remote'].includes(String(v.compactionType))) e.compactionType = v.compactionType as ActivityEvent['compactionType'];
        const ms = duration(v.durationMs); if (ms !== undefined) e.durationMs = ms;
        const status = count(v.httpStatus); if (status !== undefined && status >= 100 && status <= 599) e.httpStatus = status;
        if (['approved', 'denied', 'unknown'].includes(String(v.decision))) e.decision = v.decision as ActivityEvent['decision'];
        if (['sensitive-pattern', 'other'].includes(String(v.fileCategory))) e.fileCategory = v.fileCategory as ActivityEvent['fileCategory'];
        if (['read', 'write', 'unknown'].includes(String(v.operation))) e.operation = v.operation as ActivityEvent['operation'];
        if (['documentation', 'source', 'other'].includes(String(v.fileType))) e.fileType = v.fileType as ActivityEvent['fileType'];
        if (['file', 'directory'].includes(String(v.targetType))) e.targetType = v.targetType as ActivityEvent['targetType'];
        const path = e.kind === 'file' ? targetPath(v.filePath) : undefined; if (path) e.filePath = path;
        const domain = domainName(v.domain); if (domain) e.domain = domain;
        events.push(e);
    }
    for (const raw of data.spans) {
        const v = object(raw);
        if (!v || !opaque(v.id) || !opaque(v.trace) || typeof v.start !== 'number' || !Number.isFinite(v.start) || !validTime(v.end) || v.start < 0 || v.start > v.end || v.end - v.start > 86400000 || !outcomes.includes(String(v.outcome)) || typeof v.name !== 'string' || !/^(invoke_agent|chat|execute_tool|execute_hook)( [a-zA-Z0-9_.:-]{1,160})?$/.test(v.name)) continue;
        const s: AgentSpan = { id: v.id, trace: v.trace, service: 'editor-assistant', name: v.name, start: v.start, end: v.end, outcome: v.outcome as AgentSpan['outcome'], kind: Math.min(count(v.kind) ?? 0, 5) };
        if (opaque(v.parent)) s.parent = v.parent;
        spans.push(s);
    }
    const latest = <T extends { id: string }>(items: T[], time: (v: T) => number, max: number) => [...new Map(items.map(v => [v.id, v])).values()].sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id)).slice(-max);
    return { events: latest(events, e => e.timestamp, limit), spans: latest(spans, s => s.end, 2000) };
}
export function exportText(snapshot: HistorySnapshot, format: 'json' | 'csv'): string {
    if (format === 'json') return JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(), ...snapshot }, null, 2) + '\n';
    const columns = ['recordType', 'id', 'adapter', 'kind', 'timestamp', 'session', 'tool', 'model', 'outcome', 'durationMs', 'inputTokens', 'outputTokens', 'cachedTokens', 'decision', 'fileCategory', 'operation', 'filePath', 'fileType', 'targetType', 'domain', 'httpStatus', 'attempt', 'trace', 'parent', 'name', 'start', 'end', 'cacheWriteTokens', 'costUsdMicros', 'toolInputBytes', 'toolOutputBytes', 'preTokens', 'postTokens', 'compactionCount', 'compactionType', 'reasoningTokens', 'firstTokenMs'];
    const cell = (value: unknown): string => { let text = value === undefined ? '' : String(value); if (/^\s*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text; return '"' + text.replace(/"/g, '""') + '"'; };
    const records = [...snapshot.events.map(e => ({ recordType: 'event', ...e })), ...snapshot.spans.map(s => ({ recordType: 'span', adapter: 'copilot', ...s }))];
    return [columns.map(cell).join(','), ...records.map(record => columns.map(key => cell((record as unknown as Record<string, unknown>)[key])).join(','))].join('\r\n') + '\r\n';
}
