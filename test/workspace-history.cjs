// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, readFile, stat } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { envelope, log } = require('./fixtures.cjs');

exports.testWorkspaceHistory = async ({ page, executable, profile, workspace, directory, port, token, historyPath }) => {
    const lock = join(dirname(historyPath), '.history.lock');
    const command = async name => {
        await page.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 30000 });
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+P' : 'Control+Shift+P');
        const input = page.locator('.quick-input-widget input').first(); await input.fill('>' + name);
        const row = page.locator('.quick-input-list .monaco-list-row').filter({ hasText: name }).first();
        await row.waitFor({ state: 'visible', timeout: 30000 }); await input.press('Enter');
    };
    const dashboard = async () => {
        await command('Agent Usage Meter: Open Dashboard');
        for (let i = 0; i < 300; i++) {
            for (const frame of page.frames()) {
                if (frame.isDetached()) continue;
                try {
                    if (await frame.locator('#receiver-toggle').count()) {
                        await frame.locator('#receiver-toggle').waitFor({ state: 'visible' }); return frame;
                    }
                } catch (error) { if (!frame.isDetached()) throw error; }
            }
            await delay(100);
        }
        throw new Error('The dashboard did not reopen after the workspace change.');
    };
    const unlocked = async () => {
        for (let i = 0; i < 100; i++) {
            try { await stat(lock); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
            await delay(100);
        }
        assert.fail('The previous workspace retained its history lock after collection stopped or the window reloaded.');
    };
    const changeFolder = async (folder, previous) => {
        const launched = spawnSync(executable, ['--no-sandbox', '--disable-workspace-trust', '--user-data-dir', profile, '--extensions-dir', join(directory, 'extensions'), '--reuse-window', folder],
            { encoding: 'utf8', timeout: 15000, env: { ...process.env, CODEX_HOME: directory, OTEL_SDK_DISABLED: 'true', OTEL_PROPAGATORS: 'none' } });
        assert.equal(launched.status, 0, 'The isolated editor could not change workspace.');
        for (let i = 0; i < 300 && !previous.isDetached(); i++) await delay(100);
        assert.ok(previous.isDetached(), 'Opening a different folder reloads the existing editor window.');
        await unlocked(); return dashboard();
    };
    let view = await dashboard();
    const start = async () => {
        await command('Agent Usage Meter: Start Collection');
        await view.locator('#live[data-running=true]').waitFor({ state: 'visible' }).catch(async error => {
            throw new Error(error.message + '\nDashboard error: ' + await view.locator('#error').innerText() + '\nDialogs: ' + await page.locator('.monaco-dialog-box').allTextContents());
        });
    };
    await start();
    if (!token) token = JSON.parse(await readFile(join(profile, 'User', 'globalStorage', 'vadikus.agent-usage-meter', 'receiver-' + port + '.json'), 'utf8')).token;
    assert.match(token, /^[a-f0-9]{64}$/);
    const response = await fetch('http://127.0.0.1:' + port + '/v1/logs', { method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(envelope([log('codex.tool_result', { tool_name: 'synthetic_workspace_handover', success: true })])) });
    assert.equal(response.status, 200); await view.locator('#calls').filter({ hasText: /^1$/ }).waitFor({ state: 'visible' });
    const tile = await view.locator('.freshness-heatmap rect').first().boundingBox();
    assert.ok(Math.abs(tile.width - tile.height) < 0.1, 'The native dashboard uses square freshness tiles.');
    await view.locator('#receiver-toggle').click(); await view.locator('#live[data-running=false]').waitFor({ state: 'visible' });
    await unlocked(); assert.ok((await readFile(historyPath)).includes(Buffer.from('synthetic_workspace_handover')));
    await start();
    const other = join(directory, 'workspace-other'); await mkdir(other);
    view = await changeFolder(other, view);
    await view.locator('#calls').filter({ hasText: /^0$/ }).waitFor({ state: 'visible' });
    assert.equal(await view.locator('#live').getAttribute('data-running'), 'false', 'The new folder starts stopped with its own history.');
    view = await changeFolder(workspace, view);
    await view.locator('#calls').filter({ hasText: /^1$/ }).waitFor({ state: 'visible' }); await unlocked();
    assert.ok(!/history is in use/i.test(await view.locator('#error').innerText()));
    await start();
    const before = view; await command('Developer: Reload Window');
    for (let i = 0; i < 300 && !before.isDetached(); i++) await delay(100);
    assert.ok(before.isDetached()); await unlocked(); view = await dashboard();
    await view.locator('#calls').filter({ hasText: /^1$/ }).waitFor({ state: 'visible' }); await unlocked();
    assert.equal(await view.locator('#live').getAttribute('data-running'), 'false');
    console.log('PASS: Stop collection releases history; same-window folder changes and Reload Window preserve isolated workspace history without leaving locks.');
};
