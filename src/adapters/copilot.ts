// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { ActivityEvent, count, duration, Identity, label, object } from '../model';
import { CompactionMetrics } from './compaction-metrics';

export interface AgentSpan {
    id: string; trace: string; parent?: string; service: string; name: string;
    start: number; end: number; outcome: ActivityEvent['outcome']; kind: number;
}
function time(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.floor(value))) return value;
    if (Array.isArray(value) && value.length === 2 && value.every(Number.isSafeInteger) && value[0] >= 0 && value[1] >= 0 && value[1] < 1e9) {
        const result = value[0] * 1000 + value[1] / 1e6; return Number.isSafeInteger(Math.floor(result)) ? result : undefined;
    }
    if (typeof value === 'string' && /^\d{1,20}$/.test(value)) { return Number(BigInt(value) / 1000n) / 1000; }
    return undefined;
}
function hex(value: unknown, length: number): string | undefined {
    return typeof value === 'string' && new RegExp(`^[a-fA-F0-9]{${length}}$`).test(value) && !/^0+$/.test(value) ? value.toLowerCase() : undefined;
}
/** Decodes completed file-exporter spans; aggregate agent tokens are never added to per-call tokens. */
export class CopilotAdapter {
    private readonly compactions = new CompactionMetrics('copilot', 'copilot_chat.agent.summarization.count');
    resetMetrics(): void { this.compactions.reset(); }
    private retentionMs = 86400000;
    configure(retentionMs: number): void { this.retentionMs = retentionMs; this.prune(Date.now()); }
    restore(spans: readonly AgentSpan[]): void {
        const combined = new Map(spans.map(span => [span.id, { ...span }]));
        for (const [id, span] of this.spans) combined.set(id, span);
        this.spans.clear(); for (const span of [...combined.values()].sort((a, b) => a.end - b.end || a.id.localeCompare(b.id))) this.spans.set(span.id, span);
        this.prune(Date.now());
    }
    private readonly spans = new Map<string, AgentSpan>();
    decode(value: unknown, identify: Identity, now = Date.now()): ActivityEvent[] {
        const raw = object(value); if (!raw) { return []; }
        if (raw.scopeMetrics !== undefined) return this.compactions.decode(raw, identify, true, now);
        const attrs = object(raw.attributes); if (!attrs) { return []; }
        const operation = attrs['gen_ai.operation.name'];
        if (!['invoke_agent', 'chat', 'execute_tool', 'execute_hook'].includes(String(operation))) { return []; }
        const context = object(raw._spanContext) ?? object(raw.spanContext) ?? raw;
        const trace = hex(context.traceId, 32); const id = hex(context.spanId, 16);
        const start = time(raw.startTime ?? raw.startTimeUnixNano); const end = time(raw.endTime ?? raw.endTimeUnixNano);
        if (!trace || !id || start === undefined || end === undefined || end < start || end - start > 86400000 ||
            end < now - this.retentionMs || end > now + 60000) { return []; }
        const safeId = identify(trace + ':' + id); if (this.spans.has(safeId)) { return []; }
        const status = object(raw.status)?.code;
        const outcome: ActivityEvent['outcome'] = status === 2 || typeof attrs['error.type'] === 'string' && attrs['error.type'] !== '' ? 'error' : status === 1 ? 'success' : 'unknown';
        const parent = hex(object(raw.parentSpanContext)?.spanId ?? raw.parentSpanId, 16);
        const tool = label(attrs['gen_ai.tool.name']); const model = label(attrs['gen_ai.response.model']) ?? label(attrs['gen_ai.request.model']);
        const span: AgentSpan = { id: safeId, trace: identify(trace), parent: parent ? identify(trace + ':' + parent) : undefined,
            service: 'editor-assistant', name: String(operation) + (operation === 'execute_tool' && tool ? ' ' + tool : operation === 'chat' && model ? ' ' + model : ''),
            start, end, outcome, kind: count(raw.kind) ?? 0 };
        this.spans.set(safeId, span); this.prune(now);
        const session = attrs['gen_ai.conversation.id'];
        const base = { id: 'copilot:' + safeId, adapter: 'copilot', timestamp: end, outcome,
            session: typeof session === 'string' && session.length <= 256 ? identify(session) : undefined };
        if (operation === 'execute_tool') { return [{ ...base, kind: 'tool', tool, durationMs: duration(end - start) }]; }
        if (operation === 'chat') {
            const inputTokens = count(attrs['gen_ai.usage.input_tokens']); const outputTokens = count(attrs['gen_ai.usage.output_tokens']);
            const cached = count(attrs['gen_ai.usage.cache_read.input_tokens']);
            const written = count(attrs['gen_ai.usage.cache_creation.input_tokens']);
            const valid = inputTokens !== undefined && (cached ?? 0) + (written ?? 0) <= inputTokens;
            const reasoning = count(attrs['gen_ai.usage.reasoning.output_tokens'] ?? attrs['gen_ai.usage.reasoning_tokens']);
            const firstTokenMs = duration(attrs['copilot_chat.time_to_first_token']);
            return [{ ...base, kind: 'model', model, inputTokens, outputTokens,
                reasoningTokens: reasoning !== undefined && (outputTokens === undefined || reasoning <= outputTokens) ? reasoning : undefined,
                firstTokenMs: firstTokenMs !== undefined && firstTokenMs <= end - start ? firstTokenMs : undefined, durationMs: duration(end - start),
                cachedTokens: valid ? cached : undefined, cacheWriteTokens: valid ? written : undefined }];
        }
        if (operation === 'invoke_agent') { return [{ ...base, kind: 'session', model }]; }
        return [];
    }
    snapshot(now = Date.now()): AgentSpan[] { this.prune(now); return [...this.spans.values()].map(span => ({ ...span })); }
    clear(): void { this.spans.clear(); this.compactions.reset(); }
    private prune(now: number): void {
        for (const [key, span] of this.spans) if (span.end < now - this.retentionMs) this.spans.delete(key);
        while (this.spans.size > 2000) this.spans.delete(this.spans.keys().next().value!);
    }
}
