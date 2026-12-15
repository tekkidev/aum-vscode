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
    assert.equal(d.tools[0].outputBytes, 0); assert.equal(d.tools[0].outputSamples, 1); assert.equal(d.tools[0].inputBytes, undefined);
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
    const events = [event(1, { inputTokens: 100, outputTokens: 10, cachedTokens: 60, cacheWriteTokens: 20, costUsdMicros: 123, reasoningTokens: 5, firstTokenMs: 0 }), event(2, { kind: 'tool', toolOutputBytes: 2000 }), event(3, { kind: 'compaction', compactionCount: 2, compactionType: 'remote' })];
    try {
        await history.configure(7, 1000); await history.save({ events, spans: [] }); await history.close();
        history = new LocalHistory(resolve(__dirname, '../dist/history-worker.cjs'), dir);
        const restored = await history.configure(7, 1000);
        assert.deepEqual(usageDiagnostics(restored.events), usageDiagnostics(events));
        assert.deepEqual(activityBuckets(restored.events, 15), activityBuckets(events, 15));
        const json = JSON.parse(exportText(restored, 'json')); assert.equal(json.schemaVersion, 1); assert.equal(json.events[0].cacheWriteTokens, 20); assert.equal(json.events[0].reasoningTokens, 5); assert.equal(json.events[0].firstTokenMs, 0);
        const csv = exportText(restored, 'csv'); assert.match(csv, /"costUsdMicros"/); assert.match(csv, /"toolOutputBytes"/); assert.match(csv, /"reasoningTokens"/); assert.match(csv, /"firstTokenMs"/);
        const dirty = safeSnapshot({ events: [event(1, { inputTokens: 10, cachedTokens: 8, cacheWriteTokens: 8, toolOutputBytes: -1, costUsdMicros: Infinity, reasoningTokens: 1000, outputTokens: 10, firstTokenMs: 2000, durationMs: 100, rawBody: 'PRIVATE' })], spans: [] }, 86400000, 5000);
        assert.equal(dirty.events[0].reasoningTokens, undefined); assert.equal(dirty.events[0].firstTokenMs, undefined); assert.equal(dirty.events[0].cachedTokens, undefined); assert.equal(dirty.events[0].cacheWriteTokens, undefined); assert.equal(dirty.events[0].toolOutputBytes, undefined); assert.ok(!JSON.stringify(dirty).includes('PRIVATE'));
    } finally { await history.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('Copilot first-token timing uses milliseconds and reasoning remains a subset of output', () => {
    const now = Date.now();
    const decode = (attrs, operation = 'chat') => new CopilotAdapter().decode({ traceId: '1'.repeat(32), spanId: '2'.repeat(16),
        startTime: now - 1000, endTime: now, status: { code: 1 }, attributes: { 'gen_ai.operation.name': operation,
            'gen_ai.usage.output_tokens': 100, ...attrs } }, identify)[0];
    const measured = decode({ 'gen_ai.usage.reasoning.output_tokens': 40, 'gen_ai.usage.reasoning_tokens': 90, 'copilot_chat.time_to_first_token': 125.5 });
    assert.equal(measured.reasoningTokens, 40); assert.equal(measured.firstTokenMs, 125.5); assert.equal(measured.outputTokens, 100);
    assert.equal(decode({ 'gen_ai.usage.reasoning_tokens': 0, 'copilot_chat.time_to_first_token': 0 }).reasoningTokens, 0);
    assert.equal(decode({ 'gen_ai.usage.reasoning.output_tokens': -1, 'gen_ai.usage.reasoning_tokens': 50 }).reasoningTokens, undefined, 'An invalid canonical field does not silently select a different measurement.');
    for (const invalid of [-1, Infinity, 'PRIVATE', 1001]) assert.equal(decode({ 'copilot_chat.time_to_first_token': invalid }).firstTokenMs, undefined);
    assert.equal(decode({ 'gen_ai.usage.reasoning.output_tokens': 101 }).reasoningTokens, undefined);
    assert.equal(decode({ 'copilot_chat.time_to_first_token': 5 }, 'execute_tool').firstTokenMs, undefined);
    assert.equal(decode({}).firstTokenMs, undefined);
});

test('reasoning coverage and first-token distributions do not inflate output or request counts', () => {
    const records = [event(1, { adapter: 'copilot', inputTokens: 10, outputTokens: 100, reasoningTokens: 40, firstTokenMs: 100 }),
        event(2, { adapter: 'copilot', inputTokens: 90, outputTokens: 900, reasoningTokens: 0, firstTokenMs: 300 }),
        event(3, { outputTokens: 10000 }), event(4, { reasoningTokens: 20 }), event(5, { kind: 'api', reasoningTokens: 999, firstTokenMs: 999 })];
    const d = usageDiagnostics(records);
    assert.equal(d.reasoningTokens, 60); assert.equal(d.reasoningSamples, 3); assert.equal(d.reasoningShare, 4); assert.equal(d.reasoningShareSamples, 2);
    assert.equal(d.models.find(g => g.adapter === 'copilot').outputTokens, 1000); assert.equal(d.models.find(g => g.adapter === 'claude').measuredResponses, 0);
    assert.equal(d.firstToken.samples, 2); assert.equal(d.firstToken.median, 200); assert.equal(d.firstToken.p95, 300);
    assert.equal(d.models.find(g => g.adapter === 'copilot').firstToken.median, 200);
    assert.equal(usageDiagnostics([event(1, { outputTokens: 0, reasoningTokens: 0, firstTokenMs: 0 })]).firstToken.median, 0);
    assert.equal(usageDiagnostics([]).reasoningTokens, undefined);
});

test('cache timelines weight matched responses per provider, preserve missing intervals and stay bounded', () => {
    const start = Date.now() - 3600000;
    const records = [event(1, { timestamp: start, adapter: 'codex', inputTokens: 100, cachedTokens: 100 }),
        event(2, { timestamp: start + 1, adapter: 'codex', inputTokens: 900, cachedTokens: 0 }),
        event(3, { timestamp: start, adapter: 'copilot', inputTokens: 100, cachedTokens: 50 }),
        event(4, { timestamp: start + 3600000, adapter: 'codex', inputTokens: 100, cachedTokens: 0 }),
        event(5, { timestamp: start + 100, inputTokens: 9999 })];
    const trend = usageDiagnostics(records).cacheTimeline;
    assert.ok(trend.series.every(s => s.points.length <= 24));
    assert.equal(trend.series.find(s => s.adapter === 'codex').points[0].ratio, 10);
    assert.equal(trend.series.find(s => s.adapter === 'copilot').points[0].ratio, 50);
    assert.equal(trend.series[0].points[1].ratio, undefined, 'An unobserved interval is a gap, not a zero.');
    assert.equal(trend.series[0].points.at(-1).ratio, 0);
    assert.equal(usageDiagnostics([event(1, { inputTokens: 0, cachedTokens: 0 })]).cacheTimeline.series[0].points[0].ratio, undefined);
    assert.deepEqual(usageDiagnostics([]).cacheTimeline.series, []);
});

test('summarization outcomes keep cumulative streams separate and never infer Codex success', () => {
    const now = Date.now(), adapter = new CopilotAdapter();
    const sample = (value, end, outcome) => adapter.decode(metric(value, now + end, { sdk: true, start: now - 1000, attrs: { outcome } }), identify);
    const events = [...sample(40, 0, 'applied'), ...sample(2, 1, 'failed'), ...sample(43, 2, 'applied'), ...sample(3, 3, 'failed')];
    const d = usageDiagnostics(events);
    assert.equal(d.compactionCount, 4);
    assert.deepEqual(d.compactionOutcomes, [{ outcome: 'success', count: 3 }, { outcome: 'error', count: 1 }, { outcome: 'unknown', count: 0 }]);
    const codex = new CodexAdapter().decodeMetrics(metric(1, now, { cumulative: false, attrs: { outcome: 'applied', success: 'true' } }), identify)[0];
    assert.equal(codex.outcome, 'unknown');
    const unknown = new CopilotAdapter().decode(metric(1, now, { sdk: true, cumulative: false, attrs: { outcome: 'PRIVATE_VALUE' } }), identify)[0];
    assert.equal(unknown.outcome, 'unknown'); assert.ok(!JSON.stringify(unknown).includes('PRIVATE_VALUE'));
});
