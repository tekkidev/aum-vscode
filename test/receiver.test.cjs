// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { request, createServer } = require('node:http');
const { connect } = require('node:net');
const { LocalReceiver } = require('../out/receiver');
const { CodexAdapter } = require('../out/adapters/codex');
const { ActivityStore } = require('../out/model');
const { log, envelope } = require('./fixtures.cjs');
const token = 'a'.repeat(64);
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

test('localhost receiver validates authentication, origins, host, content and request bounds', async () => {
    const store = new ActivityStore(); let changed = 0;
    const receiver = new LocalReceiver(new CodexAdapter(), store, token, () => changed++);
    await receiver.start(0);
    const url = receiver.endpoint;
    const post = (body, extra = {}) => fetch(url + '/v1/logs', { method: 'POST', headers: { ...headers, ...extra }, body });
    try {
        const data = JSON.stringify(envelope([log('codex.tool_result', { tool_name: 'read_file', success: true })]));
        assert.equal((await post(data, { authorization: '' })).status, 401);
        assert.equal((await post(data, { authorization: `Bearer ${'é'.repeat(64)}` })).status, 401);
        assert.equal((await post(data, { origin: 'https://example.test' })).status, 403);
        const badHostStatus = await new Promise((resolve, reject) => {
            const req = request(url + '/v1/logs', { method: 'POST', headers: { ...headers, host: 'example.test' } }, res => {
                res.resume(); res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject); req.end(data);
        });
        assert.equal(badHostStatus, 403);
        assert.equal((await post(data, { 'content-type': 'application/x-protobuf' })).status, 415);
        assert.equal((await post(data, { 'content-encoding': 'gzip' })).status, 415);
        assert.equal((await post('x'.repeat(1024 * 1024 + 1))).status, 413);
        assert.equal((await post('{broken')).status, 400);
        assert.equal((await post(data)).status, 200); assert.equal(changed, 1);
        assert.equal((await post(data)).status, 200); assert.equal(changed, 1);
        assert.equal(store.snapshot().length, 1);
        assert.equal((await fetch(url + '/v1/logs', { headers })).status, 404);
        await assert.rejects(receiver.start(0));
    } finally { await receiver.stop(); }
    await assert.rejects(fetch(url + '/v1/logs', { method: 'POST', headers, body: '{}' }));
});

test('an occupied port rejects cleanly and the receiver can start again on an available port', async () => {
    const first = new LocalReceiver(new CodexAdapter(), new ActivityStore(), token, () => {});
    const second = new LocalReceiver(new CodexAdapter(), new ActivityStore(), token, () => {});
    await first.start(0);
    try {
        await assert.rejects(second.start(Number(new URL(first.endpoint).port)), { code: 'EADDRINUSE' });
        assert.equal(second.endpoint, undefined);
        await second.start(0); assert.ok(second.endpoint);
    } finally { await second.stop(); await first.stop(); }
});

test('concurrent local events remain isolated from another receiver and store', async () => {
    const a = new ActivityStore(); const b = new ActivityStore();
    const first = new LocalReceiver(new CodexAdapter(), a, token, () => {});
    const second = new LocalReceiver(new CodexAdapter(), b, 'b'.repeat(64), () => {});
    await first.start(0); await second.start(0);
    try {
        await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(first.endpoint + '/v1/logs', { method: 'POST', headers,
            body: JSON.stringify(envelope([log('codex.tool_result', { tool_name: `synthetic_${i}` })])) })));
        assert.equal(a.snapshot().length, 8); assert.equal(b.snapshot().length, 0);
        assert.equal((await fetch(second.endpoint + '/v1/logs', { method: 'POST', headers, body: '{}' })).status, 401);
    } finally { await first.stop(); await second.stop(); }
});

function hook(config, input) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [join(__dirname, '../dist/codex-hook.cjs'), '--config', config],
            { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OTEL_SDK_DISABLED: 'true', OTEL_PROPAGATORS: 'none' } });
        let output = ''; child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
        child.on('error', reject); child.on('exit', code => resolve({ code, output })); child.stdin.end(JSON.stringify(input));
    });
}
test('packaged hook sends categories only and fails open when collection is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-hook-'));
    const config = join(directory, 'receiver.json');
    const store = new ActivityStore(); const receiver = new LocalReceiver(new CodexAdapter(), store, token, () => {});
    await receiver.start(0);
    const input = { hook_event_name: 'PostToolUse', tool_name: 'read_file', session_id: 'synthetic', tool_use_id: 'call',
        tool_input: { path: '/synthetic/.env' }, tool_response: 'SYNTHETIC_SECRET' };
    try {
        await writeFile(config, JSON.stringify({ endpoint: receiver.endpoint, token }), { mode: 0o600 });
        assert.deepEqual(await hook(config, input), { code: 0, output: '' });
        assert.equal(store.snapshot()[0].fileCategory, 'sensitive-pattern');
        assert.ok(!JSON.stringify(store.snapshot()).includes('.env')); assert.ok(!JSON.stringify(store.snapshot()).includes('SYNTHETIC_SECRET'));
        await receiver.stop();
        assert.deepEqual(await hook(config, input), { code: 0, output: '' });
        assert.deepEqual(await hook(join(directory, 'missing.json'), input), { code: 0, output: '' });
        assert.deepEqual(await hook(directory, input), { code: 0, output: '' });
        await writeFile(config, '{invalid');
        assert.deepEqual(await hook(config, input), { code: 0, output: '' });
        await writeFile(config, JSON.stringify({ endpoint: 'https://example.test', token }));
        assert.deepEqual(await hook(config, input), { code: 0, output: '' });
    } finally { await receiver.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('packaged hook filters private input before sending it over loopback and never follows redirects', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-hook-wire-'));
    const config = join(directory, 'receiver.json'); const captured = [];
    const server = createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        captured.push({ path: req.url, authorization: req.headers.authorization, body });
        res.writeHead(302, { location: '/must-not-follow' }).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const input = { hook_event_name: 'PostToolUse', tool_name: 'read_file', session_id: 'SYNTHETIC_PRIVATE_SESSION',
        tool_use_id: 'SYNTHETIC_PRIVATE_CALL', cwd: directory,
        tool_input: { paths: [join(directory, 'docs/private-guide.md'), join(directory, '.env'), '/outside/private.txt'],
            url: 'https://docs.example.test/private-page?token=SYNTHETIC_PRIVATE_QUERY', password: 'SYNTHETIC_PRIVATE_PASSWORD' },
        prompt: 'SYNTHETIC_PRIVATE_PROMPT', tool_response: 'SYNTHETIC_PRIVATE_RESPONSE' };
    try {
        for (const [index, mode] of ['off', 'full', 'legacy'].entries()) {
            const enabled = mode !== 'off';
            await writeFile(config, JSON.stringify({ endpoint, token, fileNames: enabled, domains: enabled, ...(mode === 'full' ? { relativeNamesOnly: false } : {}) }), { mode: 0o600 });
            assert.deepEqual(await hook(config, input), { code: 0, output: '' });
            assert.equal(captured.length, index + 1, 'Redirects are not followed.');
            const request = captured.at(-1);
            assert.equal(request.path, '/v1/hooks'); assert.equal(request.authorization, 'Bearer ' + token);
            assert.ok(!request.body.includes('SYNTHETIC_PRIVATE'));
            if (mode !== 'full') { assert.ok(!request.body.includes(directory)); assert.ok(!request.body.includes('.env')); }
            assert.ok(!request.body.includes('private-page')); assert.ok(!request.body.includes(token));
            const events = JSON.parse(request.body).events;
            assert.equal(events.filter(event => event.fileCategory === 'sensitive-pattern').length, 1);
            assert.ok(events.every(event => /^[a-f0-9]{24}$/.test(event.session)));
            assert.deepEqual(events.flatMap(event => event.filePath ? [event.filePath] : []), mode === 'full' ? [join(directory, 'docs/private-guide.md'), join(directory, '.env'), require('node:path').resolve(directory, '/outside/private.txt')].map(path => path.replace(/\\/g, '/')) : mode === 'legacy' ? ['docs/private-guide.md'] : []);
            assert.deepEqual(events.flatMap(event => event.domain ? [event.domain] : []), enabled ? ['docs.example.test'] : []);
        }
    } finally { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('hook refuses symlinked and oversized receiver configuration files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-hook-bounds-'));
    const config = join(directory, 'receiver.json'); const link = join(directory, 'link.json');
    const store = new ActivityStore(); const receiver = new LocalReceiver(new CodexAdapter(), store, token, () => {}); await receiver.start(0);
    const input = { hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_input: { path: '.env' } };
    try {
        await writeFile(config, JSON.stringify({ endpoint: receiver.endpoint, token })); await symlink(config, link);
        assert.deepEqual(await hook(link, input), { code: 0, output: '' }); assert.equal(store.snapshot().length, 0);
        await writeFile(config, ' '.repeat(4097)); assert.deepEqual(await hook(config, input), { code: 0, output: '' });
    } finally { await receiver.stop(); await rm(directory, { recursive: true, force: true }); }
});
test('hook has a total HTTP deadline even if a local receiver keeps streaming', { timeout: 5000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-hook-deadline-')); const config = join(directory, 'receiver.json');
    const server = createServer((req, res) => { req.resume(); res.writeHead(200); res.write(' '); const timer = setInterval(() => res.write(' '), 50); res.on('close', () => clearInterval(timer)); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        await writeFile(config, JSON.stringify({ endpoint: 'http://127.0.0.1:' + server.address().port, token }));
        const started = Date.now(); assert.deepEqual(await hook(config, { hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_input: { path: 'docs/example.md' } }), { code: 0, output: '' });
        assert.ok(Date.now() - started < 2000);
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('hook fails open when a receiver aborts a partially received response', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-hook-abort-')); const config = join(directory, 'receiver.json');
    const server = createServer((req, res) => { req.resume(); res.writeHead(200); res.write(' '); setTimeout(() => res.destroy(), 20); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        await writeFile(config, JSON.stringify({ endpoint: 'http://127.0.0.1:' + server.address().port, token }));
        assert.deepEqual(await hook(config, { hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_input: { path: 'docs/example.md' } }), { code: 0, output: '' });
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

function receiverFixture() { return new LocalReceiver(new CodexAdapter(), new ActivityStore(), token, () => {}); }
function openSocket(port) {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => resolve(socket));
        socket.on('data', () => {}); socket.on('error', reject);
    });
}
function authenticatedPost(url) {
    return new Promise((resolve, reject) => {
        const req = request(url + '/v1/logs', { method: 'POST', headers }, res => {
            res.resume(); res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject); req.setTimeout(1000, () => req.destroy(new Error('Request timed out.')));
        req.end('{"resourceLogs":[]}');
    });
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test('idle and dripping unauthenticated sockets expire and authenticated collection recovers', { timeout: 12000 }, async () => {
    const receiver = receiverFixture(); const sockets = []; const timers = [];
    await receiver.start(0); const port = Number(new URL(receiver.endpoint).port);
    try {
        await Promise.all(Array.from({ length: 16 }, async (_, i) => {
            const socket = await openSocket(port); sockets.push(socket);
            if (i % 2) {
                socket.write('POST /v1/logs HTTP/1.1\r\nHost: ');
                timers.push(setInterval(() => { if (!socket.destroyed) socket.write('a'); }, 200));
            }
        }));
        await assert.rejects(authenticatedPost(receiver.endpoint), { code: 'ECONNRESET' }, 'All bounded slots are initially occupied.');
        await delay(6500);
        assert.ok(sockets.every(socket => socket.destroyed), 'Idle and incomplete requests release every slot.');
        assert.equal(await authenticatedPost(receiver.endpoint), 200);
    } finally { timers.forEach(clearInterval); sockets.forEach(socket => socket.destroy()); await receiver.stop(); }
});
test('authenticated body deadlines remain bounded', { timeout: 5000 }, async () => {
    const receiver = receiverFixture(); await receiver.start(0);
    const port = Number(new URL(receiver.endpoint).port); const socket = await openSocket(port);
    try {
        socket.write('POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + token + '\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
        await delay(3500); assert.equal(socket.destroyed, true);
    } finally { socket.destroy(); await receiver.stop(); }
});
test('stop closes accepted idle sockets immediately', { timeout: 2000 }, async () => {
    const receiver = receiverFixture(); await receiver.start(0);
    const socket = await openSocket(Number(new URL(receiver.endpoint).port));
    try { await receiver.stop(); await delay(50); assert.equal(socket.destroyed, true); }
    finally { socket.destroy(); await receiver.stop(); }
});
