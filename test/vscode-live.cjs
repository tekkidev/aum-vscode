// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, readFile, appendFile, rm, readdir } = require('node:fs/promises');
const { createServer } = require('node:net');
const { dirname, join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');
const { envelope, log, compactionMetric } = require('./fixtures.cjs');
const { closeEditor } = require('./editor-lifecycle.cjs');
const { testWorkspaceHistory } = require('./workspace-history.cjs');

function versionAtLeast(value, minimum) {
    const actual = value.split('.').map(Number); const required = minimum.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (actual[i] !== required[i]) return actual[i] > required[i];
    return true;
}
async function freePort() {
    const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function checkStatusChoiceLayout(hover) {
    const choices = hover.getByRole('link');
    assert.equal(await choices.first().locator('img').getAttribute('alt'), 'Hide measurements in status bar', 'None is the first choice.');
    const card = await hover.locator('img').first().boundingBox();
    const buttons = await Promise.all((await choices.locator('img').all()).map(image => image.boundingBox()));
    assert.equal(buttons.length, 3);
    assert.ok(buttons.every(button => Math.abs(button.y - buttons[0].y) < 1), 'All choices stay on one row.');
    assert.ok(Math.abs(buttons[0].x - card.x) < 1 && Math.abs(buttons[2].x + buttons[2].width - card.x - card.width) < 1, 'The choices fill the popup width.');
    assert.ok(buttons.reduce((sum, button) => sum + button.width, 0) <= 640.1, 'The row has a maximum width.');
}
async function main() {
    const directory = await mkdtemp(join(tmpdir(), 'agent-usage-meter-editor-'));
    const profile = join(directory, 'profile'); const workspace = join(directory, 'workspace');
    await mkdir(join(profile, 'User'), { recursive: true }); await mkdir(workspace);
    const port = await freePort(); let cursorPort = await freePort(); while (cursorPort === port) cursorPort = await freePort(); let claudePort = await freePort(); while ([port, cursorPort].includes(claudePort)) claudePort = await freePort(); const debugPort = await freePort();
    await writeFile(join(profile, 'User', 'settings.json'), JSON.stringify({
        'telemetry.telemetryLevel': 'off', 'window.dialogStyle': 'custom', 'update.mode': 'none', 'extensions.autoUpdate': false,
        'extensions.autoCheckUpdates': false, 'chat.mcp.discovery.enabled': false, 'chat.disableAIFeatures': true,
        'agent-usage-meter.showStatusBarOnStartup': true, 'agent-usage-meter.port': port, 'agent-usage-meter.claudePort': claudePort, 'agent-usage-meter.cursorPort': cursorPort,
    }));
    // Register only synthetic settings: no real assistant extension or account is loaded.
    const fixture = join(directory, 'extensions', 'synthetic.assistant-settings'); await mkdir(fixture, { recursive: true });
    const properties = Object.fromEntries(['enabled', 'exporterType', 'outfile', 'captureContent', 'captureIdentity'].map(field =>
        ['github.copilot.chat.otel.' + field, { type: ['enabled', 'captureContent', 'captureIdentity'].includes(field) ? 'boolean' : 'string', default: ['enabled', 'captureContent', 'captureIdentity'].includes(field) ? false : '' }]));
    await writeFile(join(fixture, 'package.json'), JSON.stringify({ name: 'assistant-settings', publisher: 'synthetic', version: '0.0.0', engines: { vscode: '*' }, contributes: { configuration: { properties } } }));
    const config = join(directory, 'config.toml');
    const original = '# synthetic configuration\nmodel = "synthetic-model"\n'; await writeFile(config, original);
    const executable = process.env.VSCODE_EXECUTABLE || 'code';
    const marketplaceVersion = process.env.AGENT_USAGE_METER_TEST_MARKETPLACE_VERSION;
    let extensionPath = process.env.AGENT_USAGE_METER_TEST_EXTENSION || resolve(__dirname, '..');
    if (marketplaceVersion) {
        assert.match(marketplaceVersion, /^(latest|\d+\.\d+\.\d+)$/, 'Choose latest or a stable Marketplace release version.');
        assert.ok(!process.env.AGENT_USAGE_METER_TEST_EXTENSION, 'Marketplace checks must not load a development extension.');
        const target = 'vadikus.agent-usage-meter' + (marketplaceVersion === 'latest' ? '' : '@' + marketplaceVersion);
        const installed = spawnSync(executable, ['--user-data-dir', profile, '--extensions-dir', join(directory, 'extensions'),
            '--password-store=basic', '--use-inmemory-secretstorage', '--install-extension', target, '--force', '--disable-telemetry'],
        { encoding: 'utf8', timeout: 180000, maxBuffer: 1024 * 1024, env: { ...process.env, OTEL_SDK_DISABLED: 'true', OTEL_PROPAGATORS: 'none' } });
        assert.equal(installed.status, 0, 'Marketplace installation failed: ' + (installed.error?.message || installed.stderr || installed.stdout));
        const candidates = (await readdir(join(directory, 'extensions'), { withFileTypes: true }))
            .filter(entry => entry.isDirectory() && entry.name.startsWith('vadikus.agent-usage-meter-'));
        assert.equal(candidates.length, 1, 'Exactly one Marketplace release must be installed.');
        extensionPath = join(directory, 'extensions', candidates[0].name);
    }
    const manifest = JSON.parse(await readFile(join(extensionPath, 'package.json'), 'utf8'));
    assert.equal(manifest.publisher, 'vadikus'); assert.equal(manifest.name, 'agent-usage-meter');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    if (marketplaceVersion) {
        if (marketplaceVersion !== 'latest') assert.equal(manifest.version, marketplaceVersion);
        console.log('Installed Marketplace extension: vadikus.agent-usage-meter@' + manifest.version);
    }
    assert.ok(versionAtLeast(manifest.version, '0.1.2'), 'This integration suite requires extension version 0.1.2 or later.');
    const version013OrLater = versionAtLeast(manifest.version, '0.1.3');
    console.log('Testing installed release contract: ' + manifest.version + (version013OrLater ? ' (target controls and configuration-edit resume)' : ' (baseline targets and unchanged-configuration resume)'));
    const child = spawn(executable, ['--no-sandbox', '--disable-gpu', process.env.DISPLAY ? '--ozone-platform=x11' : '--ozone-platform=headless',
        // Keep synthetic backups in memory and never unlock the user's keyring.
        '--password-store=basic', '--use-inmemory-secretstorage', '--disable-extension=vscode.github-authentication', '--disable-extension=vscode.microsoft-authentication',
        '--user-data-dir', profile, '--extensions-dir', join(directory, 'extensions'),
        ...(marketplaceVersion ? [] : ['--extensionDevelopmentPath=' + extensionPath]),
        '--remote-debugging-port=' + debugPort, '--remote-debugging-address=127.0.0.1',
        '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates', '--wait', workspace],
        { stdio: 'ignore', env: { ...process.env, OTEL_SDK_DISABLED: 'true', OTEL_PROPAGATORS: 'none', CODEX_HOME: directory } });
    let browser; let passed = false;
    try {
        for (let i = 0; i < 300; i++) {
            if (child.exitCode !== null) { throw new Error('Isolated VS Code exited before the test connected.'); }
            try { if ((await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok) { break; } } catch { /* Wait for this isolated editor only. */ }
            if (i === 299) { throw new Error('Isolated VS Code debugging endpoint did not start.'); } await delay(100);
        }
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
        let page;
        for (let i = 0; i < 300; i++) {
            page = browser.contexts()[0]?.pages()[0];
            if (page) break;
            if (child.exitCode !== null) throw new Error('Isolated VS Code exited before opening its window.');
            await delay(100);
        }
        if (!page) throw new Error('The isolated editor window did not open.');
        await page.setViewportSize({ width: 1440, height: 1100 }); await page.locator('.monaco-workbench').waitFor({ timeout: 30000 });
        if (Object.hasOwn(manifest.contributes.configuration.properties, 'agent-usage-meter.showStatusBarOnStartup')) {
            const startupStatus = page.locator('.statusbar-item').filter({ hasText: /Agent Usage Meter|AUM/ }).first();
            await startupStatus.filter({ hasText: /AUM/ }).waitFor({ state: 'visible', timeout: 30000 });
            assert.ok(!(await startupStatus.innerText()).includes('tokens'));
            for (const frame of page.frames()) assert.equal(await frame.locator('#receiver-toggle').count(), 0, 'Startup does not open the dashboard.');
            await startupStatus.click();
            const startupHover = page.locator('.monaco-hover img[alt*="Local monitoring stopped"]');
            await startupHover.waitFor({ state: 'visible' });
            let clickedDashboard;
            for (let i = 0; i < 300; i++) {
                for (const frame of page.frames()) if (await frame.locator('#receiver-toggle').count()) { clickedDashboard = frame; break; }
                if (clickedDashboard) break;
                await delay(100);
            }
            assert.ok(clickedDashboard && await clickedDashboard.locator('#receiver-toggle').isVisible(), 'The status click opens the dashboard together with its popup.');
            const popup = page.locator('.monaco-hover').filter({ has: page.locator('img[alt*="Local monitoring stopped"]') });
            await checkStatusChoiceLayout(popup);
            await popup.getByRole('link', { name: 'Hide measurements in status bar', exact: true }).click();
            assert.equal((await startupStatus.innerText()).trim(), 'AUM');
            await page.mouse.move(0, 0); await startupStatus.click();
            await startupHover.waitFor({ state: 'visible' });
            await popup.getByRole('link', { name: 'Show Cost in status bar', exact: true }).click();
            await startupStatus.filter({ hasText: 'Cost unavailable' }).waitFor();
            await page.mouse.move(0, 0); await startupStatus.click(); await startupHover.waitFor();
            await popup.getByRole('link', { name: 'Show Tokens in status bar', exact: true }).click();
            await page.keyboard.press('Escape'); await page.mouse.move(0, 0);
        }
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+P' : 'Control+Shift+P');
        const input = page.locator('.quick-input-widget input').first();
        const command = page.locator('.quick-input-list .monaco-list-row').filter({ hasText: 'Agent Usage Meter: Open Dashboard' }).first();
        // A fresh profile can finish registering extension commands after the palette opens.
        for (let i = 0; i < 100; i++) {
            await input.fill('>'); await input.fill('>Agent Usage Meter: Open Dashboard');
            await delay(200);
            if (await command.count()) { break; }
        }
        await command.click({ timeout: 10000 });
        let dashboard;
        for (let i = 0; i < 300; i++) {
            for (const frame of page.frames()) { if (await frame.locator('#receiver-toggle').count()) { dashboard = frame; break; } }
            if (dashboard) { break; } await delay(100);
        }
        if (!dashboard) { await page.screenshot({ path: join(directory, 'editor-failure.png') }); }
        assert.ok(dashboard, 'The actual dashboard webview opened.');
        if (process.argv.includes('--status-only')) {
            console.log('PASS: clicking startup status opens the dashboard and popup; None, Cost and Tokens remain selectable without collection.');
            passed = true; return;
        }
        await dashboard.waitForFunction(() => document.getElementById('setup-restore').disabled, undefined, { timeout: 15000 });
        await dashboard.evaluate(() => {
            window.syntheticUiState = { busyVersion: 0 };
            window.addEventListener('message', event => {
                if (event.origin !== window.location.origin || event.data?.type !== 'state') return;
                window.syntheticUiState = { busyVersion: window.syntheticUiState.busyVersion + (event.data.busy ? 1 : 0), busy: event.data.busy, tab: event.data.setupTab };
            });
        });
        const clickAndSettle = async locator => {
            const before = await dashboard.evaluate(() => window.syntheticUiState.busyVersion);
            await locator.click();
            await dashboard.waitForFunction(before => window.syntheticUiState.busyVersion > before && !window.syntheticUiState.busy, before);
        };
        const openProvider = async selected => {
            if (!await dashboard.locator('#agent-setup-panel').isVisible()) await clickAndSettle(dashboard.locator('nav [data-action=setup]'));
            await dashboard.locator('#agent-setup-panel').waitFor({ state: 'visible' });
            await clickAndSettle(dashboard.locator('#provider-tab-' + selected));
            await dashboard.locator(selected === 'codex' ? '#setup-panel' : selected === 'claude' ? '#claude-panel' : selected === 'cursor' ? '#cursor-panel' : '#assistant-panel').waitFor({ state: 'visible' });
        };
        const showDashboard = async () => {
            if (await dashboard.locator('#agent-setup-panel').isVisible()) await clickAndSettle(dashboard.locator('[data-action=setup-close]'));
            await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        };
        await dashboard.locator('.header-actions [data-action=settings]').click();
        await dashboard.locator('#settings-panel').waitFor({ state: 'visible' });
        await dashboard.locator('#setting-theme').selectOption('light');
        await dashboard.locator('#setting-theme').press('Escape');
        const discard = page.locator('.monaco-dialog-box').filter({ hasText: 'Discard unsaved changes?' });
        await discard.getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal(await dashboard.locator('#settings-panel').isVisible(), true);
        assert.equal(await dashboard.locator('#setting-theme').inputValue(), 'light');
        await dashboard.locator('#about-toggle').click();
        await discard.getByRole('button', { name: 'Discard changes', exact: true }).click();
        await dashboard.locator('#about-panel').waitFor({ state: 'visible' });
        assert.equal(await dashboard.locator('#settings-panel').isVisible(), false);
        assert.equal(await dashboard.locator('#dashboard-content').isVisible(), false);
        await dashboard.locator('#about-close').press('Escape');
        await dashboard.locator('#dashboard-content').waitFor({ state: 'visible' });
        await dashboard.locator('[aria-controls=targets-help]').focus();
        await dashboard.locator('[aria-controls=targets-help]').press('Tab');
        await dashboard.locator('#targets-help [data-target-focus]').press('Enter');
        await dashboard.locator('#setup-panel').waitFor({ state: 'visible' });
        if (versionAtLeast(manifest.version, '0.1.6')) {
            const consentEmphasis = await dashboard.locator('#codex-hook-consent strong').evaluate(node => {
                const inline = getComputedStyle(node); const paragraph = getComputedStyle(node.parentElement);
                return { inline: [inline.fontSize, inline.fontFamily, inline.lineHeight], paragraph: [paragraph.fontSize, paragraph.fontFamily, paragraph.lineHeight], weight: Number(inline.fontWeight) };
            });
            assert.deepEqual(consentEmphasis.inline, consentEmphasis.paragraph, 'The packaged option label keeps the surrounding paragraph font.');
            assert.ok(consentEmphasis.weight >= 600, 'The packaged option label remains bold.');
        }
        await dashboard.waitForFunction(() => document.activeElement?.matches('[name=observation][value=files]'));
        assert.equal(await dashboard.locator('[name=observation][value=files]').isChecked(), false, 'A help link opens setup without enabling observation.');
        await dashboard.locator('[data-action=setup-close]').press('Escape');
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await dashboard.locator('.header-actions [data-action=settings]').click();
        await dashboard.locator('#settings-panel').waitFor({ state: 'visible' });
        assert.equal(await dashboard.locator('#setting-theme').inputValue(), 'system');
        if (await dashboard.locator('#event-limit-range').count()) {
            const eventLimit = dashboard.locator('#setting-maxEvents');
            const beforeInvalid = await readFile(join(profile, 'User', 'settings.json'), 'utf8');
            await eventLimit.fill('20001');
            await dashboard.locator('[data-action=settings-apply]').click();
            assert.equal(await dashboard.locator('#settings-panel').isVisible(), true);
            assert.equal(await eventLimit.getAttribute('aria-invalid'), 'true');
            assert.equal(await eventLimit.evaluate(node => node === document.activeElement), true);
            assert.equal(await readFile(join(profile, 'User', 'settings.json'), 'utf8'), beforeInvalid, 'Invalid event limits do not change editor settings.');
            await eventLimit.fill('5000');
        }
        if (await dashboard.locator('#setting-showStatusBarOnStartup').count()) {
            assert.equal(await dashboard.locator('#setting-showStatusBarOnStartup').isChecked(), true);
            await dashboard.locator('#setting-showStatusBarOnStartup').uncheck();
        }
        await dashboard.locator('#setting-retentionDays').selectOption('7');
        await dashboard.locator('#setting-timeFormat').selectOption('24h');
        await dashboard.locator('#setting-exportFormat').selectOption('sqlite');
        await dashboard.locator('[data-action=settings-apply]').click();
        await dashboard.locator('#settings-panel').waitFor({ state: 'hidden', timeout: 10000 }).catch(async error => { throw new Error(error.message + '\nSettings error: ' + await dashboard.locator('#error').innerText()); });
        assert.equal(JSON.parse(await readFile(join(profile, 'User', 'settings.json'), 'utf8'))['agent-usage-meter.retentionDays'], 7);
        if (Object.hasOwn(manifest.contributes.configuration.properties, 'agent-usage-meter.showStatusBarOnStartup')) {
            assert.equal(JSON.parse(await readFile(join(profile, 'User', 'settings.json'), 'utf8'))['agent-usage-meter.showStatusBarOnStartup'], false);
        }
        assert.equal(JSON.parse(await readFile(join(profile, 'User', 'settings.json'), 'utf8'))['agent-usage-meter.timeFormat'], '24h');
        const storage = join(profile, 'User', 'workspaceStorage');
        const historyRelative = (await readdir(storage, { recursive: true })).find(name => name.endsWith(join('history', 'history.sqlite')));
        assert.ok(historyRelative, 'The installed distribution opens its bundled SQLite worker and WASM.');
        const historyPath = join(storage, historyRelative);
        assert.equal((await readFile(historyPath)).subarray(0, 16).toString(), 'SQLite format 3\0');
        if (process.argv.includes('--history-only')) {
            await testWorkspaceHistory({ page, executable, profile, workspace, directory, port, historyPath });
            passed = true; return;
        }
        const unappliedClaude = join(directory, 'unapplied-claude', 'settings.json');
        await openProvider('claude');
        await dashboard.locator('#claude-config-path').fill(unappliedClaude);
        await clickAndSettle(dashboard.locator('#receiver-toggle'));
        assert.equal(await dashboard.locator('#receiver-label').innerText(), 'Start collection');
        assert.equal(await dashboard.locator('#provider-status-claude').innerText(), 'Stopped');
        assert.equal(await dashboard.locator('#claude-config-path').inputValue(), unappliedClaude);
        assert.equal(await page.locator('.monaco-dialog-box').count(), 0);
        await assert.rejects(readFile(unappliedClaude), { code: 'ENOENT' });
        // Discard only this fictional draft before configuring the synthetic Codex provider.
        await dashboard.locator('#provider-tab-codex').click();
        const discardClaude = page.locator('.monaco-dialog-box').filter({ hasText: 'Discard unsaved changes?' });
        await discardClaude.getByRole('button', { name: 'Discard changes', exact: true }).click();
        await openProvider('codex');
        await dashboard.locator('#config-path').fill(config);
        await dashboard.locator('[name=observation][value=files]').evaluate(input => input.click());
        await dashboard.locator('#file-names').evaluate(input => input.click());
        await dashboard.locator('#domain-names').evaluate(input => input.click());
        assert.equal(await dashboard.locator('#setup-panel .provider-actions button.primary').count(), 1, 'Initial setup presents only Apply and start.');
        assert.equal(await dashboard.locator('#setup-panel .setup-or').count(), 0);
        await dashboard.locator('#setup-apply').click();
        await dashboard.locator('#notice').filter({ hasText: 'Configuration applied' }).waitFor({ state: 'visible', timeout: 10000 });
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        const applied = await readFile(config, 'utf8'); const token = applied.match(/Bearer ([a-f0-9]{64})/)?.[1];
        assert.ok(token, 'The local receiver credential was written only to the synthetic config.');
        await dashboard.locator('#receiver-toggle').click();
        await dashboard.locator('#receiver-label').filter({ hasText: 'Start collection' }).waitFor({ state: 'visible' });
        if (version013OrLater) {
            const changedModel = applied.replace('model = "synthetic-model"', 'model = "synthetic-other"');
            assert.notEqual(changedModel, applied);
            await writeFile(config, changedModel);
            await dashboard.locator('#receiver-toggle').click();
            await dashboard.locator('#receiver-label').filter({ hasText: 'Stop collection' }).waitFor({ state: 'visible' });
            assert.equal(await readFile(config, 'utf8'), changedModel, 'Resuming collection preserves unrelated model edits.');
            if (versionAtLeast(manifest.version, '0.1.5')) {
                await openProvider('codex');
                assert.equal(await dashboard.locator('#setup-restore').isEnabled(), true, 'Unrelated edits must not disable restoration.');
                assert.equal(await dashboard.locator('#hook-toggle').isEnabled(), true, 'Unrelated edits must not disable hook controls.');
                await showDashboard();
            }
            await writeFile(config, applied);
        } else {
            await dashboard.locator('#receiver-toggle').click();
            await dashboard.locator('#receiver-label').filter({ hasText: 'Stop collection' }).waitFor({ state: 'visible' });
            assert.equal(await readFile(config, 'utf8'), applied, 'Resuming a published release preserves its applied configuration.');
        }

        assert.equal(JSON.parse(await readFile(join(directory, 'hooks.json'), 'utf8')).hooks.PostToolUse.length, 1);
        assert.equal((await fetch(`http://127.0.0.1:${port}/v1/logs`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(envelope([log('codex.tool_result', { tool_name: 'synthetic_read', success: true })])) })).status, 200);
        await dashboard.locator('#calls').filter({ hasText: '1' }).waitFor({ state: 'attached' });
        await dashboard.locator('#chart .calls-bar').waitFor({ state: 'attached' });
        const metricNow = Date.now(), metricStart = metricNow - 1000;
        for (const [value, time] of [[10, metricNow], [11, metricNow + 1]]) assert.equal((await fetch('http://127.0.0.1:' + port + '/v1/metrics', { method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(compactionMetric(value, time, { start: metricStart })) })).status, 200);
        await dashboard.waitForFunction(() => document.getElementById('compaction-total').textContent === '1');

        assert.equal(await dashboard.locator('.metrics article').count(), 6);
        assert.equal(await dashboard.locator('#live').getAttribute('data-running'), 'true');
        const hookCommand = JSON.parse(await readFile(join(directory, 'hooks.json'), 'utf8')).hooks.PostToolUse[0].hooks[0].command;
        const helperConfig = hookCommand.match(/--config ['"]([^'"]+)['"]/)?.[1];
        assert.ok(helperConfig, 'The hook command uses the generated receiver configuration.');
        const helper = join(dirname(helperConfig), 'codex-hook.cjs');
        assert.ok(hookCommand.includes(helper), 'The hook points to stable extension storage.');
        assert.ok(!hookCommand.includes(extensionPath), 'The hook does not point into a versioned extension directory.');
        const metadata = spawnSync(process.execPath, [helper, '--config', helperConfig], {
            input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_use_id: 'synthetic-target', session_id: 'synthetic',
                cwd: workspace, tool_input: { path: join(workspace, 'docs', 'guide.md'), paths: [join(directory, 'outside-workspace.ts'), join(directory, '.ssh', 'id_ed25519')], url: 'https://docs.example.test/private?token=SYNTHETIC_SECRET' } }),
            encoding: 'utf8', timeout: 5000, env: { ...process.env, OTEL_SDK_DISABLED: 'true', OTEL_PROPAGATORS: 'none' },
        });
        assert.equal(metadata.status, 0); assert.equal(metadata.stdout, ''); assert.equal(metadata.stderr, '');
        if (version013OrLater) {
            await dashboard.locator('#targets .path-label').first().waitFor({ state: 'attached' });
            const displayedPath = path => path.replace(/\\/g, '/');
            const retainedPaths = await dashboard.locator('#targets .path-label').evaluateAll(nodes => nodes.map(node => node.dataset.path));
            assert.ok(retainedPaths.includes(displayedPath(join(workspace, 'docs', 'guide.md'))));
            assert.ok(retainedPaths.includes(displayedPath(join(directory, 'outside-workspace.ts'))));
            assert.equal(await dashboard.locator('#targets tr.caution .path-label').getAttribute('data-path'), displayedPath(join(directory, '.ssh', 'id_ed25519')));
            assert.equal(await dashboard.locator('#targets tr.caution [data-target-action=target-copy]').isEnabled(), true);
            assert.equal(await dashboard.locator('#targets tr.caution [data-target-action=target-reveal]').getAttribute('title'), displayedPath(join(directory, '.ssh')));
        } else {
            await dashboard.locator('#targets').filter({ hasText: 'docs/guide.md' }).waitFor({ state: 'attached' });
            const targets = await dashboard.locator('#targets').innerText();
            assert.ok(targets.includes(join(workspace, 'docs', 'guide.md')));
            assert.ok(targets.includes(join(directory, 'outside-workspace.ts')));
            assert.ok((await dashboard.locator('#targets tr.caution').innerText()).includes(join(directory, '.ssh', 'id_ed25519')));
        }
        assert.equal(await dashboard.locator('#warnings').innerText(), '1');
        await dashboard.locator('#domains').filter({ hasText: 'docs.example.test' }).waitFor({ state: 'attached' });
        assert.equal(await dashboard.locator('#recent').innerText().then(text => text.includes('SYNTHETIC_SECRET')), false);
        {
            const revision = await dashboard.locator('#setup-panel').getAttribute('data-revision');
            await dashboard.locator('nav [data-action=setup]').click();
            await dashboard.waitForFunction(previous => document.getElementById('setup-panel').dataset.revision !== previous, revision);
        }
        await dashboard.locator('#setup-apply-label').filter({ hasText: 'Stop collection' }).waitFor({ state: 'attached' });
        assert.equal(await dashboard.locator('[name=observation][value=files]').isChecked(), true);
        await dashboard.locator('[name=observation][value=usage]').evaluate(input => input.click());
        assert.equal(await dashboard.locator('#setup-apply-label').innerText(), 'Apply changes');
        {
            const revision = await dashboard.locator('#setup-panel').getAttribute('data-revision');
            await dashboard.locator('#setup-apply').click();
            await dashboard.waitForFunction(previous => document.getElementById('setup-panel').dataset.revision !== previous, revision);
        }
        await dashboard.locator('#setup-status-notice #notice').filter({ hasText: 'Configuration applied' }).waitFor({ state: 'visible' });
        assert.equal(await dashboard.locator('#agent-setup-panel').isVisible(), true, 'Updating a running provider keeps setup open.');
        await dashboard.locator('[data-action=setup-close]').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await assert.rejects(readFile(join(directory, 'hooks.json')), { code: 'ENOENT' });
        assert.equal((await readFile(config, 'utf8')).match(/Bearer ([a-f0-9]{64})/)?.[1], token, 'Configuration updates preserve the credential.');
        const localOptions = JSON.parse(await readFile(helperConfig, 'utf8'));
        assert.equal(localOptions.fileNames, false); assert.equal(localOptions.domains, false);
        assert.equal(await dashboard.locator('#targets').innerText().then(text => text.includes('docs/guide.md')), false);
        assert.equal(await dashboard.locator('#domains tr').count(), 0);
        await dashboard.locator('#receiver-toggle').click();
        await dashboard.locator('#receiver-label').filter({ hasText: 'Start collection' }).waitFor({ state: 'attached' });
        await openProvider('claude');
        await dashboard.locator('#claude-config-path').fill(unappliedClaude);
        await clickAndSettle(dashboard.locator('#receiver-toggle'));
        assert.equal(await dashboard.locator('#provider-status-codex').innerText(), 'Collecting');
        assert.equal(await dashboard.locator('#provider-status-claude').innerText(), 'Stopped');
        assert.equal(await dashboard.locator('#claude-panel').isVisible(), true);
        assert.equal(await page.locator('.monaco-dialog-box').count(), 0);
        await assert.rejects(readFile(unappliedClaude), { code: 'ENOENT' });
        await clickAndSettle(dashboard.locator('#receiver-toggle'));
        await dashboard.locator('#provider-tab-codex').click();
        await discardClaude.getByRole('button', { name: 'Discard changes', exact: true }).click();
        await openProvider('codex');
        await dashboard.locator('#hook-toggle').click();
        await dashboard.locator('#hook-badge').filter({ hasText: /^Configured$/ }).waitFor({ state: 'visible' });
        assert.match(await dashboard.locator('#hook-status').innerText(), /If target observations are missing/);
        {
            const beforeApproval = await readFile(config, 'utf8');
            const approval = '\n[hooks.state."synthetic:post_tool_use:0:0"]\ntrusted_hash = "sha256:' + 'a'.repeat(64) + '"\n';
            await writeFile(config, beforeApproval + approval);
            await clickAndSettle(dashboard.locator('[data-action=setup-close]')); await openProvider('codex');
            assert.equal(await dashboard.locator('#setup-apply').isEnabled(), true, 'Codex approval must not block collection.');
            assert.equal(await dashboard.locator('#setup-restore').isEnabled(), true, 'Codex approval must not block restoration.');
            await clickAndSettle(dashboard.locator('#setup-apply'));
            assert.equal(await dashboard.locator('#setup-apply-label').innerText(), 'Stop collection');
            await clickAndSettle(dashboard.locator('#setup-apply'));
            assert.equal(await dashboard.locator('#setup-apply-label').innerText(), 'Start collection');
            assert.equal(await readFile(config, 'utf8'), beforeApproval + approval, 'Collection controls leave agent configuration untouched.');
            await writeFile(config, beforeApproval);
        }
        await dashboard.locator('[data-action=check-hook]').click();
        const hookResult = page.locator('.monaco-dialog-box').filter({ hasText: 'Hook files: Configured.' });
        await hookResult.waitFor({ state: 'visible' });
        assert.match(await hookResult.innerText(), /If target observations are missing/);
        assert.ok((await hookResult.innerText()).includes('/hooks'));
        assert.ok(!(await hookResult.innerText()).includes(';'));
        const bounds = await hookResult.boundingBox(); const viewport = page.viewportSize();
        assert.ok(Math.abs(bounds.x + bounds.width / 2 - viewport.width / 2) < 10, 'Hook-check feedback is centered.');
        await hookResult.getByRole('button', { name: 'OK', exact: true }).click();
        await hookResult.waitFor({ state: 'hidden' });
        assert.equal(await dashboard.locator('#agent-setup-panel').isVisible(), true);
        assert.equal(JSON.parse(await readFile(join(directory, 'hooks.json'), 'utf8')).hooks.PostToolUse.length, 1);
        assert.equal(await dashboard.locator('#receiver-label').innerText(), 'Start collection', 'Installing a hook preserves paused collection.');
        await dashboard.locator('#hook-toggle').click();
        await dashboard.locator('#hook-badge').filter({ hasText: /^Not configured$/ }).waitFor({ state: 'visible' });
        await assert.rejects(readFile(join(directory, 'hooks.json')), { code: 'ENOENT' });
        assert.equal(await dashboard.locator('#receiver-label').innerText(), 'Start collection', 'Removing a hook preserves paused collection.');
        await dashboard.locator('[data-action=setup-close]').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        assert.equal((await readFile(config, 'utf8')).match(/Bearer ([a-f0-9]{64})/)?.[1], token);
        await dashboard.locator('#receiver-toggle').click();
        await dashboard.locator('#receiver-label').filter({ hasText: 'Stop collection' }).waitFor({ state: 'attached' });
        await openProvider('codex');
        await dashboard.locator('#setup-restore').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await dashboard.locator('#notice').filter({ hasText: 'Previous configuration restored' }).waitFor({ state: 'attached' });
        assert.equal(await readFile(config, 'utf8'), original);
        await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/logs`, { method: 'POST', redirect: 'error', body: '{}' }));
        assert.equal(await dashboard.locator('#setup-restore').isEnabled(), false);
        await showDashboard(); await dashboard.locator('#source').selectOption('copilot');
        await openProvider('copilot');
        await dashboard.locator('#assistant-panel').waitFor({ state: 'visible' });
        await dashboard.locator('#assistant-mode').selectOption('editor');
        await dashboard.locator('#assistant-apply').click();
        await dashboard.locator('#notice').filter({ hasText: 'Configuration applied' }).waitFor({ state: 'visible' });
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        const settingsPath = join(profile, 'User', 'settings.json');
        const assistantSettings = JSON.parse(await readFile(settingsPath, 'utf8'));
        const exportPath = assistantSettings['github.copilot.chat.otel.outfile'];
        assert.ok(exportPath); assert.equal(assistantSettings['github.copilot.chat.otel.captureContent'], false);
        assert.equal(assistantSettings['github.copilot.chat.otel.captureIdentity'], false);
        assert.equal(assistantSettings['telemetry.telemetryLevel'], 'off');
        const event = (operation, id, attributes = {}) => ({ _spanContext: { traceId: '1'.repeat(32), spanId: id.repeat(16) },
            startTime: Date.now() - 10, endTime: Date.now(), status: { code: 1 },
            attributes: { 'gen_ai.operation.name': operation, 'gen_ai.conversation.id': 'synthetic-session', ...attributes } });
        const exported = [event('invoke_agent', '1', { 'gen_ai.usage.input_tokens': 10000 }),
            event('chat', '2', { 'gen_ai.request.model': 'synthetic-model', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 20, 'gen_ai.usage.reasoning.output_tokens': 8, 'copilot_chat.time_to_first_token': 5, 'gen_ai.usage.cache_read.input_tokens': 60, 'gen_ai.usage.cache_creation.input_tokens': 10 }),
            event('execute_tool', '3', { 'gen_ai.tool.name': 'synthetic_assistant_tool' })];
        await appendFile(exportPath, exported.map(item => JSON.stringify(item) + '\n').join(''));
        await dashboard.locator('#tools').filter({ hasText: 'synthetic_assistant_tool' }).waitFor({ state: 'attached' });
        await dashboard.waitForFunction(() => document.getElementById('cache-ratio').textContent === '60%');
        assert.equal(await dashboard.locator('#reasoning-total').innerText(), '8');
        assert.match(await dashboard.locator('#latency-diagnostics').innerText(), /Time to first token.*5 ms/s);
        const sdkNow = Date.now(), sdkStart = sdkNow - 1000;
        await appendFile(exportPath, [compactionMetric(5, sdkNow, { sdk: true, start: sdkStart, attrs: { outcome: 'applied' } }), compactionMetric(6, sdkNow + 1, { sdk: true, start: sdkStart, attrs: { outcome: 'applied' } })].map(item => JSON.stringify(item) + '\n').join(''));
        await dashboard.waitForFunction(() => document.getElementById('compaction-total').textContent === '1');

        assert.equal(await dashboard.locator('#calls').innerText(), '1'); assert.equal(await dashboard.locator('#tokens').innerText(), '120');
        assert.equal(await dashboard.locator('#sessions').innerText(), '1'); assert.equal(await dashboard.locator('#warnings').innerText(), '—');
        await dashboard.locator('#traces summary').first().click(); await dashboard.locator('.span-row').first().waitFor({ state: 'attached' });
        assert.equal(await dashboard.locator('.span-row').count(), 3);
        // Enable both integrations in this same disposable editor window.
        await openProvider('codex');
        await dashboard.locator('#setup-panel').waitFor();
        const applyCodingAgent = async () => {
            await dashboard.locator('#setup-apply-label').filter({ hasText: 'Apply and start' }).waitFor({ state: 'attached' });
            await dashboard.locator('#setup-apply').click();
            await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        };
        await applyCodingAgent();
        await showDashboard(); await dashboard.locator('#source').selectOption('all');
        assert.equal(await dashboard.locator('#calls').innerText(), '2');
        assert.equal(await dashboard.locator('#split-calls .codex strong').innerText(), '1');
        assert.equal(await dashboard.locator('#split-calls .copilot strong').innerText(), '1');
        const sendTool = async name => fetch('http://127.0.0.1:' + port + '/v1/logs', { method: 'POST', redirect: 'error',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify(envelope([log('codex.tool_result', { tool_name: name, success: true, duration_ms: 40 })])) });
        assert.equal((await sendTool('synthetic_second_tool')).status, 200);
        await dashboard.locator('#calls').filter({ hasText: '3' }).waitFor({ state: 'attached' });
        await openProvider('codex');
        await dashboard.locator('#setup-apply').click();
        await dashboard.locator('#provider-status-codex').filter({ hasText: 'Paused' }).waitFor({ state: 'attached' });
        assert.match(await dashboard.locator('#provider-status-copilot').innerText(), /Collecting/);
        await assert.rejects(sendTool('synthetic_stopped_tool'));
        await appendFile(exportPath, JSON.stringify(event('execute_tool', '6')) + '\n');
        await dashboard.locator('#calls').filter({ hasText: '4' }).waitFor({ state: 'attached' });
        await openProvider('codex');
        const savedCodingConfig = await readFile(config, 'utf8');
        await dashboard.locator('#setup-apply-label').filter({ hasText: 'Start collection' }).waitFor({ state: 'attached' });
        await dashboard.locator('#setup-apply').click();
        await dashboard.locator('#setup-apply-label').filter({ hasText: 'Stop collection' }).waitFor({ state: 'attached' });
        assert.equal(await readFile(config, 'utf8'), savedCodingConfig, 'Starting an unchanged integration does not rewrite its configuration.');
        assert.match(await dashboard.locator('#provider-status-copilot').innerText(), /Collecting/);
        await dashboard.locator('#setup-apply').click();
        await dashboard.locator('#provider-status-codex').filter({ hasText: 'Paused' }).waitFor({ state: 'attached' });
        await dashboard.locator('#setup-restore').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await dashboard.locator('#notice').filter({ hasText: 'Previous configuration restored' }).waitFor({ state: 'attached' });
        assert.equal(await readFile(config, 'utf8'), original);
        assert.match(await dashboard.locator('#provider-status-copilot').innerText(), /Collecting/);
        await openProvider('copilot');
        await showDashboard(); await dashboard.locator('#source').selectOption('copilot');
        assert.equal(await dashboard.locator('#calls').innerText(), '2');
        await dashboard.locator('#receiver-toggle').click();
        await dashboard.locator('#receiver-label').filter({ hasText: 'Start collection' }).waitFor({ state: 'attached' });
        await appendFile(exportPath, JSON.stringify(event('execute_tool', '4')) + '\n'); await delay(1000);
        assert.equal(await dashboard.locator('#calls').innerText(), '2');
        await dashboard.locator('#receiver-toggle').click();
        await dashboard.locator('#receiver-label').filter({ hasText: 'Stop collection' }).waitFor({ state: 'attached' });
        await appendFile(exportPath, JSON.stringify(event('execute_tool', '5')) + '\n');
        await dashboard.locator('#calls').filter({ hasText: '3' }).waitFor({ state: 'attached' });
        await openProvider('codex'); await applyCodingAgent();
        await openProvider('copilot');
        await openProvider('copilot');
        await dashboard.locator('#assistant-restore').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await dashboard.locator('#notice').filter({ hasText: 'Previous assistant settings restored' }).waitFor({ state: 'attached' });
        assert.match(await dashboard.locator('#provider-status-codex').innerText(), /Collecting/);
        assert.equal((await sendTool('synthetic_third_tool')).status, 200);
        await showDashboard(); await dashboard.locator('#source').selectOption('codex');
        await dashboard.locator('#calls').filter({ hasText: '3' }).waitFor({ state: 'attached' });
        await openProvider('codex');
        await dashboard.locator('#setup-restore').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await dashboard.locator('#notice').filter({ hasText: 'Previous configuration restored' }).waitFor({ state: 'attached' });
        assert.equal(await readFile(config, 'utf8'), original);
        const restoredSettings = JSON.parse(await readFile(settingsPath, 'utf8'));
        assert.equal(Object.keys(restoredSettings).some(key => key.startsWith('github.copilot.chat.otel.')), false);
        assert.equal(restoredSettings['telemetry.telemetryLevel'], 'off');
        await delay(1800);
        assert.ok((await readFile(historyPath)).includes(Buffer.from('synthetic_third_tool')), 'Collected metadata reaches the workspace database.');
        assert.ok(!(await readFile(historyPath)).includes(Buffer.from('docs/guide.md')), 'Opting out also removes saved optional names.');
        // Configure the third provider alongside the other two, using only synthetic user files.
        const claudeConfig = join(directory, 'claude-user', 'settings.json');
        await mkdir(dirname(claudeConfig), { recursive: true });
        let claudeOriginal = JSON.stringify({ permissions: { deny: ['Read(.env)'] }, env: { SYNTHETIC_SETTING: 'preserve' } }, null, 4);
        await writeFile(claudeConfig, claudeOriginal);
        await openProvider('codex'); await applyCodingAgent();
        await openProvider('copilot'); await dashboard.locator('#assistant-mode').selectOption('editor'); await dashboard.locator('#assistant-apply').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await openProvider('claude'); await dashboard.locator('#claude-config-path').fill(claudeConfig);
        await dashboard.locator('#claude-apply').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        const claudeSettings = JSON.parse(await readFile(claudeConfig, 'utf8'));
        const claudeToken = claudeSettings.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS.match(/Bearer ([a-f0-9]{64})/)[1];
        assert.notEqual(claudeToken, token); assert.equal(claudeSettings.env.OTEL_LOG_USER_PROMPTS, '0');
        assert.equal(claudeSettings.env.OTEL_LOG_RAW_API_BODIES, ''); assert.equal(claudeSettings.env.DISABLE_TELEMETRY, '1');
        for (const name of ['codex', 'copilot', 'claude']) assert.match(await dashboard.locator('#provider-status-' + name).textContent(), /Collecting/);
        const logs = [log('tool_result', { tool_name: 'Read', success: 'true', duration_ms: 5, tool_input_size_bytes: 200, tool_result_size_bytes: 4096 }),
            log('api_request', { model: 'synthetic-model', input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, cache_creation_tokens: 30, cost_usd_micros: 1000, 'user.email': 'SYNTHETIC_PRIVATE', prompt: 'SYNTHETIC_PRIVATE' }),
            log('tool_decision', { tool_name: 'Read', decision: 'accept' })].map(record => ({ ...record, eventName: 'claude_code.' + record.attributes.find(attr => attr.key === 'event.name').value.stringValue }));
        const claudeBody = JSON.stringify(envelope(logs));
        const submitClaude = credential => fetch('http://127.0.0.1:' + claudePort + '/v1/logs', { method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }, body: claudeBody });
        assert.equal((await submitClaude(token)).status, 401); assert.equal((await submitClaude(claudeToken)).status, 200);
        await showDashboard(); await dashboard.locator('#source').selectOption('claude');
        await dashboard.locator('#calls').filter({ hasText: /^1$/ }).waitFor({ state: 'visible' });
        assert.equal(await dashboard.locator('#tokens').innerText(), '200'); assert.equal(await dashboard.locator('#warnings').innerText(), '—');
        assert.equal(await dashboard.locator('#reported-cost').innerText(), '$0.001');
        assert.equal(await dashboard.locator('#cache-ratio').innerText(), '27.8%');
        assert.equal(await dashboard.locator('#tools tr').first().locator('td').last().innerText(), '4,096');
        await dashboard.locator('#live').hover(); await dashboard.locator('#live-details').waitFor({ state: 'visible' });
        assert.match(await dashboard.locator('#live-details').innerText(), /Claude Code · 4 retained events/);
        await dashboard.locator('#source').selectOption('all'); assert.equal(await dashboard.locator('#split-calls .provider-measurement').count(), 3);
        await delay(1800); assert.ok(!(await readFile(historyPath)).includes(Buffer.from('SYNTHETIC_PRIVATE')));
        if (versionAtLeast(manifest.version, '0.1.5')) {
            const summary = page.locator('.statusbar-item').filter({ hasText: /AUM/ }).first();
            await summary.waitFor({ state: 'visible' }); assert.match(await summary.innerText(), /tokens|calls/);
            await summary.hover();
            const statusHover = page.locator('.monaco-hover').filter({ hasText: 'Activity across all sources' })
                .or(page.locator('.monaco-hover').filter({ has: page.locator('img[alt*="Activity across all sources"]') }));
            await statusHover.waitFor({ state: 'visible' });
            const statusCards = await statusHover.locator('img').count() > 0;
            if (statusCards) {
                if (manifest.contributes.configuration.properties['agent-usage-meter.showStatusBarOnStartup']) await checkStatusChoiceLayout(statusHover);
                const alternative = await statusHover.locator('img').first().getAttribute('alt');
                for (const label of ['Codex', 'Copilot', 'Claude Code', 'Measured responses']) assert.ok(alternative.includes(label));
                assert.equal(await statusHover.getByRole('link').count(), manifest.contributes.configuration.properties['agent-usage-meter.showStatusBarOnStartup'] ? 3 : 2);
            } else {
                assert.ok(await statusHover.locator('table').count() >= 2, 'Native status hover separates provider measurements into tables.');
                assert.match(await statusHover.innerText(), /Measured responses/);
            }
            const measuredResponses = dashboard.locator('#token-detail');
            assert.equal(await measuredResponses.innerText(), '2 measured responses');
            const hoverExportPath = JSON.parse(await readFile(settingsPath, 'utf8'))['github.copilot.chat.otel.outfile'];
            assert.equal(dirname(hoverExportPath), dirname(exportPath), 'Reapplied setup keeps its private export directory.');
            assert.notEqual(hoverExportPath, exportPath, 'Reapplied setup uses a fresh export file.');
            await appendFile(hoverExportPath, JSON.stringify(event('chat', '7', { 'gen_ai.usage.input_tokens': 0, 'gen_ai.usage.output_tokens': 0 })) + '\n');
            await measuredResponses.filter({ hasText: /^3 measured responses$/ }).waitFor({ state: 'visible' });
            assert.equal(await statusHover.isVisible(), true, 'Live updates preserve the status hover while its item is hovered.');
            assert.equal(await statusHover.getByRole('link').count(), statusCards ? (manifest.contributes.configuration.properties['agent-usage-meter.showStatusBarOnStartup'] ? 3 : 2) : 0);
            assert.equal(await statusHover.locator('em').count(), 0);
            if (!statusCards) assert.ok((await statusHover.innerText()).trim().endsWith('Activity across all sources'));
            assert.equal(await statusHover.locator('hr').count(), 0);
            await statusHover.screenshot({ path: join(tmpdir(), 'agent-usage-meter-status.png') });
            if (statusCards) {
                await statusHover.getByRole('link', { name: 'Show Cost in status bar', exact: true }).click();
                await summary.filter({ hasText: '$0.001' }).waitFor({ state: 'visible' });
                await page.mouse.move(0, 0); await summary.hover(); await statusHover.waitFor({ state: 'visible' });
                assert.match(await statusHover.locator('img').first().getAttribute('alt'), /Estimated cost/);
                const graphic = Buffer.from((await statusHover.locator('img').first().getAttribute('src')).split(',')[1], 'base64').toString();
                assert.ok(!graphic.includes('not subscription charges'));
                assert.equal(await statusHover.locator('img').first().getAttribute('title'), null);
                assert.ok(!graphic.includes('summary-info'));
                assert.ok(graphic.includes('Activity across all sources</text>'));
                await statusHover.getByRole('link', { name: 'Show Tokens in status bar', exact: true }).click();
                await summary.filter({ hasText: /tokens/ }).waitFor({ state: 'visible' });
            }
            await summary.click();
            await dashboard.locator('#calls').waitFor({ state: 'visible' });
            await page.mouse.move(0, 0);
            const externallyEdited = JSON.parse(await readFile(claudeConfig, 'utf8'));
            externallyEdited.permissions.allow = ['Read(src/)']; externallyEdited.env.SYNTHETIC_SETTING = 'updated';
            await writeFile(claudeConfig, JSON.stringify(externallyEdited));
            const restoredClaude = JSON.parse(claudeOriginal); restoredClaude.permissions.allow = ['Read(src/)']; restoredClaude.env.SYNTHETIC_SETTING = 'updated';
            claudeOriginal = JSON.stringify(restoredClaude, null, 2) + '\n';
            await openProvider('claude');
            assert.equal(await dashboard.locator('#claude-restore').isEnabled(), true, 'Unrelated Claude settings must not disable restoration.');
        }
        if (manifest.contributes.configuration.properties['agent-usage-meter.cursorPort']) {
            // Exercise the fourth provider through the real dashboard and packaged helper.
            const cursorConfig = join(directory, 'cursor-user', 'hooks.json');
            await mkdir(dirname(cursorConfig), { recursive: true });
            let cursorOriginal = '{"version":1,"hooks":{"stop":[{"command":"synthetic-existing-hook"}]}}\n';
            await writeFile(cursorConfig, cursorOriginal);
            await openProvider('cursor'); await dashboard.locator('#cursor-config-path').fill(cursorConfig);
            await dashboard.locator('#cursor-files').check(); await dashboard.locator('#cursor-file-names').check(); await dashboard.locator('#cursor-domain-names').check();
            await dashboard.locator('#cursor-apply').click(); await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
            const hooks = JSON.parse(await readFile(cursorConfig, 'utf8'));
            assert.equal(hooks.hooks.stop[0].command, 'synthetic-existing-hook');
            const configArgument = hooks.hooks.postToolUse[0].command.match(/--config ['"]([^'"]+)['"]/)?.[1]; assert.ok(configArgument);
            const cursorReceiverConfig = JSON.parse(await readFile(configArgument, 'utf8'));
            assert.notEqual(cursorReceiverConfig.token, token); assert.notEqual(cursorReceiverConfig.token, claudeToken);
            const invokeCursor = async payload => new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [join(dirname(configArgument), 'cursor-hook.cjs'), '--config', configArgument], { stdio: ['pipe', 'pipe', 'pipe'] });
                let stdout = '', stderr = ''; child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
                child.once('error', reject); child.once('exit', code => { try { assert.equal(code, 0); assert.equal(stdout, '{}'); assert.equal(stderr, ''); resolve(); } catch (error) { reject(error); } }); child.stdin.end(JSON.stringify(payload));
            });
            const payload = { hook_event_name: 'postToolUse', conversation_id: 'synthetic-cursor-session', generation_id: 'synthetic-turn', tool_use_id: 'synthetic-cursor-call', tool_name: 'Read', duration: 25, cwd: workspace,
                tool_input: { file_path: join(workspace, 'README.md'), url: 'https://docs.example.test/path?secret=SYNTHETIC_PRIVATE' }, tool_output: 'SYNTHETIC_PRIVATE', user_email: 'SYNTHETIC_PRIVATE' };
            await invokeCursor(payload);
            await showDashboard(); await dashboard.locator('#source').selectOption('cursor');
            await dashboard.locator('#calls').filter({ hasText: /^1$/ }).waitFor({ state: 'visible' });
            assert.equal(await dashboard.locator('#tokens').innerText(), '—');
            await dashboard.locator('#targets .path-label').first().waitFor({ state: 'visible' });
            assert.match(await dashboard.locator('#domains').innerText(), /docs.example.test/);
            assert.ok(!(await dashboard.locator('#recent').innerText()).includes('SYNTHETIC_PRIVATE'));
            for (const provider of ['codex', 'copilot', 'claude', 'cursor']) assert.match(await dashboard.locator('#provider-status-' + provider).innerText(), /Collecting/);
            assert.equal(await dashboard.locator('#footer-receivers .receiver-address').count(), 3);
            await openProvider('cursor'); await dashboard.locator('#cursor-apply').click();
            await dashboard.locator('#provider-status-cursor').filter({ hasText: 'Paused' }).waitFor({ state: 'attached' });
            for (const provider of ['codex', 'copilot', 'claude']) assert.match(await dashboard.locator('#provider-status-' + provider).innerText(), /Collecting/);
            await assert.rejects(fetch('http://127.0.0.1:' + cursorPort + '/v1/hooks', { method: 'POST' }));
            await dashboard.locator('#cursor-apply').click(); await dashboard.locator('#provider-status-cursor').filter({ hasText: 'Collecting' }).waitFor({ state: 'attached' });
            await invokeCursor({ ...payload, tool_use_id: 'synthetic-cursor-second' });
            await showDashboard(); await dashboard.locator('#source').selectOption('cursor'); await dashboard.locator('#calls').filter({ hasText: /^2$/ }).waitFor({ state: 'visible' });
            if (versionAtLeast(manifest.version, '0.1.5')) {
                const editedHooks = JSON.parse(await readFile(cursorConfig, 'utf8')); editedHooks.custom = 'preserve';
                await writeFile(cursorConfig, JSON.stringify(editedHooks));
                cursorOriginal = JSON.stringify({ ...JSON.parse(cursorOriginal), custom: 'preserve' }, null, 2) + '\n';
            }
            await openProvider('cursor');
            assert.equal(await dashboard.locator('#cursor-restore').isEnabled(), true);
            await dashboard.locator('#cursor-file-names').uncheck(); await dashboard.locator('#cursor-domain-names').uncheck(); await dashboard.locator('#cursor-apply').click();
            await dashboard.locator('#cursor-file-names').waitFor({ state: 'visible' });
            await showDashboard(); await dashboard.locator('#source').selectOption('cursor');
            assert.equal(await dashboard.locator('#targets .path-label').count(), 0);
            await delay(1800); assert.ok(!(await readFile(historyPath)).includes(Buffer.from('SYNTHETIC_PRIVATE')));
            await openProvider('cursor'); await dashboard.locator('#cursor-restore').click(); await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
            assert.equal(await readFile(cursorConfig, 'utf8'), cursorOriginal);
            await assert.rejects(readFile(configArgument), { code: 'ENOENT' });
            await dashboard.locator('#source').selectOption('all');
        }
        await openProvider('claude'); await dashboard.locator('#claude-restore').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        assert.equal(await readFile(claudeConfig, 'utf8'), claudeOriginal);
        await assert.rejects(submitClaude(claudeToken));
        assert.match(await dashboard.locator('#provider-status-codex').textContent(), /Collecting/); assert.match(await dashboard.locator('#provider-status-copilot').textContent(), /Collecting/);
        await openProvider('codex');
        if ((await dashboard.locator('#hook-toggle-label').innerText()) === 'Install hook') {
            await dashboard.locator('#hook-toggle').click();
            await dashboard.locator('#hook-badge').filter({ hasText: /^Configured$/ }).waitFor({ state: 'visible' });
        }
        await dashboard.locator('#setup-restore').click(); await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await assert.rejects(readFile(join(directory, 'hooks.json')), { code: 'ENOENT' });
        await openProvider('codex');
        await dashboard.waitForFunction(() => !document.getElementById('setup-apply').disabled && document.getElementById('setup-restore').hidden);
        assert.equal(await dashboard.locator('[name=observation][value=usage]').isChecked(), true, JSON.stringify(await dashboard.locator('#setup-panel').evaluate(node => ({ revision: node.dataset.revision, status: document.getElementById('setup-status').textContent, hook: document.getElementById('hook-badge').textContent, usage: document.querySelector('[name=observation][value=usage]').checked, targets: document.querySelector('[name=observation][value=files]').checked }))));
        assert.equal(await dashboard.locator('#hook-toggle').isVisible(), false);
        assert.equal(await dashboard.locator('#hook-pending').isVisible(), false);
        await dashboard.locator('[data-action=setup-close]').click();
        await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await openProvider('copilot'); await dashboard.locator('#assistant-restore').click(); await dashboard.locator('#agent-setup-panel').waitFor({ state: 'hidden' });
        await showDashboard(); await dashboard.locator('#source').selectOption('codex');
        await dashboard.locator('.header-actions [data-action=clear]').click();
        let dialog = page.locator('.monaco-dialog-box').filter({ hasText: 'Clear retained activity and local history?' });
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal(await dashboard.locator('#calls').innerText(), '3');
        await dashboard.locator('.header-actions [data-action=clear]').click();
        await dialog.getByRole('button', { name: 'Clear history', exact: true }).click();
        await dashboard.locator('#calls').filter({ hasText: /^0$/ }).waitFor({ state: 'visible' });
        assert.ok(!(await readFile(historyPath)).includes(Buffer.from('synthetic_third_tool')), 'Confirmed clear removes persisted events.');
        await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-editor-setup.png') });
        if (!marketplaceVersion) await testWorkspaceHistory({ page, executable, profile, workspace, directory, port, token, historyPath });
        passed = true;
        console.log('PASS: simultaneous supported providers, separate receiver credentials, reversible user settings, tabbed setup, split measurements, independent stop/restore, source filters and resume; authenticated exports, privacy opt-out and exact configuration restoration in an isolated editor.');
    } finally {
        if (!browser) {
            try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: 2000 }); } catch { /* Startup may have failed before Electron listened. */ }
        }
        await closeEditor(browser, child, `http://127.0.0.1:${debugPort}`);
        if (passed) { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
        else { console.error('Synthetic editor artifacts: ' + directory); }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
