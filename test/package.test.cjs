// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, mkdir, copyFile, writeFile, rm } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');

test('package discovery allows runtime assets and excludes unrelated files without relying on Git', async () => {
    const root = resolve(__dirname, '..'), directory = await mkdtemp(join(tmpdir(), 'aum-package-'));
    try {
        for (const name of ['package.json', '.vscodeignore']) await copyFile(join(root, name), join(directory, name));
        const runtime = ['dist/extension.cjs', 'dist/cursor-hook.cjs', 'media/dashboard.js', 'media/screenshots/dashboard.png'];
        const unrelated = ['notes.txt', 'src/example.ts', 'dist/debug.txt', 'media/screenshots/extra.png'];
        for (const name of [...runtime, ...unrelated]) {
            await mkdir(join(directory, name, '..'), { recursive: true });
            await writeFile(join(directory, name), 'fictional packaging fixture');
        }
        const listed = execFileSync(process.execPath, [require.resolve('@vscode/vsce/vsce'), 'ls', '--no-dependencies'], { cwd: directory, encoding: 'utf8' }).trim().split('\n');
        for (const name of runtime) assert.ok(listed.includes(name), 'Required runtime asset: ' + name);
        for (const name of unrelated) assert.ok(!listed.includes(name), 'Unrelated files must stay outside the VSIX.');
    } finally { await rm(directory, { recursive: true, force: true }); }
});
