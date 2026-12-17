// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { spawn } = require('node:child_process');
const { CursorConfiguration, configureCursor, validateCursorOptions } = require('../out/cursor-configuration');
const { observeCursor, CursorAdapter, cursorHookEvents } = require('../out/adapters/cursor');
const { CodexAdapter } = require('../out/adapters/codex');
const { LocalReceiver } = require('../out/receiver');
const { ActivityStore, identity } = require('../out/model');
const { safeSnapshot } = require('../out/history-data');
const { ProviderCollection } = require('../out/collection');
const { providerIds } = require('../out/providers');
const { defaults } = require('../out/preferences');

const identify = identity('a'.repeat(64));
const fixture = values => ({ hook_event_name: 'postToolUse', conversation_id: 'synthetic-session', generation_id: 'synthetic-turn', tool_use_id: 'synthetic-call', tool_name: 'Read', duration: 0, model_id: 'synthetic-model', cwd: '/project', tool_input: { file_path: 'src/main.ts' }, ...values });
const options = path => ({ path, files: false, fileNames: false, domains: false });
const command = "node '/synthetic/aum/cursor-hook.cjs' --config '/synthetic/aum/receiver.json'";
const vault = () => { const data = new Map(); return { data, get: async key => data.get(key), store: async (key, value) => { data.set(key, value); }, delete: async key => { data.delete(key); } }; };
async function temp(run) { const directory = await mkdtemp(join(tmpdir(), 'aum-cursor-')); try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); } }
function hook(config, input) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [resolvePath(), '--config', config], { stdio: ['pipe', 'pipe', 'pipe'] }); let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject); child.on('exit', code => resolve({ code, stdout, stderr })); child.stdin.on('error', () => {}); child.stdin.end(input);
    });
}
const resolvePath = () => resolve(__dirname, '../dist/cursor-hook.cjs');

test('Cursor uses documented completion hooks and keeps model billing and approvals unknown', () => {
    const now = Date.now(); const records = observeCursor(fixture({ prompt: 'SYNTHETIC_PRIVATE', user_email: 'SYNTHETIC_PRIVATE', transcript_path: 'SYNTHETIC_PRIVATE', tool_output: 'SYNTHETIC_PRIVATE', input_tokens: 10000 }), identify, now);
    assert.equal(records.length, 1); assert.equal(records[0].adapter, 'cursor'); assert.equal(records[0].kind, 'tool'); assert.equal(records[0].outcome, 'success'); assert.equal(records[0].durationMs, 0);
    assert.equal(records[0].session, identify('synthetic-session')); assert.equal(records[0].inputTokens, undefined); assert.equal(records[0].decision, undefined);
    assert.ok(!JSON.stringify(records).includes('SYNTHETIC_PRIVATE'));
    assert.equal(observeCursor(fixture(), identify, now + 1000)[0].id, records[0].id, 'Repeated completion for the same call deduplicates independently of delivery time.');
    const missing = observeCursor(fixture({ duration: undefined }), identify, now)[0]; assert.equal(missing.durationMs, undefined);
    for (const hook_event_name of ['preToolUse', 'beforeReadFile', 'afterAgentResponse', 'afterAgentThought', 'PostToolUse']) assert.deepEqual(observeCursor(fixture({ hook_event_name }), identify), []);
});

test('Cursor failures, session identity and pre-compaction measurements have distinct meanings', () => {
    const failure = observeCursor(fixture({ hook_event_name: 'postToolUseFailure', failure_type: 'permission_denied', error_message: 'SYNTHETIC_PRIVATE' }), identify)[0];
    assert.equal(failure.outcome, 'error'); assert.equal(failure.decision, undefined); assert.ok(!JSON.stringify(failure).includes('SYNTHETIC_PRIVATE'));
    const session = observeCursor(fixture({ hook_event_name: 'sessionStart' }), identify)[0]; assert.equal(session.kind, 'session');
    const compact = observeCursor(fixture({ hook_event_name: 'preCompact', trigger: 'auto', context_tokens: 120000, context_usage_percent: 85 }), identify)[0];
    assert.equal(compact.compactionCount, 1); assert.equal(compact.preTokens, 120000); assert.equal(compact.postTokens, undefined); assert.equal(compact.outcome, 'unknown');
    assert.notEqual(compact.id, failure.id); assert.equal(compact.session, session.session);
});

test('Cursor target collection is explicit, opt-in and portable across Unix and Windows paths', () => {
    const now = Date.now(); const enabled = { files: true, fileNames: true, domains: true };
    for (const [cwd, path, expected] of [['/project', '../.ssh/config', '/.ssh/config'], ['C:\\project', '..\\.ssh\\config', 'C:/.ssh/config']]) {
        const records = observeCursor(fixture({ cwd, tool_input: { file_path: path, url: 'https://docs.example.test/path?secret=SYNTHETIC_PRIVATE' } }), identify, now, enabled);
        const file = records.find(e => e.kind === 'file'); assert.equal(file.filePath, expected); assert.equal(file.fileCategory, 'sensitive-pattern'); assert.equal(file.adapter, 'cursor');
        assert.equal(records.find(e => e.kind === 'web').domain, 'docs.example.test'); assert.ok(!JSON.stringify(records).includes('SYNTHETIC_PRIVATE'));
    }
    assert.equal(observeCursor(fixture(), identify, now, { files: true }).find(e => e.kind === 'file').filePath, undefined);
    assert.equal(observeCursor(fixture({ tool_name: 'Shell', tool_input: { command: 'cat .env', path: '.env' } }), identify, now, enabled).length, 1);
    assert.equal(observeCursor(fixture({ hook_event_name: 'postToolUseFailure' }), identify, now, enabled).length, 1);
});

test('Cursor receiver independently validates the sanitized envelope and target consent', () => {
    const adapter = new CursorAdapter(); const records = observeCursor(fixture(), identify, Date.now(), { files: true, fileNames: true });
    assert.equal(adapter.decodeHookRecords({ events: records }).length, 1);
    adapter.setObservation({ files: true }); assert.equal(adapter.decodeHookRecords({ events: records }).find(e => e.kind === 'file').filePath, undefined);
    adapter.setObservation({ files: true, fileNames: true }); assert.equal(adapter.decodeHookRecords({ events: records }).find(e => e.kind === 'file').filePath, '/project/src/main.ts');
    assert.deepEqual(adapter.decodeHookRecords({ events: [{ ...records[0], adapter: 'codex' }, { ...records[0], kind: 'model', inputTokens: 999 }] }), []);
    const safe = adapter.decodeHookRecords({ events: [{ ...records[0], prompt: 'SYNTHETIC_PRIVATE', inputTokens: 999 }] }); assert.equal(safe[0].inputTokens, undefined); assert.ok(!JSON.stringify(safe).includes('SYNTHETIC_PRIVATE'));
    assert.throws(() => adapter.decodeHookRecords({ events: Array(101).fill(records[0]) }));
    assert.deepEqual(adapter.decodeLogs({}), []);
});

test('Cursor hooks preserve user configuration and reject incompatible schemas or duplicate monitoring', () => {
    const source = JSON.stringify({ version: 1, custom: true, hooks: { postToolUse: [{ command: 'synthetic-audit', matcher: 'Read' }], stop: [{ command: 'synthetic-stop' }] } });
    const result = JSON.parse(configureCursor(source, command));
    assert.equal(result.custom, true); assert.equal(result.hooks.postToolUse.length, 2); assert.equal(result.hooks.stop[0].command, 'synthetic-stop');
    assert.deepEqual(Object.keys(result.hooks).filter(key => key !== 'stop').sort(), [...cursorHookEvents].sort());
    assert.ok(!Object.keys(result.hooks).some(key => /^before|^preTool/.test(key)));
    assert.throws(() => configureCursor(JSON.stringify(result), command), /already configured/);
    for (const source of ['[]', '{', '{"version":2}', '{"version":1,"hooks":{"postToolUse":{}}}']) assert.throws(() => configureCursor(source, command));
    assert.throws(() => validateCursorOptions({ ...options('hooks.json') })); assert.throws(() => validateCursorOptions({ ...options('/synthetic/settings.json') }));
});

test('Cursor setup backs up and restores exact originals, including a previously missing file', async () => temp(async directory => {
    const path = join(directory, 'hooks.json'); const secrets = vault(); const configuration = new CursorConfiguration(secrets, join(directory, 'storage'));
    assert.equal((await configuration.status()).managed, false);
    await configuration.apply(options(path), command); assert.equal((await configuration.status(command)).configured, true);
    assert.equal((await configuration.status(command + ' changed')).configured, false, 'A changed helper destination requires reapplying setup.');
    assert.deepEqual(await configuration.observationOptions(), { files: false, fileNames: false, domains: false }, 'Helper configuration excludes the hooks-file path.');
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    await configuration.restore(); await assert.rejects(readFile(path), { code: 'ENOENT' }); assert.equal(secrets.data.size, 0);
    const original = '{"version":1,"hooks":{"stop":[{"command":"synthetic-stop"}]}}\n'; await writeFile(path, original);
    await configuration.apply({ ...options(path), files: true, fileNames: true }, command);
    await configuration.apply(options(path), command); assert.equal(JSON.parse(await readFile(path, 'utf8')).hooks.postToolUse.length, 1);
    await configuration.restore(); assert.equal(await readFile(path, 'utf8'), original);
}));

test('Cursor external edits, concurrent setup, locked secrets and symlinks do not overwrite configuration', async () => temp(async directory => {
    const path = join(directory, 'hooks.json'); const secrets = vault(); const configuration = new CursorConfiguration(secrets, join(directory, 'storage'));
    const original = '{"version":1}'; await writeFile(path, original); await configuration.apply(options(path), command);
    const edited = (await readFile(path, 'utf8')).replace('"version": 1', '"version": 1, "external": true'); await writeFile(path, edited);
    assert.equal((await configuration.status()).conflict, true); await assert.rejects(configuration.restore(), /outside/); await assert.rejects(configuration.apply(options(path), command), /outside/); assert.equal(await readFile(path, 'utf8'), edited);
    const locked = new CursorConfiguration({ ...vault(), get: async () => { throw Error('SYNTHETIC_PRIVATE'); } }, join(directory, 'storage'));
    await assert.rejects(locked.apply(options(path), command), /secret storage/); assert.equal(await readFile(path, 'utf8'), edited);
    const second = join(directory, 'second', 'hooks.json'); const fresh = new CursorConfiguration(vault(), join(directory, 'storage'));
    const raced = await Promise.allSettled([fresh.apply(options(second), command), fresh.apply(options(second), command)]); assert.ok(raced.some(r => r.status === 'fulfilled')); assert.equal(JSON.parse(await readFile(second, 'utf8')).hooks.postToolUse.length, 1);
    if (process.platform !== 'win32') { const link = join(directory, 'linked', 'hooks.json'); await mkdir(join(directory, 'linked')); await symlink(path, link); await assert.rejects(new CursorConfiguration(vault(), join(directory, 'other-storage')).apply(options(link), command), /Symbolic-link/); }
}));

test('Cursor uses an independent credential and the packaged hook sends sanitized metadata only', async () => temp(async directory => {
    const token = 'b'.repeat(64); const store = new ActivityStore(); const adapter = new CursorAdapter(); adapter.setObservation({ files: true, fileNames: true, domains: true });
    const receiver = new LocalReceiver(adapter, store, token, () => {}); const codex = new LocalReceiver(new CodexAdapter(), new ActivityStore(), 'a'.repeat(64), () => {});
    await receiver.start(0); await codex.start(0);
    try {
        const post = (endpoint, credential) => fetch(endpoint + '/v1/hooks', { method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }, body: '{"events":[]}' });
        assert.equal((await post(receiver.endpoint, 'a'.repeat(64))).status, 401); assert.equal((await post(codex.endpoint, token)).status, 401);
        const config = join(directory, 'receiver.json'); await writeFile(config, JSON.stringify({ endpoint: receiver.endpoint, token, files: true, fileNames: true, domains: true }));
        const result = await hook(config, JSON.stringify(fixture({ tool_input: { path: 'src/main.ts', url: 'https://docs.example.test/path?secret=SYNTHETIC_PRIVATE' }, tool_output: 'SYNTHETIC_PRIVATE', user_email: 'SYNTHETIC_PRIVATE' })));
        assert.deepEqual(result, { code: 0, stdout: '{}', stderr: '' });
        assert.equal(store.snapshot().filter(e => e.kind === 'tool').length, 1); assert.equal(store.snapshot().find(e => e.kind === 'web').domain, 'docs.example.test'); assert.ok(!JSON.stringify(store.snapshot()).includes('SYNTHETIC_PRIVATE'));
        for (const value of ['{', 'x'.repeat(262145)]) assert.deepEqual(await hook(config, value), { code: 0, stdout: '{}', stderr: '' });
        await writeFile(config, JSON.stringify({ endpoint: 'https://example.test', token })); assert.deepEqual(await hook(config, '{}'), { code: 0, stdout: '{}', stderr: '' });
        await rm(config); assert.deepEqual(await hook(config, '{}'), { code: 0, stdout: '{}', stderr: '' });
    } finally { await receiver.stop(); await codex.stop(); }
}));

test('per-provider target consent and retained Cursor events remain isolated through persistence', () => {
    const store = new ActivityStore(); const now = Date.now(); const cursor = observeCursor(fixture(), identify, now, { files: true, fileNames: true });
    const codex = { ...cursor.find(e => e.kind === 'file'), id: identify('codex-target'), adapter: 'codex' };
    store.add([...cursor, codex]); store.redactTargets({}, 'cursor');
    assert.equal(store.snapshot().find(e => e.adapter === 'codex').filePath, codex.filePath); assert.equal(store.snapshot().find(e => e.adapter === 'cursor' && e.kind === 'file').filePath, undefined);
    const restored = safeSnapshot({ events: store.snapshot(), spans: [] }, 86400000, 100); assert.equal(restored.events.filter(e => e.adapter === 'cursor').length, 2);
});

test('Cursor lifecycle joins collection without starting or stopping other integrations', async () => {
    const calls = []; const integrations = Object.fromEntries(providerIds.map(id => [id, { running: () => false, status: async () => ({ configured: true, conflict: false }), start: async () => calls.push('start:' + id), stop: async () => calls.push('stop:' + id) }]));
    const collection = new ProviderCollection(integrations); await collection.start('cursor'); assert.deepEqual(calls, ['start:cursor']); await collection.stop('cursor'); assert.deepEqual(calls, ['start:cursor', 'stop:cursor']);
    assert.equal(new Set([defaults.port, defaults.claudePort, defaults.cursorPort]).size, 3);
});
