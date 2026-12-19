// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sessionOverview, collectionActivity, outcomeCounts, outcomeSegments, filterObservations } = require('../out/activity-overview');
const now = 1800000000000;
const event = (kind, extra = {}) => ({ id: 'synthetic', adapter: 'codex', session: 'same', kind, timestamp: now, outcome: 'unknown', ...extra });

test('session comparison separates provider identities and retains missing versus measured-zero tokens', () => {
    const data = sessionOverview([event('tool', { outcome: 'error' }), event('model', { inputTokens: 0, outputTokens: 0 }),
        event('model', { inputTokens: 123 }), event('tool', { adapter: 'cursor' }), event('file', { session: undefined })], 8, now);
    assert.equal(data.total, 2); assert.equal(data.unassigned, 1);
    const codex = data.rows.find(row => row.adapter === 'codex'), cursor = data.rows.find(row => row.adapter === 'cursor');
    assert.equal(codex.calls, 1); assert.equal(codex.errors, 1); assert.equal(codex.tokens, 0); assert.equal(codex.measured, 1); assert.equal(codex.responses, 2);
    assert.equal(cursor.tokens, undefined); assert.equal(cursor.input, undefined); assert.equal(cursor.output, undefined);
    assert.notEqual(codex.key, cursor.key);
});
test('session timelines share bounds, order by last observation, cap rows and ignore future/non-provider records', () => {
    const events = [event('tool', { session: 'first', timestamp: now - 60000 }), event('api', { session: 'first', timestamp: now - 10000, httpStatus: 500 }),
        event('tool', { session: 'last' }), event('tool', { session: 'future', timestamp: now + 1 }), event('tool', { adapter: 'untrusted' })];
    const data = sessionOverview(events.reverse(), 1, now);
    assert.equal(data.total, 2); assert.equal(data.rows.length, 1); assert.equal(data.rows[0].session, 'last');
    assert.equal(data.start, now - 60000); assert.equal(data.end, now); assert.equal(data.rows[0].buckets.length, 32);
    const all = sessionOverview(events, 8, now); assert.deepEqual(all.rows[0].buckets.map(b => b.start), all.rows[1].buckets.map(b => b.start));
    assert.equal(all.rows.reduce((sum, row) => sum + row.buckets.reduce((n, b) => n + b.count, 0), 0), 3);
    assert.equal(all.rows[1].buckets.reduce((n, b) => n + b.errors, 0), 1);
    assert.equal(sessionOverview([], 8, now).start, undefined);
    assert.equal(sessionOverview([event('model', { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 })], 8, now).rows[0].tokens, undefined);
});
test('failure filters distinguish HTTP failures, unknown completions and non-outcome observations', () => {
    const events = [event('api', { httpStatus: 503, outcome: 'success' }), event('tool', { outcome: 'error' }), event('api', { httpStatus: 200 }),
        event('model'), event('file'), event('web'), event('session'), event('decision', { decision: 'denied' }), event('compaction', { compactionCount: 0 })];
    assert.deepEqual(outcomeCounts(events), { all: 9, success: 1, error: 2, unknown: 1, other: 5 });
    assert.equal(filterObservations(events, 'error').length, 2); assert.equal(filterObservations(events, 'unknown').length, 1);
    assert.equal(filterObservations(events, 'all').length, events.length);
    const categories = ['success', 'error', 'unknown', 'other'].flatMap(filter => filterObservations(events, filter));
    assert.equal(categories.length, events.length); assert.equal(new Set(categories).size, events.length);
    assert.equal(filterObservations(events, 'success').length, 1); assert.equal(filterObservations(events, 'other').length, 5);
});
test('freshness uses retained event times, independent of ordering, filters or receiver status', () => {
    const events = [event('tool', { timestamp: now - 7200000 }), event('tool'), event('tool', { timestamp: now - 1000 }),
        event('tool', { adapter: 'cursor', timestamp: now - 900000 }), event('tool', { timestamp: now + 1 }), event('tool', { timestamp: NaN })];
    const data = collectionActivity(events, now), codex = data.find(row => row.adapter === 'codex');
    assert.equal(data.length, 4); assert.equal(codex.observations, 3); assert.equal(codex.last, now);
    assert.equal(codex.buckets.reduce((n, b) => n + b.count, 0), 2); assert.equal(codex.buckets.length, 24);
    assert.equal(data.find(row => row.adapter === 'claude').last, undefined);
    assert.deepEqual(collectionActivity(events.reverse(), now), data);
    const later = collectionActivity(events, now + 7200000).find(row => row.adapter === 'codex');
    assert.equal(later.last, now + 1); assert.equal(later.buckets.reduce((n, b) => n + b.count, 0), 0);
});
test('session pages stay bounded and retain shared scales across pages and shrinking history', () => {
    const events = Array.from({ length: 19 }, (_, index) => event('model', { session: 'page-' + index, timestamp: now - index * 1000, inputTokens: index * 100, outputTokens: index }));
    events.push(event('tool', { session: 'page-18', timestamp: now - 18000 }));
    const first = sessionOverview(events, 8, now, 0), second = sessionOverview(events, 8, now, 1), last = sessionOverview(events, 8, now, 999);
    assert.equal(first.pages, 3); assert.equal(first.rows.length, 8); assert.equal(second.offset, 8);
    assert.equal(last.page, 2); assert.equal(last.rows.length, 3); assert.equal(last.offset, 16);
    assert.equal(new Set([...first.rows, ...second.rows, ...last.rows].map(row => row.key)).size, 19);
    for (const page of [second, last]) {
        assert.equal(page.peak, first.peak); assert.equal(page.tokenPeak, first.tokenPeak);
        assert.equal(page.start, first.start); assert.equal(page.end, first.end);
    }
    assert.equal(first.peak, 2); assert.equal(first.tokenPeak, 1818);
    assert.equal(sessionOverview(events.slice(0, 2), 8, now, 2).page, 0);
    for (const page of [-1, NaN, Infinity, 1.5]) assert.equal(sessionOverview(events, 8, now, page).page, 0);
    const empty = sessionOverview([], 8, now, 9);
    assert.equal(empty.page, 0); assert.equal(empty.rows.length, 0); assert.equal(empty.pages, 1);
});

test('outcome visual floors keep totals exact, zero segments empty and the bar within 100%', () => {
    const examples = [
        { all: 0, success: 0, error: 0, unknown: 0, other: 0 },
        { all: 6321, success: 2000, error: 7, unknown: 1728, other: 2586 },
        { all: 20000, success: 19997, error: 1, unknown: 1, other: 1 },
        { all: 1, success: 0, error: 0, unknown: 0, other: 1 },
    ];
    for (const counts of examples) {
        const before = { ...counts }, segments = outcomeSegments(counts);
        assert.deepEqual(counts, before);
        for (const segment of segments) {
            assert.ok(Number.isFinite(segment.width));
            if (!counts[segment.key]) assert.equal(segment.width, 0);
            else assert.ok(segment.width >= 1 && segment.width <= 100);
        }
        assert.ok(Math.abs(segments.reduce((sum, segment) => sum + segment.width, 0) - (counts.all ? 100 : 0)) < 1e-10);
    }
    const rare = outcomeSegments(examples[1]).find(segment => segment.key === 'error');
    assert.equal(rare.width, 1); assert.equal(examples[1].error, 7);
});

test('high-cardinality session pages preserve global peaks from sessions outside the visible page', () => {
    const events = Array.from({ length: 20000 }, (_, index) => event('model', {
        session: 'session-' + index, timestamp: now - index * 1000, inputTokens: 100, outputTokens: 5,
    }));
    for (let index = 0; index < 9; index++) events.push(event('model', {
        session: 'session-19999', timestamp: now - 19999000, inputTokens: 1000, outputTokens: 50, outcome: 'error',
    }));
    const first = sessionOverview(events, 8, now), last = sessionOverview(events, 8, now, 2499);
    assert.equal(first.total, 20000); assert.equal(first.pages, 2500); assert.equal(last.page, 2499);
    for (const page of [first, last]) {
        assert.equal(page.rows.length, 8); assert.equal(page.peak, 10); assert.equal(page.tokenPeak, 9555);
        assert.equal(page.rows.reduce((sum, row) => sum + row.buckets.length, 0), 256);
        assert.equal(page.start, now - 19999000); assert.equal(page.end, now);
    }
    const oldest = last.rows.at(-1);
    assert.equal(oldest.session, 'session-19999'); assert.equal(oldest.tokens, 9555); assert.equal(oldest.errors, 9);
    assert.equal(oldest.buckets[0].count, 10); assert.equal(oldest.buckets[0].errors, 9);
    assert.deepEqual(first.rows[0].buckets.map(bucket => bucket.start), oldest.buckets.map(bucket => bucket.start));
});
