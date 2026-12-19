// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import type { ActivityEvent, Outcome } from './model';
import { providerIds } from './providers';
import { sumCounts } from './diagnostics';

export type ActivityFilter = 'all' | 'success' | 'error' | 'unknown' | 'other';
/** Targets and permission decisions are not tool/request completion outcomes. */
export function observationOutcome(event: ActivityEvent): Outcome | undefined {
    if (!['tool', 'api', 'model', 'compaction'].includes(event.kind) || event.kind === 'compaction' && !event.compactionCount) return;
    if (event.kind === 'api' && event.httpStatus !== undefined) {
        if (event.httpStatus >= 400) return 'error';
        if (event.outcome === 'error') return 'error';
        if (event.httpStatus >= 200 && event.httpStatus < 300) return 'success';
    }
    return event.outcome;
}
export function outcomeCounts(events: readonly ActivityEvent[]) {
    const counts = { all: events.length, success: 0, error: 0, unknown: 0, other: 0 };
    for (const event of events) { const outcome = observationOutcome(event); if (outcome) counts[outcome]++; else counts.other++; }
    return counts;
}
export function filterObservations(events: readonly ActivityEvent[], filter: ActivityFilter): ActivityEvent[] {
    return events.filter(event => filter === 'all' || (observationOutcome(event) ?? 'other') === filter);
}
/** Preserve exact counts while keeping every non-empty segment at least 1% wide. */
export function outcomeSegments(counts: ReturnType<typeof outcomeCounts>) {
    const keys = ['success', 'error', 'unknown', 'other'] as const;
    const result = keys.map(key => ({ key, width: 0 }));
    let remaining = keys.filter(key => counts[key] > 0), space = 100;
    while (remaining.length) {
        const total = remaining.reduce((sum, key) => sum + counts[key], 0);
        const small = remaining.filter(key => space * counts[key] / total < 1);
        if (!small.length) {
            for (const key of remaining) result.find(segment => segment.key === key)!.width = space * counts[key] / total;
            break;
        }
        for (const key of small) result.find(segment => segment.key === key)!.width = 1;
        space -= small.length; remaining = remaining.filter(key => !small.includes(key));
    }
    return result;
}
const validEvent = (event: ActivityEvent, now: number) => providerIds.some(id => id === event.adapter) && Number.isFinite(event.timestamp) && event.timestamp <= now;
/** Sessions have provider-qualified identities and share event-time buckets, not inferred working time. */
export function sessionOverview(events: readonly ActivityEvent[], limit = 8, now = Date.now(), page = 0) {
    const groups = new Map<string, ActivityEvent[]>(); let unassigned = 0;
    for (const event of events) {
        if (!validEvent(event, now)) continue;
        if (!event.session) { unassigned++; continue; }
        const key = JSON.stringify([event.adapter, event.session]);
        const group = groups.get(key) ?? []; group.push(event); groups.set(key, group);
    }
    const summaries = [...groups].map(([key, group]) => {
        const first = Math.min(...group.map(event => event.timestamp)), last = Math.max(...group.map(event => event.timestamp));
        const complete = group.filter(event => event.kind === 'model' && event.inputTokens !== undefined && event.outputTokens !== undefined);
        return { key, adapter: group[0]!.adapter, session: group[0]!.session!, first, last, observations: group.length,
            calls: group.filter(event => event.kind === 'tool').length, errors: outcomeCounts(group).error,
            responses: group.filter(event => event.kind === 'model').length, measured: complete.length,
            input: sumCounts(complete.map(event => event.inputTokens!)), output: sumCounts(complete.map(event => event.outputTokens!)),
            tokens: sumCounts(complete.flatMap(event => [event.inputTokens!, event.outputTokens!])), events: group };
    });
    const start = summaries.length ? Math.min(...summaries.map(group => group.first)) : undefined;
    const end = summaries.length ? Math.max(...summaries.map(group => group.last)) : undefined;
    const step = Math.max(1, Math.ceil(((end ?? 0) - (start ?? 0) + 1) / 32));
    const cap = Number.isInteger(limit) ? Math.max(1, Math.min(1000, limit)) : 8;
    const pages = Math.max(1, Math.ceil(summaries.length / cap));
    const currentPage = Number.isSafeInteger(page) ? Math.max(0, Math.min(pages - 1, page)) : 0;
    const offset = currentPage * cap;
    // Compute shared scales with reusable counts; allocate timeline objects only for visible rows.
    const counts = new Float64Array(32);
    const bucketIndex = (event: ActivityEvent) => Math.min(31, Math.floor((event.timestamp - start!) / step));
    let peak = 1, tokenPeak = 1;
    for (const summary of summaries) {
        counts.fill(0);
        for (const event of summary.events) {
            const index = bucketIndex(event), count = counts[index]! + 1;
            counts[index] = count; peak = Math.max(peak, count);
        }
        tokenPeak = Math.max(tokenPeak, summary.tokens ?? 0);
    }
    const rows = summaries.sort((a, b) => b.last - a.last || a.key.localeCompare(b.key)).slice(offset, offset + cap).map(({ events: group, ...summary }) => {
        const buckets = Array.from({ length: 32 }, (_, index) => ({ start: start! + index * step, end: start! + (index + 1) * step, count: 0, errors: 0 }));
        for (const event of group) {
            const bucket = buckets[bucketIndex(event)]!;
            bucket.count++; if (observationOutcome(event) === 'error') bucket.errors++;
        }
        return { ...summary, buckets };
    });
    return { total: groups.size, unassigned, start, end, rows, page: currentPage, pages, offset, peak, tokenPeak };
}
/** One hour of retained observation density; collector state is supplied independently by its owner. */
export function collectionActivity(events: readonly ActivityEvent[], now = Date.now()) {
    const step = 150000, start = now - 60 * 60000;
    const rows = providerIds.map(adapter => ({ adapter, observations: 0, last: undefined as number | undefined,
        buckets: Array.from({ length: 24 }, (_, index) => ({ start: start + index * step, end: start + (index + 1) * step, count: 0 })) }));
    const providers = new Map(rows.map(row => [row.adapter as string, row]));
    for (const event of events) {
        if (!validEvent(event, now)) continue;
        const row = providers.get(event.adapter)!; row.observations++; row.last = Math.max(row.last ?? -Infinity, event.timestamp);
        if (event.timestamp >= start) row.buckets[Math.min(23, Math.floor((event.timestamp - start) / step))]!.count++;
    }
    return rows;
}
