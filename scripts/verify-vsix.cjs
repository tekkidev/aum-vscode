// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { resolve } = require('node:path');
const source = require('../package.json');
const file = process.argv[2];
assert.ok(file, 'Pass the VSIX path.');
const extract = entry => execFileSync('unzip', ['-p', resolve(file), entry], { maxBuffer: 4 * 1024 * 1024 });
const manifest = JSON.parse(extract('extension/package.json'));
assert.equal(manifest.publisher, 'vadikus'); assert.equal(manifest.name, 'agent-usage-meter');
assert.equal(manifest.publisher, source.publisher); assert.equal(manifest.name, source.name);
assert.equal(manifest.version, source.version); assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.equal(manifest.repository.url, 'https://github.com/tekkidev/aum-vscode.git');
const entries = execFileSync('unzip', ['-Z1', resolve(file)], { encoding: 'utf8' }).trim().split('\n');
const allowed = new Set(['[Content_Types].xml', 'extension.vsixmanifest', ...[
    'package.json', 'readme.md', 'changelog.md', 'LICENSE.txt', 'SECURITY.md', 'ThirdPartyNotices.md',
    'dist/extension.cjs', 'dist/codex-hook.cjs', 'dist/cursor-hook.cjs', 'dist/history-worker.cjs', 'dist/sqlite.wasm',
    'media/dashboard.css', 'media/dashboard.js', 'media/activity-data.js', 'media/icon.png', 'media/logo.svg',
    'media/screenshots/dashboard.png',
].map(file => 'extension/' + file)]);
const languages = manifest.contributes.configuration.properties['agent-usage-meter.language'].enum.filter(value => value !== 'system');
for (const language of languages) {
    const suffix = language === 'en' ? '' : '.' + language.toLowerCase();
    allowed.add('extension/package.nls' + suffix + '.json'); allowed.add('extension/media/locales/bundle.l10n' + suffix + '.json');
}
assert.deepEqual([...entries].sort(), [...allowed].sort(), 'Ship only runtime files and public package assets.');
for (const entry of ['dist/extension.cjs', 'dist/codex-hook.cjs', 'dist/cursor-hook.cjs', 'dist/history-worker.cjs', 'dist/sqlite.wasm', 'LICENSE.txt', 'SECURITY.md', 'ThirdPartyNotices.md', 'media/screenshots/dashboard.png']) {
    assert.ok(entries.includes('extension/' + entry), 'Required package content: ' + entry);
}
assert.equal(extract('extension/media/screenshots/dashboard.png').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
assert.match(extract('extension/readme.md').toString('utf8'), /https:\/\/[^\s)]+aum-vscode[^\s)]+media\/screenshots\/dashboard\.png/);
console.log(`Validated ${manifest.publisher}.${manifest.name} ${manifest.version} and its packaged assets.`);
