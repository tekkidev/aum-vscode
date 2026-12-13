// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CodexAdapter, observeTargets } = require('../out/adapters/codex');
const { ActivityStore, identity } = require('../out/model');
const { log, envelope } = require('./fixtures.cjs');
const identify = identity('a'.repeat(64));
const base = { hook_event_name: 'PostToolUse', session_id: 'synthetic-session', tool_use_id: 'synthetic-call', cwd: '/synthetic/project' };
const observe = (tool, input, options = {}, overrides = {}) => observeTargets({ ...base, ...overrides, tool_name: tool, tool_input: input }, identify, Date.now(), options);

test('target details are opt-in at both the helper and receiving adapter', () => {
    const input = { path: '/synthetic/project/docs/start.md', url: 'https://docs.example.test/private?token=SECRET' };
    const basic = observe('read_file', input);
    assert.equal(basic.length, 1); assert.equal(basic[0].fileType, 'documentation'); assert.equal(basic[0].filePath, undefined);
    const details = observe('read_file', input, { fileNames: true, domains: true });
    assert.equal(details[0].filePath, 'docs/start.md'); assert.equal(details[1].domain, 'docs.example.test');
    const adapter = new CodexAdapter();
    const hidden = adapter.decodeHookRecords({ events: details });
    assert.equal(hidden.length, 1); assert.equal(hidden[0].filePath, undefined);
    adapter.setObservation({ fileNames: true, domains: true });
    const decoded = adapter.decodeHookRecords({ events: details });
    assert.equal(decoded.length, 2); assert.equal(decoded[0].filePath, 'docs/start.md');
    const serialized = JSON.stringify(decoded);
    for (const value of ['/synthetic', 'private?', 'SECRET', 'synthetic-session']) assert.ok(!serialized.includes(value));
});

test('absolute, outside, sensitive and control-containing paths are never reported as names', () => {
    for (const path of ['/outside/project/secret.txt', '../../secret.txt', '.env.local', '.ssh/id_rsa', 'id_ed25519', 'docs/\u202esecret.md', 'docs/<img>.md']) {
        const result = observe('read_file', { path }, { fileNames: true });
        assert.equal(result[0].filePath, undefined, path);
    }
    assert.equal(observe('read_file', { path: 'notes.txt' }, { fileNames: true }, { cwd: '/synthetic/.ssh' })[0].fileCategory, 'sensitive-pattern');
    assert.equal(observe('read_file', { path: 'docs/guide.md' }, { fileNames: true }, { cwd: undefined })[0].filePath, undefined);
    assert.equal(observe('read_file', { path: 'docs/guide.md' }, { fileNames: true })[0].filePath, 'docs/guide.md');
    assert.equal(observe('list_directory', { directory: '/synthetic/project/docs' }, { fileNames: true })[0].targetType, 'directory');
    assert.equal(observe('read_file', { path: 'C:\\synthetic\\project\\docs\\guide.md' }, { fileNames: true }, { cwd: 'C:\\synthetic\\project' })[0].filePath, 'docs/guide.md');
    assert.equal(observe('read_file', { path: 'C:\\outside\\secret.txt' }, { fileNames: true }, { cwd: 'C:\\synthetic\\project' })[0].filePath, undefined);
    assert.deepEqual(observe('read_file', { path: '' }, { fileNames: true }), []);
});

test('enabled details retain sibling-project counts without exposing outside names', () => {
    const options = { fileNames: true, domains: true };
    const adapter = new CodexAdapter(); adapter.setObservation(options);
    const records = observe('apply_patch', {
        command: '*** Update File: /synthetic/project/docs/inside.md\n*** Update File: /synthetic/sibling/src/outside.ts\n',
        url: 'https://docs.example.test/guide',
    }, options);
    const events = adapter.decodeHookRecords({ events: records });
    assert.equal(events.length, 3);
    assert.equal(events[0].filePath, 'docs/inside.md');
    assert.equal(events[1].filePath, undefined);
    assert.equal(events[1].fileType, 'source'); assert.equal(events[1].operation, 'write');
    assert.equal(events[2].domain, 'docs.example.test');
    assert.ok(!JSON.stringify(events).includes('outside.ts'));
});

test('domain observations discard full URLs and credentials without making network requests', () => {
    const result = observe('fetch_document', { urls: [
        'https://Docs.Example.Test:8443/private/path?token=SECRET#fragment', 'https://docs.example.test/another',
        'https://user:password@private.example.test/', 'file:///synthetic/private', 'javascript:alert(1)',
        'http://127.0.0.1/secret', 'http://[::1]/', 'http://localhost/', 'not a URL',
    ] }, { domains: true });
    assert.equal(result.length, 1); assert.equal(result[0].domain, 'docs.example.test');
    assert.ok(!JSON.stringify(result).includes('SECRET')); assert.ok(!JSON.stringify(result).includes('/private/path'));
    assert.deepEqual(observe('Bash', { command: 'curl https://docs.example.test', url: 'https://docs.example.test' }, { domains: true }), []);
});

test('patch and multi-target input remains bounded and skips shell interpretation', () => {
    const patch = '*** Update File: src/first.ts\n*** Move to: src/second.ts\n*** Add File: .env\n';
    const result = observe('apply_patch', { command: patch }, { fileNames: true });
    assert.deepEqual(result.map(event => event.filePath), ['src/first.ts', 'src/second.ts', undefined]);
    assert.deepEqual(result.map(event => event.operation), ['write', 'write', 'write']);
    const many = observe('read_files', { paths: Array.from({ length: 100 }, (_, i) => `docs/${i}.md`), urls: ['https://docs.example.test'] }, { fileNames: true, domains: true });
    assert.equal(many.length, 100);
    assert.deepEqual(observe('exec_command', { path: 'docs/guide.md' }, { fileNames: true }), []);
});

test('the receiving decoder rejects invalid domains and independently strips unsafe relative names', () => {
    const adapter = new CodexAdapter(); adapter.setObservation({ fileNames: true, domains: true });
    const file = observe('read_file', { path: 'docs/guide.md' }, { fileNames: true })[0];
    for (const filePath of ['/synthetic/secret', '../secret', 'docs/../secret', 'C:/secret', '.env', '<img>']) {
        assert.equal(adapter.decodeHookRecords({ events: [{ ...file, filePath }] })[0].filePath, undefined);
    }
    const web = observe('fetch_document', { url: 'https://docs.example.test' }, { domains: true })[0];
    for (const domain of ['docs.example.test/private?token=SECRET', '127.0.0.1', 'https://docs.example.test', 'user@docs.example.test']) {
        assert.throws(() => adapter.decodeHookRecords({ events: [{ ...web, domain }] }));
    }
});

test('disabling target metadata purges retained names and domains while preserving usage', () => {
    const store = new ActivityStore(); const now = Date.now();
    const tool = { id: 'usage', adapter: 'codex', kind: 'tool', timestamp: now, outcome: 'success' };
    store.add([tool, ...observe('read_file', { path: 'docs/start.md', url: 'https://docs.example.test' }, { fileNames: true, domains: true })]);
    assert.equal(store.snapshot().length, 3);
    store.redactTargets({});
    assert.equal(store.snapshot().length, 2); assert.ok(store.snapshot().some(event => event.kind === 'tool'));
    assert.ok(!JSON.stringify(store.snapshot()).includes('docs/start.md')); assert.ok(!JSON.stringify(store.snapshot()).includes('docs.example.test'));
});

test('API status and attempt fields remain bounded and unknown values stay absent', () => {
    const adapter = new CodexAdapter();
    const result = adapter.decodeLogs(envelope([
        log('codex.api_request', { status: '429', attempt: '2', error: 'SECRET', url: 'https://private.example.test/?token=SECRET' }),
        log('codex.api_request', { status: 'not-status', attempt: -1 }),
        log('codex.api_request', { status: 9999, attempt: 9999 }),
    ]), identify);
    assert.equal(result[0].httpStatus, 429); assert.equal(result[0].attempt, 2);
    assert.equal(result[1].httpStatus, undefined); assert.equal(result[1].attempt, undefined);
    assert.equal(result[2].httpStatus, undefined); assert.equal(result[2].attempt, undefined);
    assert.ok(!JSON.stringify(result).includes('SECRET')); assert.ok(!JSON.stringify(result).includes('private.example.test'));
});


test('session grouping matches across hook and telemetry events and is independent of unknown outcomes or approval decisions', () => {
    const adapter = new CodexAdapter(); const now = Date.now();
    const events = adapter.decodeLogs(envelope([
        log('codex.tool_result', { 'conversation.id': 'synthetic-main', tool_name: 'read_file', success: true }, now),
        log('codex.tool_decision', { 'conversation.id': 'synthetic-main', tool_name: 'read_file', decision: 'approved' }, now + 1),
        log('codex.tool_result', { 'conversation.id': 'synthetic-reviewer', tool_name: 'review_action' }, now + 2)
    ]), identify);
    const targets = observeTargets({ ...base, session_id: 'synthetic-main', tool_name: 'read_file', tool_input: { path: 'docs/guide.md' } }, identify, now);
    const target = targets[0]; assert.ok(target); assert.equal(target.outcome, 'unknown');
    assert.equal(target.session, events[0].session); assert.equal(target.session, events[1].session);
    assert.equal(events[1].outcome, 'unknown'); assert.equal(events[1].decision, 'approved');
    assert.notEqual(events[2].session, events[0].session);
    assert.ok(!JSON.stringify([...events, ...targets]).includes('synthetic-main'));
});
