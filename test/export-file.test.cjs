// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmod, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { writeExport, ExportError } = require('../out/export-file');

async function isolated(run) {
    const directory = await mkdtemp(join(tmpdir(), 'aum-export-'));
    try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('confirmed exports create private files and replace complete JSON, CSV and binary files', () => isolated(async directory => {
    for (const [name, content] of [['history.json', '{"events":[]}'], ['history.csv', 'time,source\n'], ['history.sqlite', Buffer.from('SQLite format 3\0example')]]) {
        const path = join(directory, name);
        await writeExport(path, async () => content);
        assert.deepEqual(await readFile(path), Buffer.from(content));
        await writeFile(path, 'old export');
        if (process.platform !== 'win32') await chmod(path, 0o644);
        await writeExport(path, async () => { assert.equal(await readFile(path, 'utf8'), 'old export'); return content; });
        assert.deepEqual(await readFile(path), Buffer.from(content));
        if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
    assert.deepEqual((await readdir(directory)).sort(), ['history.csv', 'history.json', 'history.sqlite']);
}));

test('failed export generation preserves existing content and leaves no temporary file', () => isolated(async directory => {
    const path = join(directory, 'history.json'); await writeFile(path, 'old export');
    await assert.rejects(writeExport(path, async () => { throw new Error('synthetic generation failure'); }), /generation failure/);
    assert.equal(await readFile(path, 'utf8'), 'old export'); assert.deepEqual(await readdir(directory), ['history.json']);
}));

test('a destination created or replaced during export is preserved and acknowledged', () => isolated(async directory => {
    const path = join(directory, 'history.json');
    await assert.rejects(writeExport(path, async () => { await writeFile(path, 'another writer'); return 'export'; }), ExportError);
    assert.equal(await readFile(path, 'utf8'), 'another writer');
    const replacement = join(directory, 'replacement'); await writeFile(replacement, 'newer content');
    await assert.rejects(writeExport(path, async () => { await rename(replacement, path); return 'export'; }), ExportError);
    assert.equal(await readFile(path, 'utf8'), 'newer content'); assert.deepEqual(await readdir(directory), ['history.json']);
}));

test('export destinations reject directories and symlinks without modifying their targets', () => isolated(async directory => {
    await assert.rejects(writeExport(directory, async () => 'export'), ExportError);
    const target = join(directory, 'target.json'), alias = join(directory, 'alias.json');
    await writeFile(target, 'untouched'); await symlink(target, alias);
    await assert.rejects(writeExport(alias, async () => 'export'), ExportError);
    assert.equal(await readFile(target, 'utf8'), 'untouched');
}));
