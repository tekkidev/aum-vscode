// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, readFile, writeFile, rm, stat, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CodexConfiguration, configureToml, configureHooks, validateOptions } = require('../out/configuration');
const { parseTOML, getStaticTOMLValue } = require('toml-eslint-parser');
const endpoint = 'http://127.0.0.1:4819';
const token = 'a'.repeat(64);
const command = "node 'synthetic-helper.cjs' --config 'synthetic-receiver.json'";
const decode = text => getStaticTOMLValue(parseTOML(text));
const defaults = path => ({ path, disableAnalytics: true, disableFeedback: true, files: false });
function secrets() { const data = new Map(); return { get: async key => data.get(key), store: async (key, value) => { data.set(key, value); }, delete: async key => { data.delete(key); } }; }
async function fixture(run) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-config-'));
    try { await run(join(dir, 'config.toml'), join(dir, 'hooks.json'), new CodexConfiguration(secrets(), dir)); }
    finally { await rm(dir, { recursive: true, force: true }); }
}

test('TOML edits preserve unrelated settings, comments, quoted keys, multiline strings and array tables', async () => {
    const source = '# user comment\r\nmodel = "synthetic"\r\nnote = """\r\n[otel]\r\nnot a table\r\n"""\r\n["otel"] # retain header comment\r\nenvironment = "local" # retain inline comment\r\nexporter = "none" # old exporter\r\n[[mcp_servers.example.items]]\r\nname="one"\r\n';
    const result = await configureToml(source, defaults('/synthetic/config.toml'), endpoint, token);
    assert.ok(result.includes('model = "synthetic"\r\nnote = """\r\n[otel]\r\nnot a table\r\n"""'));
    assert.ok(result.includes('environment = "local" # retain inline comment'));
    assert.ok(result.includes('[[mcp_servers.example.items]]\r\nname="one"'));
    const value = decode(result);
    assert.equal(value.otel.exporter['otlp-http'].headers.Authorization, `Bearer ${token}`);
    assert.deepEqual(value.otel.metrics_exporter, { 'otlp-http': { endpoint: endpoint + '/v1/metrics', protocol: 'json', headers: { Authorization: 'Bearer ' + token } } });
    assert.equal(value.otel.log_user_prompt, false);
    assert.equal(value.analytics.enabled, false);
});

test('old exporter tables and credential helpers are removed without touching other MCP settings', async () => {
    const source = '[otel]\nheaders_helper="synthetic-auth"\nheaders_helper_refresh_interval_ms=100\n[otel.exporter.otlp-grpc]\nendpoint="https://example.invalid"\n[otel.exporter.otlp-grpc.headers]\nAuthorization="synthetic-secret"\n[otel.tool_result]\nmax_bytes=2000\n[other]\nkeep=true\n';
    const result = await configureToml(source, defaults('/synthetic/config.toml'), endpoint, token);
    const value = decode(result);
    assert.equal(value.otel.headers_helper, undefined);
    assert.equal(value.otel.exporter['otlp-grpc'], undefined);
    assert.equal(value.otel.tool_result.max_bytes, 0);
    assert.equal(value.other.keep, true);
    assert.ok(!result.includes('synthetic-secret'));
});

test('malformed or unsupported parent tables are refused without guessing', async () => {
    for (const source of ['[otel\n', 'otel = { exporter = "none" }\n', '[[otel]]\na=1\n']) {
        await assert.rejects(configureToml(source, defaults('/synthetic/config.toml'), endpoint, token));
    }
    assert.throws(() => validateOptions({ ...defaults('relative/config.toml') }));
    assert.throws(() => validateOptions({ ...defaults('/synthetic/requirements.toml') }));
});

test('apply, repeated update and restore preserve the original config and existing hooks exactly', async () => fixture(async (path, hookPath, manager) => {
    const original = '# retain\nmodel="synthetic"\n[analytics]\nenabled=true\n';
    const hooks = '{"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"existing"}]}]}}\n';
    await writeFile(path, original); await writeFile(hookPath, hooks);
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    assert.equal(JSON.parse(await readFile(hookPath, 'utf8')).hooks.PostToolUse.length, 2);
    await manager.apply({ ...defaults(path), disableAnalytics: false, files: true }, endpoint, token, command);
    assert.equal(decode(await readFile(path, 'utf8')).analytics.enabled, true);
    assert.equal(JSON.parse(await readFile(hookPath, 'utf8')).hooks.PostToolUse.length, 2);
    await manager.apply(defaults(path), endpoint, token, command);
    assert.equal(await readFile(hookPath, 'utf8'), hooks);
    await manager.restore();
    assert.equal(await readFile(path, 'utf8'), original);
    assert.equal(await readFile(hookPath, 'utf8'), hooks);
    assert.equal((await manager.status()).managed, false);
}));

test('new files use private permissions and restore removes only files created by setup', async () => fixture(async (path, hookPath, manager) => {
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    if (process.platform !== 'win32') { assert.equal((await stat(path)).mode & 0o777, 0o600); }
    await manager.restore();
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    await assert.rejects(readFile(hookPath), { code: 'ENOENT' });
}));

test('external changes block both update and restore without partially replacing either file', async () => fixture(async (path, hookPath, manager) => {
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    const config = await readFile(path, 'utf8');
    await writeFile(hookPath, '{"hooks":{},"later_change":true}\n');
    assert.equal((await manager.status()).conflict, true);
    await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /outside Agent Usage Meter/);
    await assert.rejects(manager.restore(), /cancelled/);
    assert.equal(await readFile(path, 'utf8'), config);
    assert.equal(JSON.parse(await readFile(hookPath, 'utf8')).later_change, true);
}));

test('cross-window setup locks, invalid hooks, failed secret storage and symlinks do not replace config', async () => fixture(async (path, hookPath) => {
    const dir = join(path, '..');
    const original = 'model="synthetic"\n'; await writeFile(path, original);
    const manager = new CodexConfiguration(secrets(), dir);
    const lock = join(path, '..', '.agent-usage-meter-config.lock'); await writeFile(lock, '');
    await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /Another setup/);
    await rm(lock);
    await writeFile(hookPath, 'not JSON');
    await assert.rejects(manager.apply({ ...defaults(path), files: true }, endpoint, token, command), /hooks.json/);
    const failing = new CodexConfiguration({ ...secrets(), store: async () => { throw new Error('synthetic vault failure'); } }, dir);
    await assert.rejects(failing.apply(defaults(path), endpoint, token, command));
    assert.equal(await readFile(path, 'utf8'), original);
    if (process.platform !== 'win32') {
        const target = join(path, '..', 'target.toml'); await writeFile(target, original); await rm(path); await symlink(target, path);
        await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /Symbolic-link/);
        assert.equal(await readFile(target, 'utf8'), original);
    }
}));

test('hook editing preserves other hooks and avoids duplicate registration', () => {
    const once = configureHooks(null, command);
    assert.equal(JSON.parse(configureHooks(once, command)).hooks.PostToolUse.length, 1);
    assert.throws(() => configureHooks('[]', command));
});

test('oversized configuration is rejected without replacing it', async () => fixture(async (path, _hookPath, manager) => {
    const text = '#'.repeat(65537); await writeFile(path, text);
    await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /64 KiB/);
    assert.equal(await readFile(path, 'utf8'), text);
}));

test('quoted literal dots cannot redirect privacy settings to a different table', async () => {
    const result = await configureToml('["otel.tool_result"]\nkeep=true\n', defaults('/synthetic/config.toml'), endpoint, token);
    const value = decode(result);
    assert.equal(value['otel.tool_result'].keep, true);
    assert.equal(value['otel.tool_result'].max_bytes, undefined);
    assert.equal(value.otel.tool_result.max_bytes, 0);
});

test('a failed second-file write rolls back our first write and preserves the outside edit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-rollback-'));
    try {
        const path = join(dir, 'config.toml'); const hooks = join(dir, 'hooks.json');
        const original = 'model="synthetic"\n'; await writeFile(path, original);
        const vault = secrets(); const store = vault.store;
        vault.store = async (key, value) => { await store(key, value); await writeFile(hooks, '{"outside":true}\n'); };
        const manager = new CodexConfiguration(vault, dir);
        await assert.rejects(manager.apply({ ...defaults(path), files: true }, endpoint, token, command), /changed while applying/);
        assert.equal(await readFile(path, 'utf8'), original);
        assert.equal(JSON.parse(await readFile(hooks, 'utf8')).outside, true);
        assert.equal((await manager.status()).conflict, true);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('denied configuration reads, replacements and lock creation preserve the original file', {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
    const { chmod } = require('node:fs/promises');
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-permissions-'));
    const configDirectory = join(directory, 'config'); const storage = join(directory, 'storage');
    await mkdir(configDirectory); await mkdir(storage);
    const path = join(configDirectory, 'config.toml'); const original = 'model="synthetic"\n';
    await writeFile(path, original);
    const manager = new CodexConfiguration(secrets(), storage);
    try {
        await chmod(path, 0o000);
        await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /Cannot read configuration/);
        await chmod(path, 0o600);
        assert.equal(await readFile(path, 'utf8'), original);
        assert.equal((await manager.status()).managed, false);
        await chmod(configDirectory, 0o500);
        await assert.rejects(manager.apply(defaults(path), endpoint, token, command), { code: 'EACCES' });
        assert.equal(await readFile(path, 'utf8'), original);
        await chmod(configDirectory, 0o700);
        await manager.restore();
        await chmod(storage, 0o500);
        await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /Cannot create the configuration lock/);
        assert.equal(await readFile(path, 'utf8'), original);
    } finally {
        await chmod(path, 0o600); await chmod(configDirectory, 0o700); await chmod(storage, 0o700);
        await rm(directory, { recursive: true, force: true });
    }
});

test('old configuration backups default target details off; updates preserve credentials and can opt in or out', async () => fixture(async (path, _hookPath, manager) => {
    assert.deepEqual(await manager.observationOptions(), { fileNames: false, domains: false });
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    assert.deepEqual(await manager.observationOptions(), { fileNames: false, domains: false });
    await manager.apply({ ...defaults(path), files: true, fileNames: true, domains: true }, endpoint, token, command);
    assert.deepEqual(await manager.observationOptions(), { fileNames: true, domains: true, relativeNamesOnly: false });
    assert.equal(decode(await readFile(path, 'utf8')).otel.exporter['otlp-http'].headers.Authorization, `Bearer ${token}`);
    await manager.apply({ ...defaults(path), fileNames: true, domains: true }, endpoint, token, command);
    assert.deepEqual(await manager.observationOptions(), { fileNames: false, domains: false });
    await manager.restore();
}));

test('managed hook status follows the file on disk without claiming Codex trust', async () => fixture(async (path, hookPath, manager) => {
    assert.equal((await manager.status()).hook, 'disabled');
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    assert.equal((await manager.status()).hook, 'installed');
    const definition = JSON.parse(await readFile(hookPath, 'utf8'));
    assert.match(definition.hooks.PostToolUse[0].hooks[0].statusMessage, /Agent Usage Meter/);
    await rm(hookPath); assert.equal((await manager.status()).hook, 'missing');
}));


test('orphan hook detection and removal need no integration backup and preserve agent settings and unrelated hooks', async () => fixture(async (path, hookPath, manager) => {
    const original = '# synthetic user settings\nmodel="example"\n'; await writeFile(path, original);
    const unrelated = { type: 'command', command: command + ' --unrelated', statusMessage: 'Agent Usage Meter: classifying explicit tool targets locally' };
    const sameTextDifferentType = { type: 'prompt', command };
    const hooks = { description: 'Retain this', custom: true, hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'other-start' }] }],
        PostToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command }, unrelated, sameTextDifferentType] },
            { hooks: [{ type: 'command', command }] }, { hooks: [{ type: 'command', command: 'other-tool' }] }]
    } };
    await writeFile(hookPath, JSON.stringify(hooks));
    assert.deepEqual(await manager.status(path, command), { managed: false, conflict: false, hook: 'installed' });
    await manager.removeUnmanagedHook(path, command);
    assert.equal(await readFile(path, 'utf8'), original);
    const after = JSON.parse(await readFile(hookPath, 'utf8'));
    assert.equal(after.description, hooks.description); assert.equal(after.custom, true);
    assert.deepEqual(after.hooks.SessionStart, hooks.hooks.SessionStart);
    assert.deepEqual(after.hooks.PostToolUse, [{ matcher: 'Read', hooks: [unrelated, sameTextDifferentType] }, hooks.hooks.PostToolUse[2]]);
    assert.equal((await manager.status(path, command)).hook, 'disabled');
    await assert.rejects(manager.removeUnmanagedHook(path, command), /No matching/);
    assert.equal((await manager.status()).managed, false);
}));

test('orphan removal rejects managed configurations, malformed files, lookalikes, symlinks and concurrent setup', async () => fixture(async (path, hookPath, manager) => {
    await writeFile(hookPath, configureHooks(null, command + '-lookalike'));
    assert.equal((await manager.status(path, command)).hook, 'disabled');
    await assert.rejects(manager.removeUnmanagedHook(path, command), /No matching/);
    await writeFile(hookPath, '{broken');
    await assert.rejects(manager.removeUnmanagedHook(path, command), /JSON/);
    await writeFile(hookPath, configureHooks(null, command));
    const before = await readFile(hookPath, 'utf8');
    const lock = join(path, '..', '.agent-usage-meter-config.lock'); await writeFile(lock, 'synthetic lock');
    await assert.rejects(manager.removeUnmanagedHook(path, command), /Another setup/);
    assert.equal(await readFile(hookPath, 'utf8'), before); await rm(lock);
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    await assert.rejects(manager.removeUnmanagedHook(path, command), /managed/);
    await manager.restore();
    await writeFile(path, '# unrelated settings'); await rm(hookPath); await symlink(path, hookPath);
    await assert.rejects(manager.removeUnmanagedHook(path, command), /Symbolic-link/);
    assert.equal(await readFile(path, 'utf8'), '# unrelated settings');
}));


test('removing a hook already present before setup does not resurrect it from the original backup', async () => fixture(async (path, hookPath, manager) => {
    const original = '# synthetic original\n'; await writeFile(path, original);
    await writeFile(hookPath, configureHooks('{"keep":true,"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"unrelated"}]}]}}', command));
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    assert.equal((await manager.status(path, command)).hook, 'installed');
    await manager.apply(defaults(path), endpoint, token, command);
    const hooks = JSON.parse(await readFile(hookPath, 'utf8')); assert.equal(hooks.keep, true);
    assert.deepEqual(hooks.hooks.PostToolUse, [{ hooks: [{ type: 'command', command: 'unrelated' }] }]);
    assert.equal((await manager.status(path, command)).hook, 'disabled');
    await manager.restore(); assert.equal(await readFile(path, 'utf8'), original);
    assert.deepEqual(JSON.parse(await readFile(hookPath, 'utf8')), hooks);
}));

test('usage-only settings detect and remove an existing matching hook while keeping unrelated hooks', async () => fixture(async (path, hookPath, manager) => {
    await writeFile(hookPath, configureHooks('{"keep":true}', command));
    await manager.apply(defaults(path), endpoint, token, command);
    assert.equal((await manager.status(path, command)).hook, 'disabled');
    assert.equal(JSON.parse(await readFile(hookPath, 'utf8')).keep, true);
    // A hook added after usage-only setup is still detectable and removable.
    await writeFile(hookPath, configureHooks(await readFile(hookPath, 'utf8'), command));
    assert.equal((await manager.status(path, command)).hook, 'installed');
    await manager.apply(defaults(path), endpoint, token, command);
    assert.equal((await manager.status(path, command)).hook, 'disabled');
}));


test('restore removes a newly added hook and keeps a pre-existing matching hook detectable and removable', async () => {
    for (const preExisting of [false, true]) await fixture(async (path, hookPath, manager) => {
        const original = '# synthetic user configuration\n'; await writeFile(path, original);
        const unrelated = '{"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"unrelated"}]}]}}\n';
        const originalHooks = preExisting ? configureHooks(unrelated, command) : unrelated; await writeFile(hookPath, originalHooks);
        await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
        await manager.restore();
        assert.equal(await readFile(path, 'utf8'), original); assert.equal(await readFile(hookPath, 'utf8'), originalHooks);
        assert.equal((await manager.status(path, command)).hook, preExisting ? 'installed' : 'disabled');
        if (preExisting) {
            await manager.removeUnmanagedHook(path, command);
            assert.equal((await manager.status(path, command)).hook, 'disabled');
            assert.deepEqual(JSON.parse(await readFile(hookPath, 'utf8')), JSON.parse(unrelated));
        }
    });
});

const approval = (name, hash = 'a'.repeat(64), newline = '\n') => `[hooks.state.${JSON.stringify(name)}]${newline}trusted_hash = "sha256:${hash}"${newline}`;

test('removing managed and unmanaged hooks revokes changed slots while preserving other approval records', async () => {
    for (const managed of [false, true]) for (const newline of ['\n', '\r\n']) await fixture(async (path, hookPath, manager) => {
        await writeFile(path, '# retain user settings' + newline + 'model="example"' + newline);
        const other = name => ({ type: 'command', command: name });
        await writeFile(hookPath, JSON.stringify({ hooks: { PostToolUse: [
            { matcher: 'Read', hooks: [other('first'), other(command), other('last')] },
            { hooks: [other(command)] }, { hooks: [other('tail')] },
        ] } }));
        if (managed) await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
        const retained = [`${hookPath}:post_tool_use:0:0`, `${hookPath}:pre_tool_use:0:1`, `${hookPath}-other:post_tool_use:0:1`, `${hookPath}:post_tool_use:9:9`];
        const revoked = ['0:1', '0:2', '1:0', '2:0'].map(slot => `${hookPath}:post_tool_use:${slot}`);
        const trust = [...retained, ...revoked].map(name => approval(name, 'a'.repeat(64), newline)).join(newline) + newline + '# Retain the following user comment' + newline;
        await writeFile(path, (await readFile(path, 'utf8')) + '\n' + trust);
        if (managed) await manager.apply(defaults(path), endpoint, token, command);
        else await manager.removeUnmanagedHook(path, command);
        const state = decode(await readFile(path, 'utf8')).hooks.state;
        assert.deepEqual(Object.keys(state).sort(), retained.sort());
        assert.equal(decode(await readFile(path, 'utf8')).model, 'example');
        assert.match(await readFile(path, 'utf8'), /# Retain the following user comment/);
        assert.deepEqual(JSON.parse(await readFile(hookPath, 'utf8')).hooks.PostToolUse, [
            { matcher: 'Read', hooks: [other('first'), other('last')] }, { hooks: [other('tail')] },
        ]);
        if (managed) {
            await manager.restore();
            assert.deepEqual(Object.keys(decode(await readFile(path, 'utf8')).hooks.state).sort(), retained.sort());
        }
    });
});

test('restoring a newly installed hook removes its approval without retaining an otherwise absent config', async () => fixture(async (path, hookPath, manager) => {
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    await writeFile(path, (await readFile(path, 'utf8')) + '\n' + approval(`${hookPath}:post_tool_use:0:0`));
    await manager.restore();
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    await assert.rejects(readFile(hookPath), { code: 'ENOENT' });
}));

test('restore rolls back hook and approval cleanup if backup deletion fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-restore-'));
    try {
        const path = join(dir, 'config.toml'); const hookPath = join(dir, 'hooks.json');
        const vault = secrets(); const remove = vault.delete; let fail = true;
        vault.delete = async key => { if (fail) throw new Error('synthetic vault failure'); await remove(key); };
        const manager = new CodexConfiguration(vault, dir);
        await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
        const config = (await readFile(path, 'utf8')) + '\n' + approval(`${hookPath}:post_tool_use:0:0`);
        await writeFile(path, config); const hooks = await readFile(hookPath, 'utf8');
        await assert.rejects(manager.restore(), /secret storage/);
        assert.equal(await readFile(path, 'utf8'), config); assert.equal(await readFile(hookPath, 'utf8'), hooks);
        assert.equal((await manager.status(path, command)).conflict, false);
        fail = false; await manager.restore();
        await assert.rejects(readFile(path), { code: 'ENOENT' });
        await assert.rejects(readFile(hookPath), { code: 'ENOENT' });
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('setup preserves pre-existing hook approval but revokes stale approval for a newly introduced slot', async () => {
    for (const preExisting of [false, true]) await fixture(async (path, hookPath, manager) => {
        const id = `${hookPath}:post_tool_use:0:0`; const trust = approval(id);
        await writeFile(path, 'model="example"\n\n' + trust);
        if (preExisting) await writeFile(hookPath, configureHooks(null, command));
        await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
        assert.equal((await readFile(path, 'utf8')).includes(trust.trimEnd()), preExisting);
        await manager.restore();
        assert.equal((await readFile(path, 'utf8')).includes(trust.trimEnd()), preExisting);
        if (preExisting) {
            await manager.removeUnmanagedHook(path, command);
            assert.equal(decode(await readFile(path, 'utf8')).hooks, undefined);
        }
    });
});

test('concurrent hook edits during removal preserve external content and roll back approval cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-concurrent-hook-'));
    try {
        const path = join(dir, 'config.toml'); const hookPath = join(dir, 'hooks.json');
        const vault = secrets(); const store = vault.store; const manager = new CodexConfiguration(vault, dir);
        await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
        const config = (await readFile(path, 'utf8')) + '\n' + approval(`${hookPath}:post_tool_use:0:0`);
        await writeFile(path, config); const hooks = await readFile(hookPath, 'utf8');
        const external = JSON.stringify({ ...JSON.parse(hooks), description: 'external update' });
        vault.store = async (key, value) => { await store(key, value); await writeFile(hookPath, external); };
        await assert.rejects(manager.apply(defaults(path), endpoint, token, command), /changed while applying/);
        assert.equal(await readFile(path, 'utf8'), config);
        assert.equal(await readFile(hookPath, 'utf8'), external);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Codex approval metadata survives reopening, updating and restoring without a configuration conflict', async () => fixture(async (path, hookPath, manager) => {
    const original = '# retain this comment\nmodel="synthetic"\n'; await writeFile(path, original);
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    const trust = approval('/synthetic/hooks.json:post_tool_use:0:0');
    await writeFile(path, (await readFile(path, 'utf8')) + '\n' + trust);
    assert.equal((await manager.status(path, command)).conflict, false);
    await manager.apply({ ...defaults(path), files: true, disableAnalytics: false }, endpoint, token, command);
    assert.ok((await readFile(path, 'utf8')).includes(trust));
    const changedTrust = approval('/synthetic/hooks.json:post_tool_use:0:0', 'b'.repeat(64)) + '\n' + approval('/synthetic/other-hooks.json:pre_tool_use:0:0');
    const current = (await readFile(path, 'utf8')).replace(trust, changedTrust);
    await writeFile(path, current); assert.equal((await manager.status(path, command)).conflict, false);
    await manager.restore();
    const restored = await readFile(path, 'utf8'); const values = decode(restored);
    assert.equal(values.model, 'synthetic'); assert.equal(values.otel, undefined);
    assert.ok(restored.startsWith(original));
    assert.equal(values.hooks.state['/synthetic/hooks.json:post_tool_use:0:0'].trusted_hash, 'sha256:' + 'b'.repeat(64));
    assert.equal(Object.keys(values.hooks.state).length, 2);
}));

test('approval-only changes are compatible with hash-only backups from earlier installations', async () => {
    for (const newline of ['\n', '\r\n']) {
        const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-legacy-trust-')); const vault = secrets();
        try {
            const path = join(dir, 'config.toml'); await writeFile(path, 'model="synthetic"' + newline);
            const first = new CodexConfiguration(vault, dir);
            await first.apply({ ...defaults(path), files: true }, endpoint, token, command);
            const key = 'agent-usage-meter.codex.configuration.v1'; const legacy = JSON.parse(await vault.get(key));
            for (const file of legacy.files) delete file.applied;
            await vault.store(key, JSON.stringify(legacy));
            const trust = approval('/synthetic/hooks.json:post_tool_use:0:0', 'c'.repeat(64), newline);
            await writeFile(path, (await readFile(path, 'utf8')) + newline + trust);
            const reopened = new CodexConfiguration(vault, dir);
            assert.equal((await reopened.status(path, command)).conflict, false);
            await reopened.apply({ ...defaults(path), files: true }, endpoint, token, command);
            assert.ok((await readFile(path, 'utf8')).includes(trust.trimEnd()));
            await reopened.restore(); assert.equal(Object.keys(decode(await readFile(path, 'utf8')).hooks.state).length, 1);
        } finally { await rm(dir, { recursive: true, force: true }); }
    }
});

test('approval metadata never hides invalid syntax, managed privacy, inline hook or hook-command edits', async () => fixture(async (path, hookPath, manager) => {
    await writeFile(path, 'model="synthetic"\n');
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    const saved = await readFile(path, 'utf8');
    for (const extra of ['\n[invalid\n', '\n[analytics]\nenabled=true\n', '\n[hooks]\nenabled=false\n']) {
        const altered = saved + extra + '\n' + approval('/synthetic/hooks.json:post_tool_use:0:0');
        await writeFile(path, altered);
        assert.equal((await manager.status(path, command)).conflict, true);
        await assert.rejects(manager.apply({ ...defaults(path), files: true }, endpoint, token, command));
        await assert.rejects(manager.restore());
        assert.equal(await readFile(path, 'utf8'), altered);
    }
    await writeFile(path, saved + '\n' + approval('/synthetic/hooks.json:post_tool_use:0:0'));
    const hooks = JSON.parse(await readFile(hookPath, 'utf8')); hooks.hooks.PostToolUse[0].hooks[0].command = 'different-command';
    const altered = JSON.stringify(hooks); await writeFile(hookPath, altered);
    assert.equal((await manager.status(path, command)).conflict, true);
    await assert.rejects(manager.restore(), /cancelled/); assert.equal(await readFile(hookPath, 'utf8'), altered);
}));

test('restoration retains approval records when the user config did not exist before setup', async () => fixture(async (path, hookPath, manager) => {
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    await writeFile(path, (await readFile(path, 'utf8')) + '\n' + approval('/synthetic/hooks.json:post_tool_use:0:0'));
    await manager.restore(); const restored = decode(await readFile(path, 'utf8'));
    assert.deepEqual(Object.keys(restored), ['hooks']);
    assert.equal(Object.keys(restored.hooks.state).length, 1);
    await assert.rejects(readFile(hookPath), { code: 'ENOENT' });
}));

test('retained approval records do not count as hook registration after restoration or removal', async () => fixture(async (path, hookPath, manager) => {
    const trust = approval('/synthetic/hooks.json:post_tool_use:0:0');
    await writeFile(path, trust);
    assert.deepEqual(await manager.status(path, command), { managed: false, conflict: false, hook: 'disabled' });
    await writeFile(hookPath, configureHooks(null, command));
    assert.deepEqual(await manager.status(path, command), { managed: false, conflict: false, hook: 'installed' });
    await manager.removeUnmanagedHook(path, command);
    assert.deepEqual(await manager.status(path, command), { managed: false, conflict: false, hook: 'disabled' });
    assert.equal(await readFile(path, 'utf8'), trust, 'Hook inspection and removal leave Codex approval records unchanged.');
}));

test('a managed setup from the earlier revision offers an update without replacing its original backup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-upgrade-')), path = join(dir, 'config.toml');
    const original = '# original user settings\nmodel = "synthetic"\n', options = defaults(path);
    const legacy = (await configureToml(original, options, endpoint, token)).replace(/^metrics_exporter =.*$/m, 'metrics_exporter = "none"');
    const { createHash } = require('node:crypto');
    const saved = { version: 1, options, files: [{ path, original, applied: legacy, accepted: [createHash('sha256').update('file:' + legacy).digest('hex')] }] };
    const vault = secrets(); await vault.store('agent-usage-meter.codex.configuration.v1', JSON.stringify(saved));
    const manager = new CodexConfiguration(vault, dir);
    try {
        await writeFile(path, legacy);
        assert.equal((await manager.status()).needsUpdate, true); assert.equal((await manager.status()).conflict, false);
        await manager.apply(options, endpoint, token, command);
        assert.equal((await manager.status()).needsUpdate, false);
        assert.equal(decode(await readFile(path, 'utf8')).otel.metrics_exporter['otlp-http'].endpoint, endpoint + '/v1/metrics');
        await manager.restore(); assert.equal(await readFile(path, 'utf8'), original);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('relative-name consent from older setup does not silently enable full paths on upgrade', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-path-consent-'));
    const path = join(dir, 'config.toml'); const vault = secrets(); const manager = new CodexConfiguration(vault, dir);
    const key = 'agent-usage-meter.codex.configuration.v1'; const original = '# synthetic original settings\n';
    try {
        await writeFile(path, original);
        await manager.apply({ ...defaults(path), files: true, fileNames: true, domains: true }, endpoint, token, command);
        const saved = JSON.parse(await vault.get(key)); saved.configurationRevision = 2; await vault.store(key, JSON.stringify(saved));
        const status = await manager.status(path, command);
        assert.equal(status.options.fileNames, false); assert.equal(status.options.domains, true);
        assert.equal(status.needsUpdate, true); assert.equal(status.conflict, false);
        assert.deepEqual(await manager.observationOptions(), { fileNames: true, domains: true, relativeNamesOnly: true });
        await manager.apply({ ...status.options, fileNames: true }, endpoint, token, command);
        assert.deepEqual(await manager.observationOptions(), { fileNames: true, domains: true, relativeNamesOnly: false });
        assert.equal((await manager.status()).needsUpdate, false);
        assert.equal(JSON.parse(await vault.get(key)).files[0].original, original);
        await manager.restore(); assert.equal(await readFile(path, 'utf8'), original);
    } finally { await rm(dir, { recursive: true, force: true }); }
});


test('collection, updates and restoration preserve unrelated Codex edits', async () => fixture(async (path, hookPath, manager) => {
    await writeFile(path, 'model="synthetic"\n');
    await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    const applied = await readFile(path, 'utf8'); const hookText = await readFile(hookPath, 'utf8');
    const changed = applied.replace('model="synthetic"', 'model="synthetic-other"') + '\n' + approval('/synthetic/hooks.json:post_tool_use:0:0');
    await writeFile(path, changed);
    const status = await manager.status(path, command);
    assert.equal(status.conflict, false); assert.equal(status.collectionConflict, false);
    for (const altered of [changed.replace(token, 'b'.repeat(64)), changed.replace('log_user_prompt = false', 'log_user_prompt = true'), changed + '\n[invalid\n']) {
        await writeFile(path, altered); assert.equal((await manager.status(path, command)).collectionConflict, true);
        await assert.rejects(manager.apply({ ...defaults(path), files: true }, endpoint, token, command), /outside/);
        await assert.rejects(manager.restore(), /cancelled/); assert.equal(await readFile(path, 'utf8'), altered);
    }
    await writeFile(path, changed); await writeFile(hookPath, '{"hooks":{}}\n');
    assert.equal((await manager.status(path, command)).collectionConflict, true);
    await writeFile(hookPath, hookText); await manager.apply({ ...defaults(path), files: true }, endpoint, token, command);
    await manager.restore(); assert.equal(decode(await readFile(path, 'utf8')).model, 'synthetic-other');
    assert.equal(decode(await readFile(path, 'utf8')).otel?.exporter, undefined);
}));
