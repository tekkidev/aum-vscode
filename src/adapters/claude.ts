// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { ActivityEvent, costMicros, count, duration, Identity, label, object } from '../model';
import { AgentAdapter } from './types';
import { logRecords, timestamp } from './otlp';

/** Claude Code log events only; content, identities, arguments and errors are discarded. */
export class ClaudeAdapter implements AgentAdapter {
    readonly id = 'claude';
    readonly title = 'Claude Code';
    decodeLogs(payload: unknown, identify: Identity): ActivityEvent[] {
        const result: ActivityEvent[] = [];
        for (const { record, attrs, scope } of logRecords(payload)) {
            const names = [record.eventName, object(record.body)?.stringValue, attrs.get('event.name')];
            const full = names.find((name): name is string => typeof name === 'string' && name.startsWith('claude_code.'));
            const trustedSource = full || scope === 'com.anthropic.claude_code' || ['claude-code', 'claude-code-desktop'].includes(String(attrs.get('service.name')));
            if (!trustedSource) continue;
            const name = full?.slice('claude_code.'.length) ?? attrs.get('event.name');
            if (!['api_request', 'api_error', 'tool_result', 'tool_decision', 'compaction'].includes(String(name))) continue;
            const time = timestamp(record.timeUnixNano) ?? timestamp(record.observedTimeUnixNano);
            if (!time) continue;
            const kind = name === 'tool_result' ? 'tool' : name === 'tool_decision' ? 'decision' : name === 'compaction' ? 'compaction' : 'api';
            const success = attrs.get('success');
            const outcome = kind === 'api' ? name === 'api_error' ? 'error' : 'success' : success === true || success === 'true' ? 'success' : success === false || success === 'false' ? 'error' : 'unknown';
            const base: ActivityEvent = { id: identify(this.id + ':' + kind + ':' + JSON.stringify(record)), adapter: this.id, kind, timestamp: time, outcome };
            const session = attrs.get('session.id');
            if (typeof session === 'string' && session.length <= 256) base.session = identify(this.id + ':' + session);
            base.tool = label(attrs.get('tool_name')); base.model = label(attrs.get('model'));
            base.durationMs = duration(attrs.get('duration_ms'));
            if (kind === 'tool') {
                base.toolInputBytes = count(attrs.get('tool_input_size_bytes'));
                base.toolOutputBytes = count(attrs.get('tool_result_size_bytes'));
            }
            if (kind === 'compaction') {
                base.compactionCount = 1;
                base.preTokens = count(attrs.get('pre_tokens')); base.postTokens = count(attrs.get('post_tokens'));
                const trigger = attrs.get('trigger'); if (trigger === 'auto' || trigger === 'manual') base.compactionType = trigger;
            }
            if (kind === 'api') {
                const status = count(attrs.get('status_code'));
                if (status !== undefined && status >= 100 && status <= 599) base.httpStatus = status;
                const attempts = count(attrs.get('attempt'));
                if (attempts !== undefined && attempts <= 1000) base.attempt = attempts;
            }
            if (kind === 'decision') {
                base.decision = attrs.get('decision') === 'accept' ? 'approved' : attrs.get('decision') === 'reject' ? 'denied' : 'unknown';
            }
            result.push(base);
            if (name === 'api_request') {
                // Claude excludes cache reads/writes from input_tokens. Keep missing components unknown.
                const input = count(attrs.get('input_tokens')), read = count(attrs.get('cache_read_tokens')), write = count(attrs.get('cache_creation_tokens'));
                const total = input !== undefined && read !== undefined && write !== undefined ? count(input + read + write) : undefined;
                result.push({ ...base, id: identify(this.id + ':model:' + JSON.stringify(record)), kind: 'model',
                    inputTokens: total, outputTokens: count(attrs.get('output_tokens')), cachedTokens: total === undefined ? undefined : read,
                    cacheWriteTokens: total === undefined ? undefined : write, costUsdMicros: costMicros(attrs.get('cost_usd_micros'), attrs.get('cost_usd')) });
            }
        }
        return result;
    }
    decodeHookRecords(_payload: unknown): ActivityEvent[] { throw new Error('Target hooks are not supported by this adapter.'); }
}
