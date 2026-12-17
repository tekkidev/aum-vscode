// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { targetPathDetails } = require('../out/target-path');

test('target folders follow POSIX, Windows drive and UNC path semantics on every host', () => {
    for (const [path, folder, native] of [
        ['/synthetic/project/src/example.ts', '/synthetic/project/src', 'linux'],
        ['/Users/example/Project/file #1.ts', '/Users/example/Project', 'darwin'],
        ['/Users/example/資料/notes.md', '/Users/example/資料', 'darwin'],
        ['C:/Users/Example/資料/file #1.ts', 'C:/Users/Example/資料', 'win32'],
        ['/example.ts', '/', 'linux'], ['/', '/', 'linux'],
        ['D:/Project/src/example.ts', 'D:/Project/src', 'win32'],
        ['C:/example.ts', 'C:/', 'win32'], ['C:/', 'C:/', 'win32'],
        ['//server/share/folder/example.ts', '//server/share/folder', 'win32'],
        ['//server/share/example.ts', '//server/share/', 'win32'],
        ['//server/share/', '//server/share/', 'win32'],
    ]) {
        for (const platform of ['linux', 'darwin', 'win32']) {
            const actual = targetPathDetails(path, false, platform);
            assert.equal(actual.folder, folder);
            assert.equal(actual.local, native === 'win32' ? platform === 'win32' : platform !== 'win32');
            assert.equal(targetPathDetails(path, true, platform).folder, path);
        }
    }
});
test('legacy relative paths remain copyable metadata and cannot be revealed against an assumed directory', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
        assert.deepEqual(targetPathDetails('src/example.ts', false, platform), { folder: 'src', local: false });
    }
    for (const value of [undefined, '', 'file:///synthetic/file', 'C:relative.ts', '/synthetic/../secret', '/synthetic/file\u0000', '//?/C:/file']) {
        assert.equal(targetPathDetails(value), undefined);
    }
});
