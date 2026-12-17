// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { ActivityEvent, count, duration, Identity, label, object } from '../model';
import { safeSnapshot } from '../history-data';
import { observeTargets, ObservationOptions } from './codex-targets';
import { AgentAdapter } from './types';

export interface CursorObservation extends ObservationOptions { files?: boolean; }
export const cursorHookEvents = ['sessionStart', 'postToolUse', 'postToolUseFailure', 'preCompact'] as const;

/** Cursor desktop hook schemas. Never infer billed tokens, requests or approvals from tool events. */
export function observeCursor(payload: unknown, identify: Identity, now = Date.now(), options: CursorObservation = {}): ActivityEvent[] {
    const raw = object(payload);
    if (!raw || !cursorHookEvents.includes(raw.hook_event_name as typeof cursorHookEvents[number])) return [];
    const hook = String(raw.hook_event_name);
    const conversation = raw.conversation_id ?? raw.session_id;
    const session = typeof conversation === 'string' && conversation.length > 0 && conversation.length <= 256 ? identify(conversation) : undefined;
    const call = typeof raw.tool_use_id === 'string' && raw.tool_use_id.length <= 256 ? raw.tool_use_id : undefined;
    const generation = typeof raw.generation_id === 'string' && raw.generation_id.length <= 256 ? raw.generation_id : undefined;
    const base = { adapter: 'cursor', timestamp: now, session, model: label(raw.model_id ?? raw.model) };
    const id = identify(JSON.stringify([hook, session, generation, call ?? now]));
    if (hook === 'sessionStart') return [{ ...base, id: identify('session:' + (session ?? id)), kind: 'session', outcome: 'unknown' }];
    if (hook === 'preCompact') return [{ ...base, id, kind: 'compaction', outcome: 'unknown', compactionCount: 1,
        compactionType: raw.trigger === 'auto' || raw.trigger === 'manual' ? raw.trigger : undefined, preTokens: count(raw.context_tokens) }];
    const tool = label(raw.tool_name);
    if (!tool) return [];
    const result: ActivityEvent[] = [{ ...base, id, kind: 'tool', tool, outcome: hook === 'postToolUse' ? 'success' : 'error', durationMs: duration(raw.duration) }];
    if (options.files && hook === 'postToolUse') {
        // Inspect explicit structured arguments only. Shell commands, transcripts and outputs stay opaque.
        const targets = observeTargets({ hook_event_name: 'PostToolUse', tool_name: tool, tool_use_id: call,
            session_id: conversation, tool_input: raw.tool_input, cwd: raw.cwd }, identify, now, options);
        result.push(...targets.map(event => ({ ...event, adapter: 'cursor' })));
    }
    return result.slice(0, 100);
}

export class CursorAdapter implements AgentAdapter {
    readonly id = 'cursor';
    readonly title = 'Cursor';
    private observation: CursorObservation = {};
    setObservation(options: CursorObservation): void { this.observation = { files: options.files === true, fileNames: options.files === true && options.fileNames === true, domains: options.files === true && options.domains === true }; }
    decodeLogs(): ActivityEvent[] { return []; }
    decodeHookRecords(payload: unknown): ActivityEvent[] {
        const records = object(payload)?.events;
        if (!Array.isArray(records) || records.length > 100) throw new Error('Invalid hook envelope.');
        const snapshot = safeSnapshot({ events: records, spans: [] }, 86400000, 100);
        const result: ActivityEvent[] = [];
        for (const event of snapshot.events) {
            if (event.adapter !== this.id || !['tool', 'session', 'compaction', 'file', 'web'].includes(event.kind)) continue;
            const base: ActivityEvent = { id: event.id, adapter: this.id, kind: event.kind, timestamp: event.timestamp,
                session: event.session, model: event.model, tool: event.tool, outcome: event.outcome };
            if (event.kind === 'tool') {
                if (!event.tool) continue;
                result.push({ ...base, durationMs: event.durationMs });
            } else if (event.kind === 'session') result.push(base);
            else if (event.kind === 'compaction') result.push({ ...base, outcome: 'unknown', compactionCount: 1, compactionType: event.compactionType, preTokens: event.preTokens });
            else if (this.observation.files && event.kind === 'file') result.push({ ...base, outcome: 'unknown', fileCategory: event.fileCategory,
                operation: event.operation, fileType: event.fileType, targetType: event.targetType, filePath: this.observation.fileNames ? event.filePath : undefined });
            else if (this.observation.files && this.observation.domains && event.kind === 'web' && event.domain) result.push({ ...base, outcome: 'unknown', domain: event.domain });
        }
        return result;
    }
}
