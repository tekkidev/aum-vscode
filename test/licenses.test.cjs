// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { build } = require('esbuild');

test('third-party notices cover actual bundled packages, full license texts and icon artwork', async () => {
    const root = resolve(__dirname, '..'); const notices = readFileSync(join(root, 'ThirdPartyNotices.md'), 'utf8');
    const result = await build({ absWorkingDir: root, entryPoints: ['src/extension.ts', 'src/hook.ts', 'src/cursor-hook.ts', 'src/history-worker.ts'],
        outdir: 'license-audit', write: false, metafile: true, bundle: true, platform: 'node', format: 'cjs',
        target: 'node20', external: ['vscode'], minify: true, keepNames: true, legalComments: 'eof', logLevel: 'silent' });
    const bundled = new Set(Object.keys(result.metafile.inputs).filter(name => name.startsWith('node_modules/')).map(name => {
        const parts = name.split('/'); return parts.slice(1, parts[1].startsWith('@') ? 3 : 2).join('/');
    }));
    assert.deepEqual([...bundled].sort(), ['eslint-visitor-keys', 'sql.js', 'toml-eslint-parser']);
    for (const name of [...bundled, 'bootstrap-icons']) {
        assert.ok(notices.includes(name === 'bootstrap-icons' ? 'Bootstrap Icons' : name));
        assert.ok(notices.includes(readFileSync(join(root, 'node_modules', name, 'LICENSE'), 'utf8').trim()), 'Retain the full ' + name + ' license and copyright text.');
    }
    assert.ok(notices.includes(readFileSync(join(root, 'node_modules/sql.js/AUTHORS'), 'utf8').trim()));
    assert.match(notices, /SQLite.*public domain/s); assert.match(notices, /adapted robot logo/);
    assert.ok(!readdirSync(join(root, 'media')).some(name => /\.(woff2?|ttf|otf)$/i.test(name)), 'The SVG-only icon inventory does not silently gain an unattributed font.');
});
