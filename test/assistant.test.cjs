// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, stat, readFile, appendFile, writeFile, symlink, truncate, open } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { AssistantConfiguration } = require('../out/assistant-configuration');
const { AssistantReader } = require('../out/assistant-reader');
const { CopilotAdapter } = require('../out/adapters/copilot');
const { identity } = require('../out/model');
const identify = identity('synthetic-profile');
function span(operation = 'execute_tool', extra = {}) {
    const now = Date.now();
    return { _spanContext: { traceId: '1'.repeat(32), spanId: '2'.repeat(16) }, name: 'PRIVATE_PROMPT',
        startTime: [Math.floor((now - 100) / 1000), ((now - 100) % 1000) * 1e6], endTime: [Math.floor(now / 1000), (now % 1000) * 1e6],
        status: { code: 1 }, attributes: { 'gen_ai.operation.name': operation, 'gen_ai.tool.name': 'read_file', 'gen_ai.conversation.id': 'PRIVATE_SESSION',
            'gen_ai.request.model': 'example-model', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 20, 'gen_ai.usage.cache_read.input_tokens': 40,
            'gen_ai.input.messages': 'PRIVATE_PROMPT', 'user.name': 'PRIVATE_USER', 'gen_ai.tool.call.arguments': 'PRIVATE_ARGUMENTS' }, ...extra };
}
test('assistant span decoder retains only selected measurements and pseudonymous links', () => {
    const adapter = new CopilotAdapter(); const parent = span('invoke_agent');
    const tool = span('execute_tool', { _spanContext: { traceId: '1'.repeat(32), spanId: '3'.repeat(16) }, parentSpanContext: { spanId: '2'.repeat(16) } });
    const root = adapter.decode(parent, identify)[0]; const call = adapter.decode(tool, identify)[0];
    assert.equal(root.kind, 'session'); assert.equal(root.inputTokens, undefined);
    assert.equal(call.tool, 'read_file'); assert.equal(call.durationMs, 100); assert.equal(call.outcome, 'success');
    assert.equal(adapter.snapshot()[1].parent, adapter.snapshot()[0].id);
    assert.equal(adapter.decode(tool, identify).length, 0);
    assert.ok(!JSON.stringify([root, call, adapter.snapshot()]).includes('PRIVATE_'));
    const snapshot = adapter.snapshot(); snapshot[0].name = 'modified'; assert.notEqual(adapter.snapshot()[0].name, 'modified');
});
test('only per-response token measurements count; unknown status and incomplete counts remain unknown', () => {
    const adapter = new CopilotAdapter(); const item = span('chat'); item.status = { code: 0 };
    const event = adapter.decode(item, identify)[0];
    assert.equal(event.kind, 'model'); assert.equal(event.inputTokens, 100); assert.equal(event.outputTokens, 20); assert.equal(event.cachedTokens, 40); assert.equal(event.outcome, 'unknown');
    adapter.clear(); delete item.attributes['gen_ai.usage.output_tokens']; item.attributes['gen_ai.usage.cache_read.input_tokens'] = 999;
    const incomplete = adapter.decode(item, identify)[0]; assert.equal(incomplete.outputTokens, undefined); assert.equal(incomplete.cachedTokens, undefined);
    adapter.clear(); item.attributes['error.type'] = 'PRIVATE_ERROR'; assert.equal(adapter.decode(item, identify)[0].outcome, 'error');
    for (const value of [null, {}, { ...item, endTime: undefined }, { ...item, _spanContext: { traceId: '0'.repeat(32), spanId: '2'.repeat(16) } }]) assert.deepEqual(adapter.decode(value, identify), []);
});
test('native flat file spans use millisecond times and hooks do not become tool calls', () => {
    const adapter = new CopilotAdapter(); const now = Date.now();
    const native = { ...span('execute_hook'), _spanContext: undefined, traceId: '1'.repeat(32), spanId: '2'.repeat(16), startTime: now - 10, endTime: now };
    assert.deepEqual(adapter.decode(native, identify), []); assert.equal(adapter.snapshot().length, 1);
    adapter.clear(); native.attributes['gen_ai.operation.name'] = 'unrecognized'; assert.deepEqual(adapter.decode(native, identify), []); assert.equal(adapter.snapshot().length, 0);
});
function environment(directory, options = {}) {
    const values = new Map([['unrelated.setting', 'keep']]); const secrets = new Map(); let calls = 0;
    const settings = {
        inspect(key) { return key.startsWith('github.copilot.chat.otel.') ? { globalValue: values.get(key), ...options.scope } : undefined; },
        get(key) { return options.effective ? options.effective(key, values.get(key)) : values.get(key); },
        async update(key, value) { calls++; if (calls === options.failAt) { if (options.writeBeforeFailure) values.set(key, value); throw new Error('synthetic denial'); } if (value === undefined) values.delete(key); else values.set(key, value); },
    };
    const vault = { get: async key => secrets.get(key), store: async (key, value) => { if (options.secretDenied) throw new Error('synthetic keyring'); secrets.set(key, value); }, delete: async key => secrets.delete(key) };
    return { app: new AssistantConfiguration(settings, vault, directory, options.env || {}), values, secrets, settings, vault };
}
async function temporary(run) {
    const directory = await mkdtemp(join(tmpdir(), 'agent-assistant-'));
    try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
test('local assistant setup creates a private file, preserves unrelated settings and restores the exact original overrides', () => temporary(async directory => {
    const { app, values } = environment(directory); values.set('github.copilot.chat.otel.enabled', false);
    assert.deepEqual((await app.status()).supported, ['editor']);
    await app.apply('editor'); const first = await app.capturePath();
    assert.equal(values.get('github.copilot.chat.otel.captureContent'), false); assert.equal(values.get('github.copilot.chat.otel.captureIdentity'), false);
    assert.equal(values.get('github.copilot.chat.otel.exporterType'), 'file'); assert.equal(await readFile(first, 'utf8'), '');
    if (process.platform !== 'win32') assert.equal((await stat(first)).mode & 0o777, 0o600);
    await app.apply('editor'); assert.notEqual(await app.capturePath(), first);
    await app.restore(); assert.equal(values.get('github.copilot.chat.otel.enabled'), false);
    assert.equal(values.has('github.copilot.chat.otel.outfile'), false); assert.equal(values.get('unrelated.setting'), 'keep');
    assert.equal((await app.status()).managed, false); assert.equal((await stat(first)).isFile(), true);
}));
test('external edits, unsupported modes, scope and environment overrides do not get overwritten', () => temporary(async directory => {
    const { app, values } = environment(directory); await assert.rejects(app.apply('agentHost'), /not supported/);
    await app.apply('editor'); values.set('github.copilot.chat.otel.outfile', 'outside.jsonl');
    assert.equal((await app.status()).conflict, true); await assert.rejects(app.restore(), /changed outside/); await assert.rejects(app.capturePath(), /changed outside/);
    assert.equal(values.get('github.copilot.chat.otel.outfile'), 'outside.jsonl');
    for (const options of [{ scope: { workspaceValue: true } }, { scope: { policyValue: true } }, { env: { COPILOT_OTEL_CAPTURE_CONTENT: 'true' } }, { env: { OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'true' } }]) {
        const isolated = environment(join(directory, String(Math.random())), options); await assert.rejects(isolated.app.apply('editor'), /override/);
        assert.equal(isolated.secrets.size, 0); assert.equal(isolated.values.size, 1);
    }
}));
test('failed settings or secret writes roll back without losing the original configuration', () => temporary(async directory => {
    for (const options of [{ failAt: 3 }, { failAt: 3, writeBeforeFailure: true }, { secretDenied: true }]) {
        const { app, values, secrets } = environment(join(directory, String(options.failAt || 'secret')), options);
        await assert.rejects(app.apply('editor')); assert.equal(values.size, 1); assert.equal(secrets.size, 0);
    }
}));
test('cross-window configuration operations are serialized', () => temporary(async directory => {
    const env = environment(directory); const original = env.settings.update; let release; let entered;
    const wait = new Promise(resolve => { release = resolve; }); const started = new Promise(resolve => { entered = resolve; });
    env.settings.update = async (...args) => { entered(); await wait; return original(...args); };
    const first = env.app.apply('editor'); await started;
    const other = new AssistantConfiguration(env.settings, env.vault, directory, {});
    await assert.rejects(other.apply('editor'), /Another assistant setup/); release(); await first; await env.app.restore();
}));
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await delay(10); } assert.fail('Timed out waiting for synthetic reader'); }
test('reader follows new complete JSON lines, handles partial UTF-8 and rejects malformed or excessive records', () => temporary(async directory => {
    const path = join(directory, 'activity.jsonl'); await writeFile(path, '{"old":true}\n');
    const values = []; const errors = []; const reader = new AssistantReader(path, value => values.push(value), message => errors.push(message), 5);
    try {
        await reader.start(); await delay(15); assert.equal(values.length, 0);
        const bytes = Buffer.from('{"text":"é"}\n'); const split = bytes.indexOf(Buffer.from('é')) + 1;
        await appendFile(path, bytes.subarray(0, split)); await delay(15); assert.equal(values.length, 0);
        await appendFile(path, bytes.subarray(split)); await until(() => values.length === 1); assert.equal(values[0].text, 'é');
        await appendFile(path, 'malformed\n' + 'x'.repeat(70000) + '\n{"valid":true}\n');
        await until(() => values.length === 2); assert.equal(values[1].valid, true); assert.deepEqual(errors, []);
        await truncate(path); await delay(20); await appendFile(path, '{"rotated":true}\n'); await until(() => values.length === 3);
        await reader.stop(); await appendFile(path, '{"stopped":true}\n'); await delay(20); assert.equal(values.length, 3);
    } finally { await reader.stop(); }
}));
test('reader rejects symlinks and oversized files with a bounded error and no content disclosure', () => temporary(async directory => {
    const path = join(directory, 'data'); await writeFile(path, 'PRIVATE_CONTENT');
    if (process.platform !== 'win32') {
        const link = join(directory, 'link'); await symlink(path, link);
        const reader = new AssistantReader(link, () => assert.fail('Unexpected content'), () => {}, 5);
        await assert.rejects(reader.start()); await reader.stop();
    }
    const file = await open(path, 'w'); await file.truncate(16 * 1024 * 1024 + 1); await file.close();
    const errors = []; const reader = new AssistantReader(path, () => assert.fail('Unexpected content'), message => errors.push(message), 5);
    await reader.start(); assert.equal(reader.running, false); assert.match(errors[0], /16 MiB/); await reader.stop();
}));

test('corrupt assistant backups never redirect reads or settings restoration', () => temporary(async directory => {
    const { app, secrets } = environment(directory);
    secrets.set('agent-usage-meter.assistant.configuration.v1', JSON.stringify({ mode: 'editor', path: '/synthetic/private.jsonl', original: {}, desired: {} }));
    await assert.rejects(app.status(), /backup is unavailable or invalid/); await assert.rejects(app.capturePath(), /backup is unavailable or invalid/);
}));
