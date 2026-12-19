// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ClaudeConfiguration } = require('../out/claude-configuration');
const { CursorConfiguration } = require('../out/cursor-configuration');

const providers = [
    { name: 'Claude', base: {}, file: 'settings.json', create: (secrets, storage) => new ClaudeConfiguration(secrets, storage),
        apply: (configuration, path) => configuration.apply({ path }, 'http://127.0.0.1:4821', 'a'.repeat(64)) },
    { name: 'Cursor', base: { version: 1 }, file: 'hooks.json', create: (secrets, storage) => new CursorConfiguration(secrets, storage),
        apply: (configuration, path) => configuration.apply({ path, files: false, fileNames: false, domains: false }, 'node /synthetic/cursor-hook.cjs') },
];
async function fixture(provider, run) {
    const directory = await mkdtemp(join(tmpdir(), 'aum-configuration-recovery-'));
    const data = new Map();
    const secrets = { async get(key) { return data.get(key); }, async store(key, value) { data.set(key, value); }, async delete(key) { data.delete(key); } };
    const path = join(directory, provider.file), storage = join(directory, 'storage');
    try { await run({ path, storage, secrets, data }); }
    finally { await rm(directory, { recursive: true, force: true }); }
}
for (const provider of providers) {
    for (const missing of [false, true]) for (const edited of [false, true]) {
        test(provider.name + ' restore remains retryable after backup cleanup fails (' + (missing ? 'missing' : 'existing') + ' original, ' + (edited ? 'unrelated edits' : 'unchanged') + ')', async () => fixture(provider, async ({ path, storage, secrets, data }) => {
            const original = JSON.stringify({ ...provider.base, custom: 'original' });
            if (!missing) await writeFile(path, original);
            let fail = true;
            const configuration = provider.create({ ...secrets, async delete(key) {
                if (fail) { fail = false; throw new Error('synthetic keyring failure'); }
                await secrets.delete(key);
            } }, storage);
            await provider.apply(configuration, path);
            if (edited) {
                const current = JSON.parse(await readFile(path, 'utf8')); current.custom = 'external edit';
                await writeFile(path, JSON.stringify(current));
            }
            const before = await readFile(path, 'utf8');
            await assert.rejects(configuration.restore(), /secret storage/);
            assert.equal(await readFile(path, 'utf8'), before, 'Failed cleanup restores the managed configuration.');
            assert.equal(data.size, 1);
            const status = await configuration.status(); assert.equal(status.conflict, false); assert.equal(status.configured, true);
            await configuration.restore();
            if (edited) assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...provider.base, custom: 'external edit' });
            else if (missing) await assert.rejects(readFile(path), { code: 'ENOENT' });
            else assert.equal(await readFile(path, 'utf8'), original);
            assert.equal(data.size, 0); assert.equal((await configuration.status()).managed, false);
        }));
    }
    test(provider.name + ' failed restore cleanup preserves a concurrent file edit and its recovery backup', async () => fixture(provider, async ({ path, storage, secrets, data }) => {
        const concurrent = '{"custom":"concurrent external edit"}';
        const configuration = provider.create({ ...secrets, async delete() {
            await writeFile(path, concurrent); throw new Error('synthetic keyring failure');
        } }, storage);
        await provider.apply(configuration, path);
        await assert.rejects(configuration.restore(), /secret storage/);
        assert.equal(await readFile(path, 'utf8'), concurrent); assert.equal(data.size, 1);
    }));
}
