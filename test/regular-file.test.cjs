// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CodexConfiguration } = require('../out/configuration');

test('configuration rejects a symlink substituted during open before reading it', async t => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'aum-file-race-'));
    const path = join(directory, 'config.toml'), target = join(directory, 'target.toml');
    const nativeOpen = fs.open; let reads = 0, closed = 0, replaced = false;
    try {
        await fs.writeFile(path, 'model = "synthetic-original"\n');
        await fs.writeFile(target, 'model = "synthetic-private"\n');
        t.mock.method(fs, 'open', async (candidate, flags, ...rest) => {
            if (candidate !== path || typeof flags !== 'number') return nativeOpen(candidate, flags, ...rest);
            if (!replaced) { replaced = true; await fs.rm(path); await fs.symlink(target, path); }
            // Exercise platforms without O_NOFOLLOW using real files and handles.
            const file = await nativeOpen(candidate, flags & ~(constants.O_NOFOLLOW || 0), ...rest);
            const read = file.read.bind(file), close = file.close.bind(file);
            file.read = async (...args) => { reads++; return read(...args); };
            file.close = async () => { closed++; return close(); };
            return file;
        });
        const values = new Map();
        const secrets = { get: async key => values.get(key), store: async (key, value) => values.set(key, value), delete: async key => values.delete(key) };
        const app = new CodexConfiguration(secrets, directory);
        await assert.rejects(app.apply({ path, disableAnalytics: true, disableFeedback: true, files: false }, 'http://127.0.0.1:4819', 'a'.repeat(64), 'synthetic-hook'), /[Ss]ymbolic.link|[Cc]annot read/);
        assert.equal(reads, 0, 'Reject the replacement before reading any target contents.');
        assert.equal(closed, 1, 'Close the rejected handle.');
        assert.equal(await fs.readFile(target, 'utf8'), 'model = "synthetic-private"\n');
    } finally { t.mock.restoreAll(); await fs.rm(directory, { recursive: true, force: true }); }
});

const { openRegularFile } = require('../out/regular-file');
async function isolated(run) {
    const directory = await fs.mkdtemp(join(tmpdir(), 'aum-regular-file-'));
    try { await run(join(directory, 'source'), directory); }
    finally { await fs.rm(directory, { recursive: true, force: true }); }
}
test('an accepted handle keeps reading the original file if the path is replaced later', () => isolated(async (path, directory) => {
    await fs.writeFile(path, 'synthetic-original');
    const { file, stat } = await openRegularFile(path);
    try {
        assert.equal(stat.size, Buffer.byteLength('synthetic-original'));
        await fs.rename(path, join(directory, 'old'));
        await fs.writeFile(path, 'synthetic-replacement');
        assert.equal(await file.readFile('utf8'), 'synthetic-original');
    } finally { await file.close(); }
}));
test('regular-file replacement during validation is rejected and the handle is closed', async t => isolated(async (path, directory) => {
    await fs.writeFile(path, 'synthetic-original');
    const nativeOpen = fs.open; let file;
    t.mock.method(fs, 'open', async (...args) => {
        file = await nativeOpen(...args);
        await fs.rename(path, join(directory, 'old'));
        await fs.writeFile(path, 'synthetic-replacement');
        return file;
    });
    try {
        await assert.rejects(openRegularFile(path), /Source changed/);
        await assert.rejects(file.stat(), { code: 'EBADF' });
    } finally { t.mock.restoreAll(); }
}));
test('failed path validation closes the handle and preserves the filesystem error', async t => isolated(async path => {
    await fs.writeFile(path, 'synthetic-original');
    const nativeOpen = fs.open; let file;
    t.mock.method(fs, 'open', async (...args) => { file = await nativeOpen(...args); return file; });
    t.mock.method(fs, 'lstat', async () => { throw Object.assign(new Error('synthetic metadata failure'), { code: 'EACCES' }); });
    try {
        await assert.rejects(openRegularFile(path), { code: 'EACCES' });
        await assert.rejects(file.stat(), { code: 'EBADF' });
    } finally { t.mock.restoreAll(); }
}));
test('directories, symlinks and missing files cannot be read as regular files', () => isolated(async (path, directory) => {
    await assert.rejects(openRegularFile(path), { code: 'ENOENT' });
    await assert.rejects(openRegularFile(directory));
    await fs.writeFile(path, 'synthetic-target');
    const alias = join(directory, 'alias'); await fs.symlink(path, alias);
    await assert.rejects(openRegularFile(alias), { code: 'ELOOP' });
}));
test('opening a FIFO without a writer fails without blocking', { skip: process.platform === 'win32', timeout: 3000 }, () => isolated(async path => {
    require('node:child_process').execFileSync('mkfifo', [path]);
    await assert.rejects(openRegularFile(path), /Not a regular file/);
}));
