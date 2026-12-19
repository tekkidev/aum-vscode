// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const measurements = require('./measurement-fixture.cjs');
const { usageSummary, usageDiagnostics, activityBuckets } = require('../out/activity');
const { ActivityStore, identity } = require('../out/model');
const { safeSnapshot } = require('../out/history-data');
const { CodexAdapter } = require('../out/adapters/codex');
const { envelope, log } = require('./fixtures.cjs');

test('dashboard measurement families agree with independent multi-provider reference values', () => {
    const now = Date.now(), events = measurements(now), store = new ActivityStore();
    assert.equal(store.add(events, now), 20); assert.equal(store.add(events, now), 0);
    const summary = usageSummary(store.snapshot(now));
    assert.deepEqual(summary, { calls: 5, known: 4, unknown: 1, success: 75, tokens: 406650, responses: 3, samples: 5, latency: 1220, sessions: 4, warnings: 1, targets: 2 });
    const diagnostic = usageDiagnostics(events);
    assert.equal(diagnostic.responses, 4); assert.equal(diagnostic.measuredResponses, 3);
    assert.equal(diagnostic.inputTokens, 406011); assert.equal(diagnostic.outputTokens, 639);
    assert.deepEqual(diagnostic.input, { samples: 3, median: 10000, p95: 395811, max: 395811 });
    assert.deepEqual(diagnostic.toolLatency, { samples: 5, median: 300, p95: 5100, max: 5100 });
    assert.deepEqual(diagnostic.requestLatency, { samples: 3, median: 150, p95: 1000, max: 1000 });
    assert.deepEqual(diagnostic.firstToken, { samples: 1, median: 20, p95: 20, max: 20 });
    assert.equal(diagnostic.cacheSamples, 3); assert.equal(diagnostic.cacheReadTokens, 202100); assert.equal(diagnostic.cacheInputTokens, 406011);
    assert.equal(diagnostic.cacheRatio, 100 * 202100 / 406011); assert.equal(diagnostic.cacheWriteTokens, 1000); assert.equal(diagnostic.cacheWriteSamples, 1);
    assert.equal(diagnostic.reasoningTokens, 10); assert.equal(diagnostic.reasoningShare, 20); assert.equal(diagnostic.reasoningSamples, 1); assert.equal(diagnostic.costUsdMicros, 3000); assert.equal(diagnostic.costSamples, 1);
    assert.equal(diagnostic.compactionCount, 2); assert.deepEqual(diagnostic.compactionOutcomes, [{ outcome: 'success', count: 1 }, { outcome: 'error', count: 0 }, { outcome: 'unknown', count: 1 }]);
    assert.equal(diagnostic.models.length, 3); assert.equal(diagnostic.inputs.length, 3);
    assert.equal(diagnostic.tools.find(tool => tool.tool === 'Read').inputBytes, 40); assert.equal(diagnostic.tools.find(tool => tool.tool === 'Read').outputBytes, 100);
    const buckets = activityBuckets(events, 15, now); assert.equal(buckets.reduce((sum, bucket) => sum + bucket.calls, 0), 5);
    const restored = new ActivityStore(); restored.restore(safeSnapshot({ events, spans: [] }, 86400000, 5000, now).events, now);
    assert.deepEqual(usageSummary(restored.snapshot(now)), summary);
    const codex = usageSummary(events, 'codex'); assert.equal(codex.calls, 2); assert.equal(codex.latency, 2600); assert.equal(codex.tokens, 395900); assert.equal(codex.responses, 1);
    const cursor = usageSummary(events, 'cursor'); assert.equal(cursor.tokens, undefined); assert.equal(cursor.responses, 0); assert.equal(cursor.calls, 1);
});
test('Codex millisecond durations produce the expected weighted tool average', () => {
    const adapter = new CodexAdapter(), now = Date.now();
    const events = adapter.decodeLogs(envelope([log('codex.tool_result', { tool_name: 'tool_command', success: true, duration_ms: 100 }, now - 100), log('codex.tool_result', { tool_name: 'tool_command', success: true, duration_ms: 5100 }, now)]), identity('synthetic'));
    assert.equal(usageSummary(events).latency, 2600); assert.deepEqual(events.map(event => event.durationMs), [100, 5100]);
});
test('request maximum persists for smaller new responses, updates for larger ones and follows retention', () => {
    const now = Date.now(), events = measurements(now), store = new ActivityStore(5000, 86400000); store.add(events, now);
    const next = { id: 'e'.repeat(24), adapter: 'codex', kind: 'model', timestamp: now, outcome: 'success', inputTokens: 300, outputTokens: 20 };
    store.add([next], now); assert.equal(usageDiagnostics(store.snapshot(now)).input.max, 395811);
    store.add([{ ...next, id: 'f'.repeat(24), timestamp: now + 1, inputTokens: 500000 }], now + 1);
    assert.equal(usageDiagnostics(store.snapshot(now + 1)).input.max, 500000);
    assert.equal(usageDiagnostics(store.snapshot(now + 86400002)).input.max, undefined);
    store.clear(); assert.equal(usageSummary(store.snapshot()).tokens, undefined); assert.equal(usageSummary(store.snapshot()).calls, 0);
});
