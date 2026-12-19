// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CodexConfiguration } = require('../out/configuration');
const { ClaudeConfiguration } = require('../out/claude-configuration');
const { CursorConfiguration } = require('../out/cursor-configuration');
const { parseTOML, getStaticTOMLValue } = require('toml-eslint-parser');
// Synthetic configuration output captured from the released 0.1.4 generators.
const legacy = require('./fixtures/configuration-0.1.4.json');
const digest = value => createHash('sha256').update(value === null ? 'missing' : 'file:' + value).digest('hex');
const endpoint = 'http://127.0.0.1:4819', token = 'a'.repeat(64);
const decode = value => getStaticTOMLValue(parseTOML(value));
async function fixture(provider, run) {
    const directory = await mkdtemp(join(tmpdir(), 'aum-upgrade-'));
    try {
        const path = join(directory, provider === 'codex' ? 'config.toml' : provider === 'claude' ? 'settings.json' : 'hooks.json');
        const hooks = join(directory, 'hooks.json'); const data = legacy[provider]; const vault = new Map();
        const secrets = { get: async key => vault.get(key), store: async (key,value) => vault.set(key,value), delete: async key => vault.delete(key) };
        let options, backup, manager;
        if (provider === 'codex') {
            options = { path, disableAnalytics: true, disableFeedback: true, files: true, fileNames: true, domains: true };
            backup = { version: 1, configurationRevision: 3, options, files: [{ path, original: data.original, applied: data.applied, accepted: [digest(data.original), digest(data.applied)] }, { path: hooks, original: data.hooksOriginal, applied: data.hooksApplied, accepted: [digest(data.hooksOriginal), digest(data.hooksApplied)] }] };
            manager = new CodexConfiguration(secrets, directory); await writeFile(hooks, data.hooksApplied);
        } else if (provider === 'claude') {
            options = { path }; backup = { version: 1, path, original: data.original, accepted: [digest(data.original), digest(data.applied)] };
            manager = new ClaudeConfiguration(secrets, directory);
        } else {
            options = { path, files: true, fileNames: true, domains: true }; backup = { version: 1, options, original: data.original, accepted: [digest(data.original), digest(data.applied)] };
            manager = new CursorConfiguration(secrets, directory);
        }
        vault.set('agent-usage-meter.' + provider + '.configuration.v1', JSON.stringify(backup));
        await writeFile(path, data.applied); await run({ manager, path, hooks, options, data, vault, backup });
    } finally { await rm(directory, { recursive: true, force: true }); }
}
for (const provider of ['codex', 'claude', 'cursor']) {
    test(provider + ': unmodified 0.1.4 backup can be resumed, updated and restored', () => fixture(provider, async ({manager,path,options,data}) => {
        assert.equal((await manager.status(undefined, data.command)).conflict, false);
        if (provider === 'codex') await manager.apply(options, endpoint, token, data.command);
        else if (provider === 'claude') await manager.apply(options, 'http://127.0.0.1:4821', token);
        else await manager.apply(options, data.command);
        await manager.restore(); assert.equal(await readFile(path, 'utf8'), data.original);
    }));
}
test('Codex: 0.1.4 upgrade preserves new model, unrelated OTel fields and comments during update and restore', () => fixture('codex', async ({manager,path,options,data}) => {
    const edited = data.applied.replace('model="synthetic"','model="synthetic-next"').replace('environment="synthetic-local"','environment="synthetic-next"') + '\n# External user note.\n';
    await writeFile(path, edited); assert.equal((await manager.status(path,data.command)).conflict, false);
    await manager.apply(options, endpoint, token, data.command); await manager.restore();
    const restored = await readFile(path,'utf8'); assert.equal(decode(restored).model,'synthetic-next'); assert.equal(decode(restored).otel.environment,'synthetic-next');
    assert.ok(restored.includes('# External user note.')); assert.ok(!restored.includes(token));
}));
test('Claude: hash-only 0.1.4 backup preserves permissions, unrelated environment and custom status line', () => fixture('claude', async ({manager,path,options,data}) => {
    const edited = JSON.parse(data.applied); edited.permissions.allow = ['Read(src/)']; edited.env.CUSTOM='updated'; edited.statusLine={type:'command',command:'synthetic-user-line'};
    await writeFile(path,JSON.stringify(edited)); assert.equal((await manager.status()).conflict,false);
    await manager.apply(options,'http://127.0.0.1:4821',token);
    const installed=JSON.parse(await readFile(path,'utf8')); installed.permissions.deny.push('Read(private/)');
    assert.equal(installed.statusLine.command,'synthetic-user-line');
    const changedPrivacy=JSON.stringify({...installed,env:{...installed.env,OTEL_LOG_USER_PROMPTS:'1'}});
    await writeFile(path,changedPrivacy); assert.equal((await manager.status()).conflict,true);
    await assert.rejects(manager.restore(),/outside/); assert.equal(await readFile(path,'utf8'),changedPrivacy);
    await writeFile(path,JSON.stringify(installed)); assert.equal((await manager.status()).conflict,false);
    await manager.restore(); const restored=JSON.parse(await readFile(path,'utf8'));
    assert.deepEqual(restored.permissions.deny,['Read(.env)','Read(private/)']);
    assert.equal(restored.env.CUSTOM,'updated'); assert.deepEqual(restored.permissions.allow,['Read(src/)']); assert.equal(restored.statusLine.command,'synthetic-user-line');
    assert.ok(!JSON.stringify(restored).includes(token));
}));
test('Codex: unrelated hook additions and JSON formatting survive upgrade and restoration', () => fixture('codex', async ({manager,path,hooks,data}) => {
    const edited=JSON.parse(data.hooksApplied);edited.hooks.PostToolUse.unshift({hooks:[{type:'command',command:'synthetic-new-hook'}]}); edited.custom='keep';
    await writeFile(hooks,JSON.stringify(edited)); assert.equal((await manager.status(path,data.command)).conflict,false);
    await manager.restore(); const restored=JSON.parse(await readFile(hooks,'utf8'));
    assert.equal(restored.custom,'keep'); assert.equal(restored.hooks.PostToolUse.length,1); assert.equal(restored.hooks.PostToolUse[0].hooks[0].command,'synthetic-new-hook');
}));
test('Cursor: hash-only 0.1.4 backup preserves unrelated hooks and formatting changes', () => fixture('cursor', async ({manager,path,options,data}) => {
    const edited=JSON.parse(data.applied);edited.hooks.postToolUse.push({command:'synthetic-later-hook'}); edited.custom='keep';
    await writeFile(path,JSON.stringify(edited));assert.equal((await manager.status(data.command)).conflict,false);
    await manager.apply(options,data.command);await manager.restore();const restored=JSON.parse(await readFile(path,'utf8'));
    assert.deepEqual(restored.hooks.postToolUse,[{command:'synthetic-existing-hook'},{command:'synthetic-later-hook'}]);assert.equal(restored.custom,'keep');
}));

for (const provider of ['codex', 'claude', 'cursor']) {
    test(provider + ': genuine managed changes from 0.1.4 still block update and restore', () => fixture(provider, async ({manager,path,hooks,options,data}) => {
        let changes;
        if (provider === 'codex') changes = [data.applied.replace(token,'b'.repeat(64)), data.applied.replace('log_user_prompt = false','log_user_prompt = true')];
        else if (provider === 'claude') changes = [data.applied.replace(token,'b'.repeat(64)), data.applied.replace('"OTEL_LOG_USER_PROMPTS": "0"','"OTEL_LOG_USER_PROMPTS": "1"')];
        else changes = [data.applied.replace('"timeout": 2','"timeout": 3'), data.applied.replace('cursor-hook.cjs','changed-hook.cjs')];
        for (const edited of changes) {
            await writeFile(path,edited); const status = provider === 'cursor' ? await manager.status(data.command) : await manager.status(path,data.command);
            assert.equal(status.conflict,true);
            if (provider === 'codex') await assert.rejects(manager.apply(options,endpoint,token,data.command),/outside/);
            else if (provider === 'claude') await assert.rejects(manager.apply(options,'http://127.0.0.1:4821',token),/outside/);
            else await assert.rejects(manager.apply(options,data.command),/outside/);
            await assert.rejects(manager.restore(),/outside/); assert.equal(await readFile(path,'utf8'),edited);
        }
        if (provider === 'codex') {
            await writeFile(path,data.applied); const changed=data.hooksApplied.replace('"timeout": 2','"timeout": 3'); await writeFile(hooks,changed);
            assert.equal((await manager.status(path,data.command)).conflict,true); await assert.rejects(manager.restore(),/outside/);
        }
    }));
    test(provider + ': formatting-only changes to 0.1.4 configuration restore exactly', () => fixture(provider, async ({manager,path,hooks,data}) => {
        if (provider === 'codex') {
            await writeFile(path,data.applied.replace(/\n/g,'\r\n')); await writeFile(hooks,JSON.stringify(JSON.parse(data.hooksApplied)));
        } else await writeFile(path,JSON.stringify(JSON.parse(data.applied)));
        assert.equal((provider === 'cursor' ? await manager.status(data.command) : await manager.status(path,data.command)).conflict,false);
        await manager.restore(); assert.equal(await readFile(path,'utf8'),data.original);
    }));
}

for (const provider of ['codex', 'claude']) {
    test(provider + ': rebasing restores existing exporters and refuses an oversized restoration', () => fixture(provider, async ({manager,path,options,data,vault}) => {
        vault.clear();
        const initial = provider === 'codex'
            ? 'model="synthetic"\n[otel]\nexporter="' + 'x'.repeat(40000) + '"\n'
            : JSON.stringify({ env: { OTEL_LOG_USER_PROMPTS: 'x'.repeat(40000) } });
        await writeFile(path,initial);
        if (provider === 'codex') await manager.apply(options,endpoint,token,data.command);
        else await manager.apply(options,'http://127.0.0.1:4821',token);
        const installed = await readFile(path,'utf8');
        const edited = provider === 'codex' ? installed + '\ncustom="' + 'y'.repeat(30000) + '"\n'
            : JSON.stringify({ ...JSON.parse(installed), custom: 'y'.repeat(30000) });
        await writeFile(path,edited); await assert.rejects(manager.restore(),provider === 'codex' ? /outside/ : /64 KiB/);
        assert.equal(await readFile(path,'utf8'),edited, 'An oversized merge must leave the current configuration intact.');
        const smaller = provider === 'codex' ? installed.replace('model="synthetic"','model="synthetic-next"')
            : JSON.stringify({ ...JSON.parse(installed), custom: 'preserve' });
        await writeFile(path,smaller); await manager.restore();
        const restored=await readFile(path,'utf8');
        if (provider === 'codex') { assert.equal(decode(restored).otel.exporter,'x'.repeat(40000)); assert.equal(decode(restored).model,'synthetic-next'); }
        else { assert.equal(JSON.parse(restored).env.OTEL_LOG_USER_PROMPTS,'x'.repeat(40000)); assert.equal(JSON.parse(restored).custom,'preserve'); }
    }));
}
