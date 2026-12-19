// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const { CodexConfiguration } = require('../out/configuration');
const { ClaudeConfiguration } = require('../out/claude-configuration');
const { CursorConfiguration } = require('../out/cursor-configuration');
const { parseTOML, getStaticTOMLValue } = require('toml-eslint-parser');
// Captured from the released setup implementations, with synthetic paths and credentials.
const releases = require('./fixtures/configuration-releases.json');
for (const [version, providers] of Object.entries(releases)) for (const [provider, captured] of Object.entries(providers)) {
    for (const edited of [false, true]) test(`${provider}: ${version} setup updates and restores${edited ? ' after unrelated edits' : ''}`, async () => {
        const directory = await mkdtemp(join(tmpdir(), 'aum-release-upgrade-'));
        try {
            const remap = value => typeof value === 'string' && value.startsWith('/synthetic/user/') ? join(directory, ...value.slice('/synthetic/user/'.length).split('/')) : Array.isArray(value) ? value.map(remap) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item)])) : value;
            const { backup, files, command } = remap(captured); const key = 'agent-usage-meter.' + provider + '.configuration.v1';
            const vault = new Map([[key, JSON.stringify(backup)]]);
            const secrets = { get: async key => vault.get(key), store: async (key, value) => vault.set(key, value), delete: async key => vault.delete(key) };
            for (const file of files) { await mkdir(dirname(file.path), { recursive: true }); await writeFile(file.path, file.text); }
            const path = files[0].path;
            if (edited) {
                const text = await readFile(path, 'utf8');
                const changed = provider === 'codex' ? text.replace('model="synthetic"', 'model="synthetic-updated"') : JSON.stringify({ ...JSON.parse(text), custom: 'preserve' });
                await writeFile(path, changed);
            }
            const Manager = { codex: CodexConfiguration, claude: ClaudeConfiguration, cursor: CursorConfiguration }[provider];
            const manager = new Manager(secrets, join(directory, 'locks'));
            const status = provider === 'codex' ? await manager.status(path, command) : provider === 'cursor' ? await manager.status(command) : await manager.status();
            assert.equal(status.conflict, false);
            if (provider === 'codex') {
                await manager.apply(status.options, 'http://127.0.0.1:4819', 'a'.repeat(64), command);
                assert.equal((await manager.observationOptions()).fileNames, version === 'v0.1.1' ? false : true, 'Upgrades preserve earlier path-consent scope.');
            } else if (provider === 'claude') await manager.apply(status.options, 'http://127.0.0.1:4821', 'a'.repeat(64));
            else await manager.apply(status.options, command);
            await manager.restore(); assert.equal(vault.has(key), false);
            const original = backup.files?.[0].original ?? backup.original;
            const restored = await readFile(path, 'utf8');
            if (!edited) assert.equal(restored, original);
            else if (provider === 'codex') { assert.equal(getStaticTOMLValue(parseTOML(restored)).model, 'synthetic-updated'); assert.ok(restored.includes('# Preserve this comment.')); }
            else { const result = JSON.parse(restored); assert.equal(result.custom, 'preserve'); assert.equal(result.env?.CLAUDE_CODE_ENABLE_TELEMETRY, undefined); }
            for (const file of backup.files?.slice(1) ?? []) if (file.original === null) await assert.rejects(readFile(file.path), { code: 'ENOENT' });
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
}
