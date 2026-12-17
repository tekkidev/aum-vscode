// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHookCommand } = require('../out/hook-command');
const powershell = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { timeout: 15000, encoding: 'utf8' }).status === 0;

test('POSIX hook commands pass metacharacters as literal path arguments', { skip: process.platform === 'win32' }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aum-shell-'));
    try {
        const helper = join(directory, 'helper space\' "$();`!.cjs');
        const config = join(directory, 'config space\' "$();`!.json');
        await writeFile(helper, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
        for (const provider of ['codex', 'cursor']) {
            const result = execFileSync('/bin/sh', ['-c', createHookCommand(helper, config, provider, 'linux')], { encoding: 'utf8' });
            assert.deepEqual(JSON.parse(result), ['--config', config]);
        }
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Windows Cursor commands quote PowerShell path expressions literally', () => {
    const helper = "C:\\Users\\O'Brien $name`value%!\\cursor-hook.cjs";
    const config = 'C:\\Test Space\\receiver.json';
    assert.equal(createHookCommand(helper, config, 'cursor', 'win32'),
        "node 'C:\\Users\\O''Brien $name`value%!\\cursor-hook.cjs' --config 'C:\\Test Space\\receiver.json'");
    assert.equal(createHookCommand('C:\\Test Space\\codex-hook.cjs', config, 'codex', 'win32'),
        'node "C:\\Test Space\\codex-hook.cjs" --config "C:\\Test Space\\receiver.json"');
    for (const value of ['C:\\%PATH%\\hook.cjs', 'C:\\!value!\\hook.cjs', 'C:\\"value\\hook.cjs']) {
        assert.throws(() => createHookCommand(value, config, 'codex', 'win32'), /shell-safe/);
    }
});

test('PowerShell executes Cursor commands without expanding path expressions', { skip: !powershell }, () => {
    const helper = "C:\\Users\\O'Brien $name`value%!\\cursor-hook.cjs";
    const config = 'C:\\Test Space\\$(Write-Output SYNTHETIC_EXPANDED)\\receiver.json';
    const script = "$name = 'SYNTHETIC_EXPANDED'; function node { ConvertTo-Json -InputObject @($args) -Compress }; " + createHookCommand(helper, config, 'cursor', 'win32');
    const result = execFileSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 15000 });
    assert.deepEqual(JSON.parse(result), [helper, '--config', config]);
});

test('hook commands reject control characters in either fixed path', () => {
    for (const platform of ['linux', 'darwin', 'win32']) for (const provider of ['codex', 'cursor']) {
        for (const value of ['bad\npath', 'bad\rpath', 'bad\0path']) {
            assert.throws(() => createHookCommand(value, 'config', provider, platform), /shell-safe/);
            assert.throws(() => createHookCommand('helper', value, provider, platform), /shell-safe/);
        }
    }
});
