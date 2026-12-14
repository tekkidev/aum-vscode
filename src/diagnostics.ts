// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import type { ActivityEvent } from './model';

/** Median and nearest-rank P95 use reported samples only, including measured zero. */
function distribution(values: number[]) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    const rank = (p: number) => sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : undefined;
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length ? sorted.length % 2 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2 : undefined;
    return { samples: sorted.length, median, p95: rank(.95), max: sorted.at(-1) };
}
function sum(values: number[]): number | undefined {
    if (!values.length) return;
    const total = values.reduce((a, b) => a + b, 0);
    return Number.isSafeInteger(total) ? total : undefined;
}
function modelSummary(events: readonly ActivityEvent[]) {
    const input = events.filter(e => e.inputTokens !== undefined);
    const reads = input.filter(e => e.cachedTokens !== undefined && e.cachedTokens! <= e.inputTokens!);
    const writes = input.filter(e => e.cacheWriteTokens !== undefined && e.cacheWriteTokens! + (e.cachedTokens ?? 0) <= e.inputTokens!);
    const cacheInput = sum(reads.map(e => e.inputTokens!)), cached = sum(reads.map(e => e.cachedTokens!));
    const costs = events.filter(e => e.costUsdMicros !== undefined);
    return { responses: events.length, input: distribution(input.map(e => e.inputTokens!)),
        cacheSamples: reads.length, cacheReadTokens: cached,
        cacheRatio: cacheInput !== undefined && cacheInput > 0 && cached !== undefined ? 100 * cached / cacheInput : undefined,
        cacheWriteTokens: sum(writes.map(e => e.cacheWriteTokens!)),
        cacheWriteSamples: writes.length, costSamples: costs.length,
        costUsdMicros: sum(costs.map(e => e.costUsdMicros!)) };
}

/** All diagnostics use the same filtered retained events as the main dashboard. */
export function usageDiagnostics(events: readonly ActivityEvent[]) {
    const models = events.filter(e => e.kind === 'model');
    const sessions = new Map<string, ActivityEvent[]>();
    for (const event of models) if (event.session && event.cachedTokens !== undefined && (event.inputTokens ?? 0) > 0) {
        const key = JSON.stringify([event.adapter, event.session]), group = sessions.get(key) ?? [];
        group.push(event); sessions.set(key, group);
    }
    for (const group of sessions.values()) group.sort((a, b) => a.timestamp - b.timestamp);
    const groups = new Map<string, ActivityEvent[]>();
    for (const event of models) {
        const key = JSON.stringify([event.adapter, event.model ?? '']);
        const group = groups.get(key) ?? []; group.push(event); groups.set(key, group);
    }
    const tools = new Map<string, ActivityEvent[]>();
    for (const event of events.filter(e => e.kind === 'tool')) {
        const key = event.tool ?? ''; const group = tools.get(key) ?? []; group.push(event); tools.set(key, group);
    }
    const requestDurations = events.filter(e => e.kind === 'api' || e.kind === 'model' && e.adapter === 'copilot');
    const compactions = events.filter(e => e.kind === 'compaction');
    const reported = compactions.filter(e => e.compactionCount !== undefined);
    return { ...modelSummary(models),
        models: [...groups.values()].map(group => ({ adapter: group[0]!.adapter, model: group[0]!.model, ...modelSummary(group) })),
        tools: [...tools].map(([tool, group]) => {
            const inputs = group.filter(e => e.toolInputBytes !== undefined), outputs = group.filter(e => e.toolOutputBytes !== undefined);
            return { tool, latency: distribution(group.filter(e => e.durationMs !== undefined).map(e => e.durationMs!)),
                inputSamples: inputs.length, outputSamples: outputs.length,
                inputBytes: sum(inputs.map(e => e.toolInputBytes!)),
                outputBytes: sum(outputs.map(e => e.toolOutputBytes!)) };
        }),
        requestLatency: distribution(requestDurations.filter(e => e.durationMs !== undefined).map(e => e.durationMs!)),
        toolLatency: distribution(events.filter(e => e.kind === 'tool' && e.durationMs !== undefined).map(e => e.durationMs!)),
        highestAttempt: events.filter(e => e.kind === 'api' && e.attempt !== undefined).reduce<number | undefined>((max, e) => max === undefined ? e.attempt : Math.max(max, e.attempt!), undefined),
        compactionCount: reported.length ? reported.reduce((sum, e) => sum + e.compactionCount!, 0) : undefined,
        compactions: compactions.filter(e => (e.compactionCount ?? 0) > 0).sort((a, b) => b.timestamp - a.timestamp).slice(0, 50).map(event => {
            // Counter reports are intervals. Only individual events can be paired with session responses.
            const matching = event.session && (event.compactionType === 'auto' || event.compactionType === 'manual') ? sessions.get(JSON.stringify([event.adapter, event.session])) ?? [] : [];
            const before = matching.filter(e => e.timestamp < event.timestamp).at(-1), after = matching.find(e => e.timestamp > event.timestamp);
            return { event, cacheBefore: before ? 100 * before.cachedTokens! / before.inputTokens! : undefined, cacheAfter: after ? 100 * after.cachedTokens! / after.inputTokens! : undefined };
        }),
        inputs: models.filter(e => e.inputTokens !== undefined).sort((a, b) => a.timestamp - b.timestamp).slice(-120),
    };
}
