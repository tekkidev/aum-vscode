// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { ActivityEvent, count, duration, Identity, label, object } from '../model';
import { AgentAdapter } from './types';
import { logRecords, timestamp } from './otlp';
import { CompactionMetrics } from './compaction-metrics';
import { domainName, legacyRelativeTarget, ObservationOptions, targetPath } from './codex-targets';
export { observeTargets, observeTargets as observeFiles } from './codex-targets';
const first = (values: Map<string, unknown>, ...keys: string[]): unknown => keys.map(key => values.get(key)).find(value => value !== undefined);

const events = new Map<string, ActivityEvent['kind']>([
    ['codex.conversation_starts', 'session'], ['codex.api_request', 'api'],
    ['codex.tool_result', 'tool'], ['codex.tool_decision', 'decision'],
    ['codex.sse_event', 'model'], ['codex.websocket_event', 'model'],
]);

export class CodexAdapter implements AgentAdapter {
    private readonly compactions = new CompactionMetrics('codex', 'codex.task.compact');
    resetMetrics(): void { this.compactions.reset(); }
    decodeMetrics(payload: unknown, identify: Identity): ActivityEvent[] { return this.compactions.decode(payload, identify); }
    private observation: ObservationOptions = {};
    setObservation(options: ObservationOptions): void { this.observation = { fileNames: options.fileNames === true, domains: options.domains === true, relativeNamesOnly: options.relativeNamesOnly === true }; }
    readonly id = 'codex';
    readonly title = 'OpenAI Codex';
    decodeLogs(payload: unknown, identify: Identity): ActivityEvent[] {
        const result: ActivityEvent[] = [];
        for (const { record, attrs } of logRecords(payload)) {
            // Codex identifies events in an attribute; OTLP eventName can be a tracing source location.
            const name = attrs.get('event.name') ?? record.eventName;
            const kind = typeof name === 'string' ? events.get(name) : undefined;
            if (!kind) { continue; }
            if (kind === 'model' && first(attrs, 'kind', 'event.kind') !== 'response.completed') { continue; }
            const time = timestamp(record.timeUnixNano) ?? timestamp(record.observedTimeUnixNano);
            if (!time) { continue; }
            const session = first(attrs, 'conversation.id', 'conversation_id', 'session.id');
            const success = attrs.get('success');
            const event: ActivityEvent = {
                id: identify(JSON.stringify(record)), adapter: this.id, kind, timestamp: time,
                outcome: success === true || success === 'true' ? 'success' : success === false || success === 'false' ? 'error' : 'unknown',
            };
            if (typeof session === 'string' && session.length <= 256) { event.session = identify(session); }
            event.tool = label(first(attrs, 'tool_name', 'tool'));
            event.model = label(attrs.get('model'));
            event.durationMs = duration(first(attrs, 'duration_ms', 'duration.milliseconds'));
            if (kind === 'api') {
                const status = count(first(attrs, 'status', 'http.status_code'));
                if (status !== undefined && status >= 100 && status <= 599) { event.httpStatus = status; }
                const attempt = count(attrs.get('attempt'));
                if (attempt !== undefined && attempt <= 1000) { event.attempt = attempt; }
            }
            if (kind === 'model') {
                event.inputTokens = count(first(attrs, 'input_token_count', 'input_tokens'));
                event.outputTokens = count(first(attrs, 'output_token_count', 'output_tokens'));
                event.cachedTokens = count(first(attrs, 'cached_token_count', 'cached_input_token_count', 'cached_input_tokens'));
                if (event.inputTokens !== undefined && event.cachedTokens !== undefined && event.cachedTokens > event.inputTokens) {
                    event.cachedTokens = undefined;
                }
            }
            if (kind === 'decision') {
                const decision = first(attrs, 'decision', 'approval_decision');
                event.decision = typeof decision === 'string' && /^(approved|approved_for_session|approved_with_amendment)$/.test(decision) ? 'approved' :
                    decision === 'denied' || decision === 'abort' ? 'denied' : 'unknown';
            }
            result.push(event);
        }
        return result;
    }
    decodeHookRecords(payload: unknown): ActivityEvent[] {
        const records = object(payload)?.events;
        if (!Array.isArray(records) || records.length > 100) { throw new Error('Invalid hook envelope.'); }
        const result: ActivityEvent[] = [];
        for (const value of records) {
            const raw = object(value);
            if (raw?.adapter !== this.id || !['file', 'web'].includes(String(raw.kind)) || typeof raw.id !== 'string' || !/^[a-f0-9]{24}$/.test(raw.id) ||
                typeof raw.timestamp !== 'number' || !Number.isSafeInteger(raw.timestamp)) { throw new Error('Invalid target observation.'); }
            const event: ActivityEvent = { id: raw.id, adapter: this.id, kind: raw.kind as 'file' | 'web', timestamp: raw.timestamp,
                outcome: 'unknown', tool: label(raw.tool) };
            if (typeof raw.session === 'string' && /^[a-f0-9]{24}$/.test(raw.session)) { event.session = raw.session; }
            if (event.kind === 'file') {
                if (!['sensitive-pattern', 'other'].includes(String(raw.fileCategory)) || !['read', 'write', 'unknown'].includes(String(raw.operation))) {
                    throw new Error('Invalid file observation.');
                }
                event.fileCategory = raw.fileCategory as ActivityEvent['fileCategory'];
                event.operation = raw.operation as ActivityEvent['operation'];
                if (['documentation', 'source', 'other'].includes(String(raw.fileType))) { event.fileType = raw.fileType as ActivityEvent['fileType']; }
                if (raw.targetType === 'file' || raw.targetType === 'directory') { event.targetType = raw.targetType; }
                if (this.observation.fileNames) {
                    event.filePath = this.observation.relativeNamesOnly
                        ? event.fileCategory === 'sensitive-pattern' ? undefined : legacyRelativeTarget(raw.filePath)
                        : targetPath(raw.filePath);
                }
            } else {
                if (!this.observation.domains) { continue; }
                event.domain = domainName(raw.domain);
                if (!event.domain) { throw new Error('Invalid domain observation.'); }
            }
            result.push(event);
        }
        return result;
    }
}
