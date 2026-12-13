// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CodexAdapter, observeFiles } = require('../out/adapters/codex');
const { ActivityStore, identity } = require('../out/model');
const { log, envelope } = require('./fixtures.cjs');
const adapter = new CodexAdapter();
const identify = identity('a'.repeat(64));

test('Codex log decoder retains selected metadata and drops content, paths and raw identities', () => {
    const events = adapter.decodeLogs(envelope([log('codex.tool_result', {
        tool_name: 'read_file', model: 'example-model', success: true, duration_ms: 0,
        'conversation.id': 'synthetic-session', 'user.email': 'synthetic@example.test',
        tool_arguments: '{"path":"/synthetic/private.env"}', output: 'SYNTHETIC_SECRET', prompt: 'PRIVATE_PROMPT',
    })]), identify);
    assert.equal(events.length, 1); assert.equal(events[0].durationMs, 0);
    assert.equal(events[0].outcome, 'success'); assert.equal(events[0].session, identify('synthetic-session'));
    const serialized = JSON.stringify(events);
    for (const value of ['synthetic-session', 'synthetic@example.test', 'private.env', 'SYNTHETIC_SECRET', 'PRIVATE_PROMPT']) assert.ok(!serialized.includes(value));
});
test('Codex event attributes take precedence over tracing names and eventName-only records remain supported', () => {
    const actual = log('codex.tool_result', { tool_name: 'read_file', success: 'true', duration_ms: '12' });
    const eventNameOnly = { ...actual, eventName: 'codex.tool_result', attributes: actual.attributes.filter(entry => entry.key !== 'event.name') };
    const emptyName = { ...actual, eventName: '' };
    const conflictingName = { ...actual, eventName: 'codex.api_request' };
    const decoded = adapter.decodeLogs(envelope([actual, eventNameOnly, emptyName, conflictingName]), identify);
    assert.equal(decoded.length, 4);
    assert.ok(decoded.every(event => event.kind === 'tool' && event.tool === 'read_file' && event.outcome === 'success' && event.durationMs === 12));
    const unknown = { ...actual, eventName: 'event synthetic:1', attributes: [] };
    assert.deepEqual(adapter.decodeLogs(envelope([unknown]), identify), []);
});
test('only completed model responses contribute reported tokens; absent counts remain unknown', () => {
    const result = adapter.decodeLogs(envelope([
        log('codex.sse_event', { kind: 'response.output_text.delta', input_token_count: 900 }),
        log('codex.sse_event', { kind: 'response.completed', input_token_count: '100', output_token_count: '20', cached_input_token_count: '40' }),
        log('codex.websocket_event', { kind: 'response.completed', input_token_count: -1, output_token_count: 'not-a-number' }),
        log('unrecognised.agent.event', { success: true }),
    ]), identify);
    assert.equal(result.length, 2); assert.equal(result[0].inputTokens, 100);
    assert.equal(result[0].outputTokens, 20); assert.equal(result[0].cachedTokens, 40);
    assert.equal(result[1].inputTokens, undefined); assert.equal(result[1].outputTokens, undefined);
    assert.equal(result[1].outcome, 'unknown');
});
test('malformed and excessive OTLP input is rejected without retaining arbitrary values', () => {
    assert.throws(() => adapter.decodeLogs({}, identify));
    assert.throws(() => adapter.decodeLogs(envelope(Array(1001).fill(log('codex.tool_result'))), identify));
    assert.deepEqual(adapter.decodeLogs(envelope([{ attributes: [], timeUnixNano: 'not-time' }]), identify), []);
    const result = adapter.decodeLogs(envelope([log('codex.tool_result', { tool_name: '<img onerror=evil>', duration_ms: Infinity })]), identify);
    assert.equal(result[0].tool, undefined); assert.equal(result[0].durationMs, undefined);
    const fallback = log('codex.tool_result', { tool_name: '/synthetic/private.env' });
    fallback.observedTimeUnixNano = fallback.timeUnixNano; fallback.timeUnixNano = '0';
    const decoded = adapter.decodeLogs(envelope([fallback]), identify);
    assert.equal(decoded.length, 1); assert.equal(decoded[0].tool, undefined);
});
test('optional hooks classify explicit files without transmitting their names or parsing shell commands', () => {
    const base = { hook_event_name: 'PostToolUse', session_id: 'synthetic-session', tool_use_id: 'synthetic-call' };
    const result = observeFiles({ ...base, tool_name: 'read_file', tool_input: { path: '/synthetic/project/.env.local' }, tool_response: 'SECRET' }, identify);
    assert.equal(result[0].fileCategory, 'sensitive-pattern'); assert.equal(result[0].operation, 'read');
    assert.ok(!JSON.stringify(result).includes('synthetic/project')); assert.ok(!JSON.stringify(result).includes('SECRET'));
    assert.deepEqual(observeFiles({ ...base, tool_name: 'Bash', tool_input: { command: 'cat /synthetic/.env', path: '.env' } }, identify), []);
    const patches = observeFiles({ ...base, tool_name: 'apply_patch', tool_input: { command: '*** Update File: src/example.ts\n*** Add File: .ssh/id.key\n' } }, identify);
    assert.deepEqual(patches.map(event => event.fileCategory), ['other', 'sensitive-pattern']);
    assert.ok(patches.every(event => event.operation === 'write'));
    const decoded = adapter.decodeHookRecords({ events: result });
    assert.equal(decoded[0].fileCategory, 'sensitive-pattern');
    assert.throws(() => adapter.decodeHookRecords({ events: [{ ...result[0], fileCategory: 'arbitrary' }] }));
});
test('retention, retries and per-receiver identity isolation stay bounded', () => {
    const store = new ActivityStore(2, 100);
    const event = { id: 'a', adapter: 'codex', kind: 'tool', timestamp: 100, outcome: 'success' };
    assert.equal(store.add([event, event], 100), 1);
    store.add([{ ...event, id: 'b' }, { ...event, id: 'c' }], 100);
    assert.deepEqual(store.snapshot(100).map(event => event.id), ['b', 'c']);
    assert.deepEqual(store.snapshot(201), []);
    assert.equal(store.add([{ ...event, timestamp: 1000000 }], 100), 0);
    assert.notEqual(identify('synthetic-session'), identity('b'.repeat(64))('synthetic-session'));
    store.clear(); assert.deepEqual(store.snapshot(100), []);
});
