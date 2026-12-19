// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { ClaudeAdapter } = require('../out/adapters/claude');
const { ClaudeConfiguration, configureClaude, validateClaudeOptions } = require('../out/claude-configuration');
const { ActivityStore, identity } = require('../out/model');
const { LocalReceiver } = require('../out/receiver');
const { safeSnapshot } = require('../out/history-data');
const { usageSummary } = require('../out/activity');
const { log, envelope } = require('./fixtures.cjs');
const token = 'b'.repeat(64), identify = identity(token), adapter = new ClaudeAdapter();
function payload(records) {
    const value = envelope(records);
    value.resourceLogs[0].resource = { attributes: [{ key: 'service.name', value: { stringValue: 'claude-code' } }] };
    value.resourceLogs[0].scopeLogs[0].scope = { name: 'com.anthropic.claude_code' };
    return value;
}
const record = (name, values) => ({ ...log(name, values), eventName: name });
async function fixture(run) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'agent-usage-meter-claude-'));
    const path = join(dir, 'user', 'settings.json'); const vault = new Map();
    const secrets = { async get(k) { return vault.get(k); }, async store(k, v) { vault.set(k, v); }, async delete(k) { vault.delete(k); } };
    try { await run({ dir, path, secrets, vault, config: new ClaudeConfiguration(secrets, join(dir, 'storage')) }); }
    finally { await fs.rm(dir, { recursive: true, force: true }); }
}
test('Claude logs normalize cache-inclusive input, tool outcomes, terminal errors and decisions without retaining content or identities', () => {
    const events = adapter.decodeLogs(payload([
        record('api_request', { 'session.id': 'SYNTHETIC_SESSION', input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, cache_creation_tokens: 30, model: 'example-model', prompt: 'SYNTHETIC_SECRET', 'user.email': 'private@example.test', 'host.name': 'SYNTHETIC_MACHINE' }),
        record('tool_result', { tool_name: 'Read', success: 'false', duration_ms: 12, tool_input: '/synthetic/private.env', error: 'SYNTHETIC_SECRET' }),
        record('tool_decision', { tool_name: 'Write', decision: 'reject' }),
        record('tool_decision', { tool_name: 'Read', decision: 'accept' }),
        record('api_error', { status_code: 429, attempt: 3, error: 'SYNTHETIC_SECRET' }),
        record('assistant_response', { response: 'SYNTHETIC_SECRET' }),
        record('user_prompt', { prompt: 'SYNTHETIC_SECRET' }),
    ]), identify);
    assert.equal(events.length, 6);
    const model = events.find(e => e.kind === 'model'); assert.equal(model.inputTokens, 180); assert.equal(model.outputTokens, 20); assert.equal(model.cachedTokens, 50);
    const api = events.find(e => e.kind === 'api' && e.outcome === 'success'); assert.notEqual(api.id, model.id); assert.equal(api.session, model.session);
    const tool = events.find(e => e.kind === 'tool'); assert.equal(tool.outcome, 'error'); assert.equal(tool.durationMs, 12);
    assert.deepEqual(events.filter(e => e.kind === 'decision').map(e => e.decision), ['denied', 'approved']);
    const failed = events.find(e => e.kind === 'api' && e.outcome === 'error'); assert.equal(failed.httpStatus, 429); assert.equal(failed.attempt, 3);
    for (const value of ['SYNTHETIC_', 'private@example', 'private.env']) assert.ok(!JSON.stringify(events).includes(value));
    const store = new ActivityStore(); assert.equal(store.add(events), 6); assert.equal(store.add(events), 0);
    assert.equal(safeSnapshot({ events, spans: [] }, 86400000, 5000).events.length, 6);
    assert.equal(usageSummary(events, 'claude').tokens, 200); assert.equal(usageSummary(events, 'claude').warnings, undefined);
});
test('Claude accepts namespaced event names and body names, ignores foreign logs, and bounds malformed envelopes', () => {
    const unscoped = envelope([{ ...record('tool_result', { success: true }), eventName: 'claude_code.tool_result' }]);
    assert.equal(adapter.decodeLogs(unscoped, identify).length, 1);
    unscoped.resourceLogs[0].scopeLogs[0].logRecords[0].eventName = 'source location';
    unscoped.resourceLogs[0].scopeLogs[0].logRecords[0].body = { stringValue: 'claude_code.tool_result' };
    assert.equal(adapter.decodeLogs(unscoped, identify).length, 1);
    assert.deepEqual(adapter.decodeLogs(envelope([record('codex.tool_result', { success: true })]), identify), []);
    assert.deepEqual(adapter.decodeLogs(payload([record('unknown', { tool_input: 'PRIVATE' })]), identify), []);
    assert.throws(() => adapter.decodeLogs({ resourceLogs: Array(65).fill({}) }, identify));
    const excessive = payload([]); excessive.resourceLogs[0].scopeLogs[0].logRecords = Array(1001).fill({});
    assert.throws(() => adapter.decodeLogs(excessive, identify)); assert.throws(() => adapter.decodeHookRecords({ events: [] }));
});
test('Claude missing and invalid token components stay unknown; complete zero remains measured', () => {
    const events = adapter.decodeLogs(payload([
        record('api_request', { input_tokens: 10, output_tokens: 2 }),
        record('api_request', { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }),
        record('api_request', { input_tokens: 1e12, output_tokens: 0, cache_read_tokens: 1e12, cache_creation_tokens: 1e12 }),
        record('api_request', { input_tokens: 1, output_tokens: 1, cache_read_tokens: 'not-a-count', cache_creation_tokens: 0 }),
    ]), identify).filter(e => e.kind === 'model');
    assert.equal(events[0].inputTokens, undefined); assert.equal(events[1].inputTokens, 0); assert.equal(events[2].inputTokens, undefined); assert.equal(events[3].inputTokens, undefined);
    assert.equal(usageSummary(events).responses, 1); assert.equal(usageSummary(events).tokens, 0);
});
test('Claude setup preserves unrelated settings, routes only local logs and restores the exact original file', async () => fixture(async ({ path, config, vault }) => {
    await fs.mkdir(join(path, '..'), { recursive: true });
    const original = JSON.stringify({ permissions: { deny: ['Read(.env)'] }, env: { CUSTOM: 'keep', OTEL_LOG_USER_PROMPTS: '1', OTEL_LOG_RAW_API_BODIES: 'file:/synthetic/private', OTEL_EXPORTER_OTLP_HEADERS: 'PRIVATE_REMOTE' }, otelHeadersHelper: '/synthetic/helper' }, null, 4);
    await fs.writeFile(path, original);
    await config.apply({ path }, 'http://127.0.0.1:4821', token);
    const configured = JSON.parse(await fs.readFile(path, 'utf8'));
    assert.deepEqual(configured.permissions, { deny: ['Read(.env)'] }); assert.equal(configured.env.CUSTOM, 'keep');
    assert.equal(configured.otelHeadersHelper, undefined);
    assert.equal(configured.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://127.0.0.1:4821/v1/logs');
    assert.equal(configured.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS, 'Authorization=Bearer ' + token);
    for (const key of ['OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_TOOL_CONTENT']) assert.equal(configured.env[key], '0');
    assert.equal(configured.env.OTEL_LOG_RAW_API_BODIES, ''); assert.equal(configured.env.OTEL_EXPORTER_OTLP_HEADERS, '');
    assert.equal(configured.env.OTEL_METRICS_EXPORTER, 'none'); assert.equal(configured.env.OTEL_TRACES_EXPORTER, 'none');
    assert.equal(configured.env.DISABLE_TELEMETRY, '1'); assert.equal(configured.env.DISABLE_ERROR_REPORTING, '1');
    assert.equal((await config.status()).conflict, false); assert.equal(vault.size, 1);
    await config.apply({ path }, 'http://127.0.0.1:4822', 'c'.repeat(64));
    await config.restore(); assert.equal(await fs.readFile(path, 'utf8'), original); assert.equal(vault.size, 0);
}));
test('Claude setup rejects external edits, symlinks, oversized files and inaccessible secret storage without overwriting settings', async () => fixture(async ({ path, dir, config }) => {
    await config.apply({ path }, 'http://127.0.0.1:4821', token);
    await fs.appendFile(path, '\n '); assert.equal((await config.status()).conflict, false);
    const edited = JSON.parse(await fs.readFile(path, 'utf8')); edited.env.OTEL_LOG_USER_PROMPTS = '1'; await fs.writeFile(path, JSON.stringify(edited));
    assert.equal((await config.status()).conflict, true);
    await assert.rejects(config.restore(), /outside/); await assert.rejects(config.apply({ path }, 'http://127.0.0.1:4821', token), /outside/);
    await fs.unlink(path); const target = join(dir, 'target.json'); await fs.writeFile(target, '{}'); await fs.symlink(target, path);
    await assert.rejects(config.apply({ path }, 'http://127.0.0.1:4821', token), /Symbolic-link/); assert.equal(await fs.readFile(target, 'utf8'), '{}');
    await fs.unlink(path); await fs.writeFile(path, ' '.repeat(65537));
    await assert.rejects(config.apply({ path }, 'http://127.0.0.1:4821', token), /64 KiB/);
    await fs.writeFile(path, '{}'); const denied = new ClaudeConfiguration({ async get() { throw new Error('PRIVATE'); } }, join(dir, 'other-storage'));
    await assert.rejects(denied.apply({ path }, 'http://127.0.0.1:4821', token), /secret storage/); assert.equal(await fs.readFile(path, 'utf8'), '{}');
    assert.throws(() => configureClaude('{}', 'https://example.test', token)); assert.throws(() => configureClaude('{', 'http://127.0.0.1:4821', token));
    assert.throws(() => validateClaudeOptions({ path: './settings.json' }));
}));
test('Claude setup serializes concurrent writers and can remove a settings file created by setup', async () => fixture(async ({ path, config, secrets, dir }) => {
    const results = await Promise.allSettled([config.apply({ path }, 'http://127.0.0.1:4821', token), new ClaudeConfiguration(secrets, join(dir, 'storage')).apply({ path }, 'http://127.0.0.1:4822', token)]);
    assert.ok(results.some(r => r.status === 'fulfilled')); await config.restore();
    await assert.rejects(fs.stat(path), { code: 'ENOENT' });
}));
test('Claude receiver uses separate credentials and normalizes a real local HTTP exchange', async () => {
    const store = new ActivityStore(); const server = new LocalReceiver(adapter, store, token, () => {});
    try {
        await server.start(0);
        const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };
        const body = JSON.stringify(payload([record('tool_result', { tool_name: 'Read', success: true, duration_ms: 3 })]));
        assert.equal((await fetch(server.endpoint + '/v1/logs', { method: 'POST', headers, body })).status, 200);
        assert.equal(store.snapshot()[0].adapter, 'claude');
        assert.equal((await fetch(server.endpoint + '/v1/logs', { method: 'POST', headers: { ...headers, authorization: 'Bearer ' + 'a'.repeat(64) }, body })).status, 401);
        assert.equal((await fetch(server.endpoint + '/v1/logs', { method: 'POST', headers: { ...headers, origin: 'https://example.test' }, body })).status, 403);
        assert.equal(store.snapshot().length, 1);
    } finally { await server.stop(); }
});

 test('a saved recovery backup never claims settings were applied when the file is unchanged', async () => fixture(async ({ path, dir, secrets, vault }) => {
    await fs.mkdir(join(path, '..'), { recursive: true }); await fs.writeFile(path, '{}');
    const uncertain = { ...secrets, async store(key, value) { vault.set(key, value); throw new Error('synthetic interrupted storage'); } };
    const config = new ClaudeConfiguration(uncertain, join(dir, 'storage'));
    await assert.rejects(config.apply({ path }, 'http://127.0.0.1:4821', token), /secret storage/);
    const status = await config.status(); assert.equal(status.managed, true); assert.equal(status.configured, false);
    assert.equal(await fs.readFile(path, 'utf8'), '{}'); await config.restore();
}));
