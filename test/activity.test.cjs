// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { activityBuckets, axisScale } = require('../out/activity');
const now = Date.UTC(2026, 0, 1, 12, 30, 30);
const event = (kind, timestamp, extra = {}) => ({ id: String(timestamp), adapter: 'codex', kind, timestamp, outcome: 'unknown', ...extra });

test('activity buckets use event time and exclude expired, future and non-chart observations', () => {
    const start = Date.UTC(2026, 0, 1, 12, 16);
    const result = activityBuckets([
        event('tool', start - 1), event('tool', start), event('tool', now), event('tool', now + 1),
        event('file', now), event('decision', now), event('tool', NaN),
    ], 15, now);
    assert.equal(result.length, 15); assert.equal(result[0].timestamp, start); assert.equal(result[0].calls, 1);
    assert.equal(result.at(-1).calls, 1); assert.equal(result.reduce((n, b) => n + b.calls, 0), 2);
});
test('complete token measurements, cached input and missing values stay distinct from measured zero', () => {
    const result = activityBuckets([
        event('model', now, { inputTokens: 100, outputTokens: 20, cachedTokens: 50 }),
        event('model', now, { inputTokens: 0, outputTokens: 0 }),
        event('model', now, { inputTokens: 900 }),
        event('tool', now, { inputTokens: 500, outputTokens: 500 }),
    ], 60, now).at(-1);
    assert.equal(result.input, 100); assert.equal(result.output, 20); assert.equal(result.measured, 2);
    assert.equal(result.incomplete, 1); assert.equal(result.calls, 1);
});
test('separate axes cover each series without fractional count labels or invalid empty scales', () => {
    for (const maximum of [0, 1, 3, 8, 100, 31047, 4304891]) {
        const scale = axisScale(maximum);
        assert.ok(scale.max >= maximum && scale.max > 0);
        assert.equal(scale.ticks[0], 0); assert.equal(scale.ticks.at(-1), scale.max);
        assert.ok(scale.ticks.every(Number.isInteger));
    }
    assert.notEqual(axisScale(8).max, axisScale(4304891).max);
    assert.throws(() => activityBuckets([], 1000, now)); assert.throws(() => axisScale(Infinity));
});

test('combined summaries weight samples and preserve provider identity and unavailable measurements', () => {
    const { usageSummary } = require('../out/activity');
    const events = [
        ...[100, 200, 300].map((durationMs, i) => event('tool', now, { session: 'same-id', outcome: i === 2 ? 'error' : 'success', durationMs })),
        event('tool', now, { adapter: 'copilot', session: 'same-id', durationMs: 1000, outcome: 'success' }),
        event('tool', now, { adapter: 'copilot', outcome: 'unknown' }),
        event('model', now, { inputTokens: 100, outputTokens: 20, cachedTokens: 90 }),
        event('model', now, { adapter: 'copilot', inputTokens: 500, outputTokens: 50 }),
        event('model', now, { adapter: 'copilot', inputTokens: 999 }),
        event('file', now, { fileCategory: 'sensitive-pattern' }),
    ];
    const all = usageSummary(events); const codex = usageSummary(events, 'codex'); const copilot = usageSummary(events, 'copilot');
    assert.equal(all.calls, 5); assert.equal(all.known, 4); assert.equal(all.unknown, 1);
    assert.equal(all.success, 75); assert.equal(all.latency, 400); assert.equal(all.samples, 4);
    assert.equal(all.tokens, 670); assert.equal(all.responses, 2); assert.equal(all.sessions, 2);
    assert.equal(codex.latency, 200); assert.equal(copilot.latency, 1000); assert.equal(codex.warnings, 1); assert.equal(copilot.warnings, undefined);
    assert.equal(copilot.calls, 2); assert.equal(copilot.tokens, 550);
    const empty = usageSummary([]); assert.equal(empty.tokens, undefined); assert.equal(empty.latency, undefined); assert.equal(empty.success, undefined);
});

 test('activity extrema use actual minute values and never turn missing or incomplete tokens into measured zero', () => {
    const { activityExtrema } = require('../out/activity');
    const events = [
        event('tool', now - 60000), event('tool', now - 60001), event('tool', now),
        event('model', now - 120000, { inputTokens: 120, outputTokens: 9 }),
        event('model', now - 60000, { inputTokens: 9000, outputTokens: 400 }),
        event('model', now - 60001, { inputTokens: 7 }),
        event('model', now, { inputTokens: 0, outputTokens: 0 }),
    ];
    assert.deepEqual(activityExtrema(activityBuckets(events, 15, now)), {
        calls: { max: 2, recent: 1 }, input: { max: 120, recent: 0 }, output: { max: 9, recent: 0 },
    });
    const missing = activityExtrema(activityBuckets(events.slice(0, -1), 15, now));
    assert.equal(missing.input.recent, undefined); assert.equal(missing.output.recent, undefined);
    const incomplete = activityExtrema(activityBuckets([...events, event('model', now, { outputTokens: 3 })], 15, now));
    assert.equal(incomplete.input.recent, undefined); assert.equal(incomplete.output.recent, undefined);
    const expired = activityExtrema(activityBuckets(events, 15, now + 60 * 60000));
    assert.deepEqual(expired.calls, { max: 0, recent: 0 }); assert.equal(expired.input.max, undefined); assert.equal(expired.output.max, undefined);
    assert.deepEqual(activityExtrema([]).calls, { max: 0, recent: 0 });
});

test('oversized aggregate token counts remain unknown instead of becoming imprecise totals', () => {
    const now = Date.now();
    const events = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), adapter: 'codex', kind: 'model', timestamp: now, outcome: 'success', inputTokens: 1e12, outputTokens: 1e12 }));
    const { usageSummary, activityExtrema } = require('../out/activity');
    assert.equal(usageSummary(events).tokens, undefined);
    const buckets = activityBuckets(events, 15, now);
    assert.equal(activityExtrema(buckets).input.recent, undefined);
    assert.equal(activityExtrema(buckets).output.recent, undefined);
});
