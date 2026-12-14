// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { usageDiagnostics, activityBuckets } = require('../out/activity');
const { identity, ActivityStore, costMicros } = require('../out/model');
const { CodexAdapter } = require('../out/adapters/codex');
const { CopilotAdapter } = require('../out/adapters/copilot');
const { ClaudeAdapter } = require('../out/adapters/claude');
const { LocalReceiver } = require('../out/receiver');
const { LocalHistory } = require('../out/history');
const { safeSnapshot, exportText } = require('../out/history-data');
const { log, envelope, compactionMetric: metric } = require('./fixtures.cjs');
const identify = identity('synthetic-diagnostic-profile');
function event(i, extra = {}) { return { id: identify(String(i)), timestamp: Date.now() - 10000 + i, kind: 'model', adapter: 'claude', outcome: 'success', session: identify('session'), model: 'example-model', ...extra }; }

test('cache diagnostics weight matched input counts and preserve unknown, zero and partial cost coverage', () => {
    const events = [event(1, { inputTokens: 100, outputTokens: 1, cachedTokens: 100, cacheWriteTokens: 0, costUsdMicros: 0 }), event(2, { inputTokens: 900, outputTokens: 2, cachedTokens: 0, cacheWriteTokens: 100, costUsdMicros: 10000 }), event(3, { inputTokens: 8000 }), event(4, { cachedTokens: 10 }), event(5, { kind: 'api', costUsdMicros: 99999 })];
    const d = usageDiagnostics(events);
    assert.equal(d.cacheRatio, 10); assert.equal(d.cacheSamples, 2); assert.equal(d.responses, 4);
    assert.equal(d.input.samples, 3); assert.equal(d.input.median, 900); assert.equal(d.input.p95, 8000);
    assert.equal(d.cacheWriteTokens, 100); assert.equal(d.cacheWriteSamples, 2);
    assert.equal(d.costUsdMicros, 10000); assert.equal(d.costSamples, 2, 'API/model copies are not charged twice.');
    assert.equal(usageDiagnostics([event(1, { inputTokens: 0, cachedTokens: 0 })]).cacheRatio, undefined);
    assert.equal(usageDiagnostics([event(1, { inputTokens: 100, cachedTokens: 0 })]).cacheRatio, 0);
    assert.equal(usageDiagnostics([]).costUsdMicros, undefined);
    assert.equal(costMicros('10', '9'), 10); assert.equal(costMicros(undefined, '0.012345'), 12345);
    for (const invalid of [-1, Infinity, 'private', '0x10']) assert.equal(costMicros(undefined, invalid), undefined);
});

test('latency uses nearest-rank samples, tool sizes stay bytes and model groups keep providers separate', () => {
    const events = Array.from({ length: 20 }, (_, i) => event(i, { kind: 'tool', tool: 'Read', durationMs: i, toolOutputBytes: i ? undefined : 0 }));
    events.push(event(50, { kind: 'api', durationMs: 100, attempt: 2 }), event(51, { durationMs: 100 }), event(52, { adapter: 'copilot', durationMs: 300 }), event(53, { adapter: 'codex' }));
    const d = usageDiagnostics(events);
    assert.equal(d.toolLatency.median, 9.5); assert.equal(d.toolLatency.p95, 18); assert.equal(d.requestLatency.samples, 2); assert.equal(d.requestLatency.median, 200); assert.equal(d.requestLatency.p95, 300);
    assert.equal(d.highestAttempt, 2); assert.equal(d.tools[0].outputBytes, 0); assert.equal(d.tools[0].outputSamples, 1); assert.equal(d.tools[0].inputBytes, undefined);
    assert.equal(d.models.length, 3);
    const recent = usageDiagnostics(Array.from({ length: 150 }, (_, i) => event(i, { inputTokens: i }))).inputs;
    assert.equal(recent.length, 120); assert.equal(recent[0].inputTokens, 30);
});

test('Claude diagnostic metadata drops content and pairs compaction cache values only within one provider/session', () => {
    const adapter = new ClaudeAdapter(), now = Date.now();
    const events = adapter.decodeLogs(envelope([
        log('claude_code.api_request', { 'session.id': 'same', input_tokens: 10, cache_read_tokens: 90, cache_creation_tokens: 0, output_tokens: 5, cost_usd: '0.012345', duration_ms: 100 }, now - 2000),
        log('claude_code.tool_result', { tool_name: 'Read', tool_input_size_bytes: 100, tool_result_size_bytes: 4096, tool_input: 'PRIVATE_BODY' }, now - 1500),
        log('claude_code.compaction', { 'session.id': 'same', trigger: 'auto', success: true, duration_ms: 30, pre_tokens: 100, post_tokens: 20 }, now - 1000),
        log('claude_code.api_request', { 'session.id': 'same', input_tokens: 80, cache_read_tokens: 20, cache_creation_tokens: 0, output_tokens: 5, cost_usd_micros: '0' }, now),
    ]), identify);
    assert.ok(!JSON.stringify(events).includes('PRIVATE_BODY'));
    assert.equal(events.find(e => e.kind === 'model').cacheWriteTokens, 0);
    assert.equal(events.find(e => e.kind === 'tool').toolOutputBytes, 4096);
    const d = usageDiagnostics(events); assert.equal(d.compactionCount, 1); assert.equal(d.compactions[0].cacheBefore, 90); assert.equal(d.compactions[0].cacheAfter, 20);
    const other = events.map(e => e.timestamp === now ? { ...e, session: identify('other') } : e);
    assert.equal(usageDiagnostics(other).compactions[0].cacheAfter, undefined);
    assert.equal(d.costUsdMicros, 12345);
});

test('OTLP and SDK compaction counters baseline cumulative values and deduplicate retries, intervals and parallel series', () => {
    for (const sdk of [false, true]) {
        const adapter = sdk ? new CopilotAdapter() : new CodexAdapter();
        const decode = payload => sdk ? adapter.decode(payload, identify) : adapter.decodeMetrics(payload, identify);
        const now = Date.now(), start = now - 10000;
        const make = (v, end, options = {}) => metric(v, now + end, { sdk, start, ...options });
        assert.equal(decode(make(40, 0))[0].compactionCount, 0, 'A cumulative baseline never backfills historical activity.');
        assert.deepEqual(decode(make(40, 0)), []); assert.deepEqual(decode(make(40, 100)), []);
        assert.equal(decode(make(43, 200))[0].compactionCount, 3);
        assert.deepEqual(decode(make(41, 150)), []); assert.deepEqual(decode(make(43, 200)), []);
        assert.equal(decode(make(5, 300, { start: start + 1 }))[0].compactionCount, 0);
        assert.equal(decode(make(44, 400))[0].compactionCount, 1, 'Concurrent streams with identical attributes keep separate start times.');
        assert.equal(decode(make(6, 500, { start: start + 1 }))[0].compactionCount, 1);
        adapter.resetMetrics();
        assert.equal(decode(make(45, 600))[0].compactionCount, 0, 'Resume takes a fresh baseline.');
        assert.equal(decode(make(46, 700))[0].compactionCount, 1);
        const deltaAdapter = sdk ? new CopilotAdapter() : new CodexAdapter();
        const delta = payload => sdk ? deltaAdapter.decode(payload, identify) : deltaAdapter.decodeMetrics(payload, identify);
        const p = make(2, 900, { start: now + 800, cumulative: false, resource: { 'host.name': 'PRIVATE_HOST' } });
        assert.equal(delta(p)[0].compactionCount, 2); assert.deepEqual(delta(p), []);
        assert.deepEqual(delta(make(4, 1000, { start: now + 850, cumulative: false, resource: { 'host.name': 'PRIVATE_HOST' } })), []);
        assert.ok(!JSON.stringify(delta(make(1, 1100, { start: now + 1000, cumulative: false, resource: { 'host.name': 'PRIVATE_HOST' } }))).includes('PRIVATE_HOST'));
    }
});

test('metric validation is bounded and rejects malformed batches before mutating baselines', () => {
    const adapter = new CodexAdapter(), now = Date.now();
    const valid = metric(10, now), invalid = structuredClone(valid);
    invalid.resourceMetrics.push({ scopeMetrics: 'bad' });
    assert.throws(() => adapter.decodeMetrics(invalid, identify));
    assert.equal(adapter.decodeMetrics(valid, identify)[0].compactionCount, 0);
    for (const value of [-1, Infinity, 1.5]) assert.deepEqual(adapter.decodeMetrics(metric(value, now + 1), identify), []);
    assert.throws(() => adapter.decodeMetrics({ resourceMetrics: Array(65).fill({}) }, identify));
    const arrays = metric(10, now + 2, { start: now - 1000 }); arrays.resourceMetrics[0].resource.attributes.push({ key: 'process.command_args', value: { arrayValue: { values: [{ stringValue: 'PRIVATE_ARGUMENT' }] } } });
    assert.deepEqual(adapter.decodeMetrics(arrays, identify), [], 'Non-scalar resource fields do not invalidate an unchanged counter.');
    const nonSum = metric(2, now + 1); nonSum.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.isMonotonic = false;
    assert.deepEqual(adapter.decodeMetrics(nonSum, identify), []);
});

test('authenticated metric ingestion shares receiver protections and does not inflate usage counts', async () => {
    const token = 'a'.repeat(64), store = new ActivityStore(), receiver = new LocalReceiver(new CodexAdapter(), store, token, () => {});
    await receiver.start(0);
    try {
        const send = (body, headers = {}) => fetch(receiver.endpoint + '/v1/metrics', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        const now = Date.now() + 1;
        assert.equal((await send(metric(40, now), { authorization: '' })).status, 401);
        assert.equal((await send(metric(40, now), { origin: 'https://example.test' })).status, 403);
        assert.equal((await send({})).status, 400);
        assert.equal((await send(metric(40, now))).status, 200);
        assert.equal((await send(metric(42, now + 100, { start: now - 1000 }))).status, 200);
        assert.equal(usageDiagnostics(store.snapshot()).compactionCount, 2);
        assert.equal(store.snapshot().filter(e => e.kind === 'tool' || e.kind === 'model').length, 0);
    } finally { await receiver.stop(); }
});

test('new diagnostics survive SQLite reopen and additive JSON/CSV exports with existing version-one records', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'agent-usage-meter-diagnostics-'));
    let history = new LocalHistory(resolve(__dirname, '../dist/history-worker.cjs'), dir);
    const events = [event(1, { inputTokens: 100, outputTokens: 10, cachedTokens: 60, cacheWriteTokens: 20, costUsdMicros: 123 }), event(2, { kind: 'tool', toolOutputBytes: 2000 }), event(3, { kind: 'compaction', compactionCount: 2, compactionType: 'remote' })];
    try {
        await history.configure(7, 1000); await history.save({ events, spans: [] }); await history.close();
        history = new LocalHistory(resolve(__dirname, '../dist/history-worker.cjs'), dir);
        const restored = await history.configure(7, 1000);
        assert.deepEqual(usageDiagnostics(restored.events), usageDiagnostics(events));
        assert.deepEqual(activityBuckets(restored.events, 15), activityBuckets(events, 15));
        const json = JSON.parse(exportText(restored, 'json')); assert.equal(json.schemaVersion, 1); assert.equal(json.events[0].cacheWriteTokens, 20);
        const csv = exportText(restored, 'csv'); assert.match(csv, /"costUsdMicros"/); assert.match(csv, /"toolOutputBytes"/);
        const dirty = safeSnapshot({ events: [event(1, { inputTokens: 10, cachedTokens: 8, cacheWriteTokens: 8, toolOutputBytes: -1, costUsdMicros: Infinity, rawBody: 'PRIVATE' })], spans: [] }, 86400000, 5000);
        assert.equal(dirty.events[0].cachedTokens, undefined); assert.equal(dirty.events[0].cacheWriteTokens, undefined); assert.equal(dirty.events[0].toolOutputBytes, undefined); assert.ok(!JSON.stringify(dirty).includes('PRIVATE'));
    } finally { await history.close(); await fs.rm(dir, { recursive: true, force: true }); }
});
