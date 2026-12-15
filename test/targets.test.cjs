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
    assert.equal(details[0].filePath, '/synthetic/project/docs/start.md'); assert.equal(details[1].domain, 'docs.example.test');
    const adapter = new CodexAdapter();
    const hidden = adapter.decodeHookRecords({ events: details });
    assert.equal(hidden.length, 1); assert.equal(hidden[0].filePath, undefined);
    adapter.setObservation({ fileNames: true, domains: true });
    const decoded = adapter.decodeHookRecords({ events: details });
    assert.equal(decoded.length, 2); assert.equal(decoded[0].filePath, '/synthetic/project/docs/start.md');
    const serialized = JSON.stringify(decoded);
    for (const value of ['private?', 'SECRET', 'synthetic-session']) assert.ok(!serialized.includes(value));
});

test('malformed target paths remain omitted with collection enabled', () => {
    for (const path of ['docs/\u202esecret.md', 'docs/<img>.md', 'docs/\u000asecret.md', 'x'.repeat(513)]) {
        const result = observe('read_file', { path }, { fileNames: true });
        assert.equal(result[0].filePath, undefined, path);
    }
    assert.equal(observe('read_file', { path: 'notes.txt' }, { fileNames: true }, { cwd: '/synthetic/.ssh' })[0].fileCategory, 'sensitive-pattern');
    assert.equal(observe('read_file', { path: 'docs/guide.md' }, { fileNames: true }, { cwd: undefined })[0].filePath, undefined);
    assert.equal(observe('read_file', { path: 'docs/guide.md' }, { fileNames: true })[0].filePath, '/synthetic/project/docs/guide.md');
    assert.equal(observe('list_directory', { directory: '/synthetic/project/docs' }, { fileNames: true })[0].targetType, 'directory');
    assert.equal(observe('read_file', { path: 'C:\\synthetic\\project\\docs\\guide.md' }, { fileNames: true }, { cwd: 'C:\\synthetic\\project' })[0].filePath, 'C:/synthetic/project/docs/guide.md');
    assert.equal(observe('read_file', { path: 'C:\\outside\\secret.txt' }, { fileNames: true }, { cwd: 'C:\\synthetic\\project' })[0].filePath, 'C:/outside/secret.txt');
    assert.deepEqual(observe('read_file', { path: '' }, { fileNames: true }), []);
});

test('enabled details retain sibling-project names through the receiving adapter', () => {
    const options = { fileNames: true, domains: true };
    const adapter = new CodexAdapter(); adapter.setObservation(options);
    const records = observe('apply_patch', {
        command: '*** Update File: /synthetic/project/docs/inside.md\n*** Update File: /synthetic/sibling/src/outside.ts\n',
        url: 'https://docs.example.test/guide',
    }, options);
    const events = adapter.decodeHookRecords({ events: records });
    assert.equal(events.length, 3);
    assert.equal(events[0].filePath, '/synthetic/project/docs/inside.md');
    assert.equal(events[1].filePath, '/synthetic/sibling/src/outside.ts');
    assert.equal(events[1].fileType, 'source'); assert.equal(events[1].operation, 'write');
    assert.equal(events[2].domain, 'docs.example.test');
    assert.equal(events[1].filePath, '/synthetic/sibling/src/outside.ts');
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
    assert.deepEqual(result.map(event => event.filePath), ['/synthetic/project/src/first.ts', '/synthetic/project/src/second.ts', '/synthetic/project/.env']);
    assert.deepEqual(result.map(event => event.operation), ['write', 'write', 'write']);
    const many = observe('read_files', { paths: Array.from({ length: 100 }, (_, i) => `docs/${i}.md`), urls: ['https://docs.example.test'] }, { fileNames: true, domains: true });
    assert.equal(many.length, 100);
    assert.deepEqual(observe('exec_command', { path: 'docs/guide.md' }, { fileNames: true }), []);
});

test('the receiving decoder rejects invalid domains and independently strips malformed display paths', () => {
    const adapter = new CodexAdapter(); adapter.setObservation({ fileNames: true, domains: true });
    const file = observe('read_file', { path: 'docs/guide.md' }, { fileNames: true })[0];
    for (const filePath of ['docs/../secret', '../docs/./secret', '../docs//secret', '../docs/../../secret', '<img>', 'C:/docs/../secret', '//?/C:/secret', 'bad\u000aname', 'x'.repeat(513)]) {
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
        log('codex.api_request', { status: 200, attempt: 0 }),
    ]), identify);
    assert.equal(result[0].httpStatus, 429); assert.equal(result[0].attempt, 2);
    assert.equal(result[1].httpStatus, undefined); assert.equal(result[1].attempt, undefined);
    assert.equal(result[2].httpStatus, undefined); assert.equal(result[2].attempt, undefined);
    assert.equal(result[3].attempt, 0, 'A reported zero stays valid metadata.');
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

test('image target observations and successful tool results remain separate measurements', () => {
    const { usageSummary } = require('../out/activity');
    const adapter = new CodexAdapter(); adapter.setObservation({ fileNames: true });
    const targets = adapter.decodeHookRecords({ events: observe('view_image', { path: '/synthetic/outside/preview.png' }, { fileNames: true }) });
    assert.equal(targets.length, 1);
    assert.equal(targets[0].filePath, '/synthetic/outside/preview.png');
    assert.equal(targets[0].fileType, 'other'); assert.equal(targets[0].operation, 'read');
    assert.equal(targets[0].fileCategory, 'other'); assert.equal(targets[0].outcome, 'unknown');
    const tools = adapter.decodeLogs(envelope([log('codex.tool_result', { tool_name: 'view_image', success: true })]), identify);
    const summary = usageSummary([...targets, ...tools]);
    assert.equal(summary.calls, 1); assert.equal(summary.targets, 1); assert.equal(summary.warnings, 0);
    assert.equal(tools[0].outcome, 'success');
    assert.deepEqual(observe('exec_command', { cmd: 'sed -n 1,20p src/example.ts', path: 'src/example.ts' }, { fileNames: true }), []);
});

test('target counts deduplicate identical inputs per call and count repeated calls without names', () => {
    const { usageSummary } = require('../out/activity');
    const input = { directory: 'src', paths: ['src/example.ts', 'src/example.ts', 'src/example.js'] };
    const first = observe('read_files', input);
    const second = observe('read_files', input, {}, { tool_use_id: 'synthetic-second-call' });
    assert.equal(first.length, 3);
    assert.equal(first.filter(e => e.targetType === 'directory').length, 1);
    assert.equal(first.filter(e => e.fileType === 'source').length, 2);
    assert.ok([...first, ...second].every(e => e.filePath === undefined));
    assert.equal(usageSummary([...first, ...second]).targets, 6);
    assert.equal(usageSummary([...first, ...second]).calls, 0);
});

// Paths describe reported targets, never filesystem operations.
test('opted-in paths preserve parent directories, Windows drives and network roots', () => {
    const options = { fileNames: true };
    for (const [input, expected] of [['../sibling/docs/guide.md', '/synthetic/sibling/docs/guide.md'], ['/tmp/preview.png', '/tmp/preview.png'], ['..', '/synthetic']]) {
        assert.equal(observe('read_file', { path: input }, options)[0].filePath, expected);
    }
    assert.equal(observe('read_file', { path: 'D:\\other\\guide.md' }, options, { cwd: 'C:\\synthetic\\project' })[0].filePath, 'D:/other/guide.md');
    assert.equal(observe('read_file', { path: '\\\\other-host\\share\\guide.md' }, options, { cwd: 'C:\\synthetic\\project' })[0].filePath, '//other-host/share/guide.md');
    const adapter = new CodexAdapter(); adapter.setObservation(options);
    const events = adapter.decodeHookRecords({ events: observe('read_file', { path: '../sibling/docs/guide.md' }, options) });
    assert.equal(events[0].filePath, '/synthetic/sibling/docs/guide.md');
    adapter.setObservation({}); assert.equal(adapter.decodeHookRecords({ events })[0].filePath, undefined);
});

test('explicit path consent retains sensitive targets and distinguishes roots without reading files', () => {
    const adapter = new CodexAdapter(); adapter.setObservation({ fileNames: true });
    const input = { paths: ['/synthetic/home/.ssh/id_ed25519', '/synthetic/other/src/example.ts'] };
    const observed = observe('read_files', input, { fileNames: true });
    const events = adapter.decodeHookRecords({ events: observed });
    assert.deepEqual(events.map(e => e.filePath), input.paths);
    assert.deepEqual(events.map(e => e.fileCategory), ['sensitive-pattern', 'other']);
    assert.equal(require('../out/activity').usageSummary(events).warnings, 1);
    const first = observe('read_file', { path: 'src/example.ts' }, { fileNames: true })[0];
    const second = observe('read_file', { path: 'src/example.ts' }, { fileNames: true }, { cwd: '/synthetic/other' })[0];
    assert.notEqual(first.filePath, second.filePath);
    const drive = observe('read_file', { path: 'D:\\other\\src\\example.ts' }, { fileNames: true }, { cwd: 'C:\\synthetic' })[0];
    assert.equal(drive.filePath, 'D:/other/src/example.ts');
    adapter.setObservation({}); assert.ok(adapter.decodeHookRecords({ events }).every(e => e.filePath === undefined));
    const hidden = observe('read_files', input);
    assert.ok(hidden.every(e => e.filePath === undefined)); assert.equal(hidden[0].fileCategory, 'sensitive-pattern');
});

test('path resolution warns about the target rather than unrelated session directories', () => {
    const read = (path, cwd) => observe('read_file', { path }, { fileNames: true }, { cwd })[0];
    assert.equal(read('notes.txt', '/synthetic/.ssh').filePath, '/synthetic/.ssh/notes.txt');
    assert.equal(read('/synthetic/project/notes.txt', '/synthetic/.ssh').fileCategory, 'other');
    assert.equal(read('/synthetic/.ssh/id_ed25519', undefined).filePath, '/synthetic/.ssh/id_ed25519');
    assert.equal(read('D:\\secrets\\id_rsa', undefined).filePath, 'D:/secrets/id_rsa');
    assert.equal(read('D:ambiguous.txt', 'C:\\synthetic').filePath, undefined);
    assert.equal(read('//other-host/share/example.ts', undefined).filePath, '//other-host/share/example.ts');
});

test('earlier relative-name consent keeps its scope without dropping retained names', () => {
    const options = { fileNames: true, relativeNamesOnly: true };
    const records = observe('read_files', { paths: ['docs/guide.md', '../other/guide.md', '.env'] }, options);
    assert.deepEqual(records.map(e => e.filePath), ['docs/guide.md', undefined, undefined]);
    const adapter = new CodexAdapter(); adapter.setObservation(options);
    const forged = records.map(e => ({ ...e, filePath: '/synthetic/home/.ssh/id_rsa' }));
    assert.ok(adapter.decodeHookRecords({ events: forged }).every(e => e.filePath === undefined));
    const store = new ActivityStore(); store.restore(adapter.decodeHookRecords({ events: records }));
    store.redactTargets(options); assert.equal(store.snapshot().find(e => e.filePath)?.filePath, 'docs/guide.md');
    adapter.setObservation({ fileNames: true });
    assert.equal(adapter.decodeHookRecords({ events: forged })[0].filePath, '/synthetic/home/.ssh/id_rsa');
});
