// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { ActivityEvent, count, Identity, label, object } from '../model';
import { attributes, timestamp } from './otlp';

interface Point { series: string; start: number; end: number; value: number; cumulative: boolean; attrs: Map<string, unknown>; }
const sdkTime = (v: unknown): number | undefined => Array.isArray(v) && v.length === 2 && v.every(Number.isSafeInteger) && v[0] >= 0 && v[1] >= 0 && v[1] < 1e9 ? v[0] * 1000 + v[1] / 1e6 : undefined;
function dimensions(attrs: Map<string, unknown>): string | undefined {
    if (attrs.size > 128) return;
    // Non-scalar resource metadata is not used as a counter dimension or retained.
    const entries = [...attrs].filter(([, v]) => ['string', 'boolean', 'number'].includes(typeof v)).sort(([a], [b]) => a.localeCompare(b));
    if (entries.some(([key, v]) => key.length > 128 || !(typeof v === 'string' && v.length <= 512 || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)))) return;
    return JSON.stringify(entries);
}

/** Only compaction sums are accepted. Other metrics and all content are discarded. */
export class CompactionMetrics {
    private readonly seen = new Map<string, { start: number; end: number; value: number }>();
    private since = 0;
    constructor(private readonly provider: string, private readonly metricName: string) {}
    reset(): void { this.seen.clear(); this.since = Date.now(); }
    decode(payload: unknown, identify: Identity, sdk = false, now = Date.now()): ActivityEvent[] {
        const data = object(payload);
        const resources = sdk ? [data] : data?.resourceMetrics;
        if (!Array.isArray(resources) || resources.length > 64) throw new Error('Invalid OTLP metrics envelope.');
        const points: Point[] = []; let traversed = 0;
        for (const raw of resources) {
            const resource = object(raw);
            const resourceAttrs = sdk ? new Map(Object.entries(object(object(resource?.resource)?.attributes) ?? {})) : attributes(object(resource?.resource)?.attributes);
            const resourceKey = dimensions(resourceAttrs); if (resourceKey === undefined) continue;
            const resourceId = identify('metric-resource:' + resourceKey);
            const scopes = resource?.scopeMetrics;
            if (!Array.isArray(scopes) || scopes.length > 128) throw new Error('Invalid metric scopes.');
            for (const rawScope of scopes) {
                const scope = object(rawScope), metrics = scope?.metrics;
                if (!Array.isArray(metrics) || metrics.length > 256) throw new Error('Invalid metric list.');
                for (const rawMetric of metrics) {
                    const metric = object(rawMetric), name = sdk ? object(metric?.descriptor)?.name : metric?.name;
                    if (name !== this.metricName) continue;
                    const sum = sdk ? metric : object(metric?.sum);
                    if (!sum || sum.isMonotonic !== true || sdk && metric?.dataPointType !== 3) continue;
                    const temporality = sum.aggregationTemporality;
                    if (sdk ? temporality !== 0 && temporality !== 1 : temporality !== 1 && temporality !== 2) continue;
                    const values = sum.dataPoints;
                    if (!Array.isArray(values) || values.length > 1000) throw new Error('Invalid metric points.');
                    for (const rawPoint of values) {
                        if (++traversed > 1000) throw new Error('Too many metric points.');
                        const point = object(rawPoint); if (!point) continue;
                        const attrs = sdk ? new Map(Object.entries(object(point.attributes) ?? {})) : attributes(point.attributes);
                        const key = dimensions(attrs); if (key === undefined) continue;
                        const start = sdk ? sdkTime(point.startTime) : timestamp(point.startTimeUnixNano);
                        const end = sdk ? sdkTime(point.endTime) : timestamp(point.timeUnixNano);
                        const value = count(sdk ? point.value : point.asInt ?? point.asDouble);
                        if (start === undefined || end === undefined || !Number.isSafeInteger(Math.floor(start)) || start <= 0 || start > end || end < Math.max(this.since, now - 86400000) || end > now + 60000 || value === undefined || point.flags === 1) continue;
                        const scopeName = label(object(scope?.scope)?.name) ?? '';
                        const cumulative = sdk ? temporality === 1 : temporality === 2;
                        points.push({ series: identify(this.provider + ':' + resourceId + ':' + scopeName + ':' + key + (cumulative ? ':' + start : '')), start, end, value, cumulative, attrs: new Map([...resourceAttrs, ...attrs]) });
                    }
                }
            }
        }
        // Validate the complete envelope before changing counter baselines.
        const events: ActivityEvent[] = [];
        for (const p of points.sort((a, b) => a.end - b.end)) {
            const previous = this.seen.get(p.series);
            if (previous && (p.end <= previous.end || p.start < previous.start || !p.cumulative && p.start < previous.end)) continue;
            const baseline = p.cumulative && (!previous || previous.start !== p.start || p.value < previous.value);
            const delta = baseline ? 0 : p.cumulative ? p.value - previous!.value : p.value;
            this.seen.delete(p.series); this.seen.set(p.series, { start: p.start, end: p.end, value: p.value });
            while (this.seen.size > 1000) this.seen.delete(this.seen.keys().next().value!);
            if (delta > 1000000 || !baseline && delta === 0) continue;
            const event: ActivityEvent = { id: identify('compaction:' + p.series + ':' + p.start + ':' + p.end), adapter: this.provider, kind: 'compaction', timestamp: p.end, outcome: 'unknown', compactionCount: delta };
            // Copilot reports applied/failed on the summarization counter. Codex supplies no outcome.
            if (this.provider === 'copilot') {
                const outcome = p.attrs.get('outcome');
                if (outcome === 'applied') event.outcome = 'success';
                else if (outcome === 'failed') event.outcome = 'error';
            }
            const session = p.attrs.get('conversation.id') ?? p.attrs.get('gen_ai.conversation.id');
            if (typeof session === 'string' && session.length <= 256) event.session = identify(session);
            event.model = label(p.attrs.get('model') ?? p.attrs.get('gen_ai.request.model'));
            const type = p.attrs.get('type'); if (type === 'local' || type === 'remote') event.compactionType = type;
            events.push(event);
        }
        return events;
    }
}
