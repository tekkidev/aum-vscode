// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import type { ActivityEvent } from './model';
import { providerIds, Source } from './providers';
import { sumCounts } from './diagnostics';
export { providerIds } from './providers';
export { tableRowLimit } from './table-limits';
export { usageDiagnostics } from './diagnostics';
export { sessionOverview, collectionActivity, outcomeCounts, outcomeSegments, filterObservations } from './activity-overview';

export interface ActivityBucket {
    timestamp: number;
    calls: number;
    input: number | undefined;
    output: number | undefined;
    measured: number;
    incomplete: number;
}
/** Event-time minute buckets. Missing token measurements remain distinct from measured zero. */
export function activityBuckets(events: readonly ActivityEvent[], minutes: number, now = Date.now()): ActivityBucket[] {
    if (![15, 30, 60].includes(minutes) || !Number.isFinite(now)) { throw new Error('Invalid activity window.'); }
    const end = Math.floor(now / 60000) * 60000;
    const start = end - (minutes - 1) * 60000;
    const buckets: ActivityBucket[] = Array.from({ length: minutes }, (_, i) => ({ timestamp: start + i * 60000, calls: 0, input: 0, output: 0, measured: 0, incomplete: 0 }));
    for (const event of events) {
        if (!Number.isFinite(event.timestamp) || event.timestamp < start || event.timestamp > now) { continue; }
        const bucket = buckets[Math.floor((event.timestamp - start) / 60000)]!;
        if (event.kind === 'tool') { bucket.calls++; }
        if (event.kind === 'model') {
            if (event.inputTokens !== undefined && event.outputTokens !== undefined) {
                bucket.input = bucket.input === undefined ? undefined : sumCounts([bucket.input, event.inputTokens]);
                bucket.output = bucket.output === undefined ? undefined : sumCounts([bucket.output, event.outputTokens]);
                bucket.measured++;
                if (bucket.input === undefined || bucket.output === undefined) bucket.incomplete++;
            } else { bucket.incomplete++; }
        }
    }
    return buckets;
}
/** Actual per-minute maxima and the current minute, excluding incomplete token buckets. */
export function activityExtrema(buckets: readonly ActivityBucket[]) {
    const complete = buckets.filter(bucket => bucket.measured > 0 && bucket.incomplete === 0);
    const recent = buckets.at(-1);
    const tokens = (key: 'input' | 'output') => ({
        max: complete.length ? Math.max(...complete.map(bucket => bucket[key]!)) : undefined,
        recent: recent && recent.measured > 0 && recent.incomplete === 0 ? recent[key] : undefined,
    });
    return {
        calls: { max: buckets.length ? Math.max(...buckets.map(bucket => bucket.calls)) : 0, recent: recent?.calls ?? 0 },
        input: tokens('input'), output: tokens('output'),
    };
}
/** A readable upper bound with whole-number count ticks, including the all-zero case. */
export function axisScale(maximum: number): { max: number; ticks: number[] } {
    if (!Number.isFinite(maximum) || maximum < 0) { throw new Error('Invalid scale.'); }
    const target = Math.max(maximum / 4, 1);
    const power = 10 ** Math.floor(Math.log10(target));
    const step = [1, 2, 5, 10].map(value => value * power).find(value => value >= target)!;
    const max = Math.max(step, Math.ceil(maximum / step) * step);
    const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
    return { max, ticks };
}

/** Combine measurements using their sample counts, rather than averaging provider averages. */
export function usageSummary(events: readonly ActivityEvent[], source: Source = 'all') {
    const selected = events.filter(event => providerIds.some(id => id === event.adapter) && (source === 'all' || event.adapter === source));
    const tools = selected.filter(event => event.kind === 'tool');
    const known = tools.filter(event => event.outcome !== 'unknown');
    const measured = selected.filter(event => event.kind === 'model' && event.inputTokens !== undefined && event.outputTokens !== undefined);
    const durations = tools.filter(event => event.durationMs !== undefined);
    const files = selected.filter(event => event.kind === 'file');
    return {
        calls: tools.length, known: known.length, unknown: tools.length - known.length,
        success: known.length ? 100 * known.filter(event => event.outcome === 'success').length / known.length : undefined,
        tokens: sumCounts(measured.flatMap(event => [event.inputTokens!, event.outputTokens!])),
        responses: measured.length, samples: durations.length,
        latency: durations.length ? durations.reduce((sum, event) => sum + event.durationMs!, 0) / durations.length : undefined,
        sessions: new Set(selected.filter(event => event.session).map(event => JSON.stringify([event.adapter, event.session]))).size,
        warnings: source !== 'all' && !['codex', 'cursor'].includes(source) ? undefined : files.filter(event => event.fileCategory === 'sensitive-pattern').length,
        targets: files.length,
    };
}
