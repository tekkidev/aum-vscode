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
export function sumCounts(values: number[]): number | undefined {
    if (!values.length) return;
    const total = values.reduce((a, b) => a + b, 0);
    return Number.isSafeInteger(total) ? total : undefined;
}
function cacheReadSummary(events: readonly ActivityEvent[]) {
    const reads = events.filter(e => e.inputTokens !== undefined && e.cachedTokens !== undefined && e.cachedTokens <= e.inputTokens);
    const input = sumCounts(reads.map(e => e.inputTokens!)), cached = sumCounts(reads.map(e => e.cachedTokens!));
    return { cacheSamples: reads.length, cacheInputTokens: input, cacheReadTokens: cached,
        cacheRatio: input !== undefined && input > 0 && cached !== undefined ? 100 * cached / input : undefined };
}
function modelSummary(events: readonly ActivityEvent[]) {
    const complete = events.filter(e => e.inputTokens !== undefined && e.outputTokens !== undefined);
    const input = events.filter(e => e.inputTokens !== undefined);
    const writes = input.filter(e => e.cacheWriteTokens !== undefined && e.cacheWriteTokens! + (e.cachedTokens ?? 0) <= e.inputTokens!);
    const cache = cacheReadSummary(events);
    const reasoning = events.filter(e => e.reasoningTokens !== undefined && (e.outputTokens === undefined || e.reasoningTokens! <= e.outputTokens));
    const paired = reasoning.filter(e => e.outputTokens !== undefined);
    const reasoningOutput = sumCounts(paired.map(e => e.outputTokens!));
    const reasoningPart = sumCounts(paired.map(e => e.reasoningTokens!));
    const costs = events.filter(e => e.costUsdMicros !== undefined);
    return { responses: events.length, measuredResponses: complete.length, inputTokens: sumCounts(complete.map(e => e.inputTokens!)), outputTokens: sumCounts(complete.map(e => e.outputTokens!)), reasoningTokens: sumCounts(reasoning.map(e => e.reasoningTokens!)), reasoningSamples: reasoning.length,
        reasoningShare: reasoningOutput !== undefined && reasoningOutput > 0 && reasoningPart !== undefined ? 100 * reasoningPart / reasoningOutput : undefined,
        reasoningShareSamples: paired.length, firstToken: distribution(events.filter(e => e.firstTokenMs !== undefined).map(e => e.firstTokenMs!)), input: distribution(input.map(e => e.inputTokens!)),
        ...cache,
        cacheWriteTokens: sumCounts(writes.map(e => e.cacheWriteTokens!)),
        cacheWriteSamples: writes.length, costSamples: costs.length,
        costUsdMicros: sumCounts(costs.map(e => e.costUsdMicros!)) };
}

/** Weighted cache-read percentages in at most 24 intervals, with explicit gaps. */
function cacheTimeline(events: readonly ActivityEvent[]) {
    const measured = events.filter(e => e.inputTokens !== undefined && e.cachedTokens !== undefined && e.cachedTokens <= e.inputTokens);
    if (!measured.length) return { start: undefined, end: undefined, series: [] };
    const first = measured.reduce((min, e) => Math.min(min, e.timestamp), Infinity);
    const last = measured.reduce((max, e) => Math.max(max, e.timestamp), -Infinity);
    const step = Math.max(60000, Math.ceil((last - first + 1) / 23 / 60000) * 60000);
    const start = Math.floor(first / step) * step;
    const length = Math.floor((last - start) / step) + 1;
    const groups = new Map<string, ActivityEvent[][]>();
    for (const event of measured) {
        const buckets = groups.get(event.adapter) ?? Array.from({ length }, () => [] as ActivityEvent[]);
        buckets[Math.floor((event.timestamp - start) / step)]!.push(event);
        groups.set(event.adapter, buckets);
    }
    return { start, end: start + length * step, series: [...groups].map(([adapter, buckets]) => ({ adapter,
        points: buckets.map((bucket, index) => {
            const summary = cacheReadSummary(bucket);
            return { timestamp: start + index * step, end: start + (index + 1) * step, ratio: summary.cacheRatio,
                samples: summary.cacheSamples, inputTokens: summary.cacheInputTokens, cachedTokens: summary.cacheReadTokens };
        }) })) };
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
                inputBytes: sumCounts(inputs.map(e => e.toolInputBytes!)),
                outputBytes: sumCounts(outputs.map(e => e.toolOutputBytes!)) };
        }),
        requestLatency: distribution(requestDurations.filter(e => e.durationMs !== undefined).map(e => e.durationMs!)),
        toolLatency: distribution(events.filter(e => e.kind === 'tool' && e.durationMs !== undefined).map(e => e.durationMs!)),
        cacheTimeline: cacheTimeline(models),
        compactionOutcomes: (['success', 'error', 'unknown'] as const).map(outcome => ({ outcome, count: sumCounts([0, ...reported.filter(e => e.outcome === outcome).map(e => e.compactionCount!)]) })),
        compactionCount: sumCounts(reported.map(e => e.compactionCount!)),
        compactions: compactions.filter(e => (e.compactionCount ?? 0) > 0).sort((a, b) => b.timestamp - a.timestamp).slice(0, 50).map(event => {
            // Counter reports are intervals. Only individual events can be paired with session responses.
            const matching = event.session && (event.compactionType === 'auto' || event.compactionType === 'manual') ? sessions.get(JSON.stringify([event.adapter, event.session])) ?? [] : [];
            const before = matching.filter(e => e.timestamp < event.timestamp).at(-1), after = matching.find(e => e.timestamp > event.timestamp);
            return { event, cacheBefore: before ? 100 * before.cachedTokens! / before.inputTokens! : undefined, cacheAfter: after ? 100 * after.cachedTokens! / after.inputTokens! : undefined };
        }),
        inputs: models.filter(e => e.inputTokens !== undefined).sort((a, b) => a.timestamp - b.timestamp).slice(-120),
    };
}
