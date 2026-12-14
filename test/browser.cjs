// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require('playwright-core');
const { dashboardHtml } = require('../out/dashboard');
const { demoEvents, screenshotEvents } = require('./demo.cjs');

async function main() {
    const server = createServer(async (req, res) => {
        if (!['/dashboard.css', '/dashboard.js', '/activity-data.js', '/logo.svg'].includes(req.url)) { res.writeHead(404).end(); return; }
        res.setHeader('content-type', req.url.endsWith('.css') ? 'text/css' : req.url.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript');
        res.end(await readFile(join(__dirname, '../media', req.url)));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const executablePath = process.env.CHROME_BIN || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    try {
        const page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
        const errors = []; const external = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => {
            if (!route.request().url().startsWith(origin + '/')) { external.push(route.request().url()); return route.abort(); }
            return route.continue();
        });
        await page.addInitScript(() => {
            window.messages = []; let state;
            window.addEventListener('message', event => { if (event.origin === window.location.origin && event.data?.type === 'state') window.latestSyntheticState = event.data; });
            window.acquireVsCodeApi = () => ({ postMessage: message => { window.messages.push(message); if (['about', 'about-close'].includes(message.action)) window.postMessage({ ...window.latestSyntheticState, aboutOpen: message.action === 'about', settingsOpen: false, setupTab: undefined }, location.origin); }, getState: () => state, setState: value => { state = value; } });
        });
        const html = dashboardHtml({ css: origin + '/dashboard.css', js: origin + '/dashboard.js', chartjs: origin + '/activity-data.js', version: require('../package.json').version, cspSource: origin, nonce: 'synthetic-nonce' });
        await page.route(origin + '/index', route => route.fulfill({ body: html, contentType: 'text/html' }));
        await page.clock.install({ time: Date.now() });
        await page.goto(origin + '/index');
        await page.waitForFunction(() => window.messages.some(message => message.type === 'ready'));
        const notification = { type: 'state', events: [], notice: 'Settings applied.', noticeId: 1, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000) };
        const notify = value => page.evaluate(value => new Promise(resolve => {
            window.addEventListener('message', () => resolve(), { once: true });
            window.postMessage(value, location.origin);
        }), value);
        await notify(notification); await page.locator('#notice').waitFor({ state: 'visible' });
        await notify({ ...notification, notice: 'History exported.', noticeExportName: 'export <example> & #1.json' });
        assert.equal(await page.locator('#notice-export-name').innerText(), 'export <example> & #1.json');
        assert.equal(await page.locator('#notice-export-name>*').count(), 0);
        await page.locator('#notice-export-reveal').click();
        assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'export-reveal', options: { id: notification.noticeId } });
        await notify(notification);
        assert.equal(await page.locator('#notice-export').isVisible(), false);
        assert.equal(await page.locator('#notice-close').getAttribute('aria-label'), 'Dismiss notification');
        const animation = await page.locator('#notice-ring').evaluate(node => {
            window.syntheticNoticeAnimation = node.getAnimations()[0];
            return window.syntheticNoticeAnimation?.effect.getTiming();
        });
        assert.equal(animation.easing, 'linear'); assert.ok(animation.duration > 14000);
        await page.clock.fastForward(5000); await notify(notification);
        assert.equal(await page.locator('#notice-ring').evaluate(node => node.getAnimations()[0] === window.syntheticNoticeAnimation), true, 'Reposts keep one continuous animation.');
        assert.ok(Number(await page.locator('#notice-seconds').innerText()) <= 10, 'Reposts do not reset the countdown: ' + JSON.stringify(await page.evaluate(() => ({ seconds: document.getElementById('notice-seconds').textContent, now: Date.now(), deadline: window.latestSyntheticState.noticeExpiresAt }))));
        const before = Number(await page.locator('#notice-ring').getAttribute('stroke-dashoffset')); assert.ok(before >= 33);
        await page.locator('#notice-close').focus(); await page.locator('#notice-close').press('Enter');
        assert.equal(await page.locator('#notice').isVisible(), false);
        assert.equal(await page.evaluate(() => window.messages.at(-1).action), 'notice-dismiss');
        assert.equal(await page.evaluate(() => window.messages.at(-1).options.id), 1);
        await page.clock.fastForward(10001); await notify(notification);
        assert.equal(await page.locator('#notice').isVisible(), false, 'Expired notices do not return after recreation.');
        await notify({ ...notification, noticeId: 2, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000) });
        assert.equal(await page.locator('#notice').isVisible(), true, 'Identical text can be a new notification.');
        await page.clock.fastForward(15001);
        assert.equal(await page.locator('#notice').isVisible(), false);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await notify({ ...notification, noticeId: 3, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000) });
        assert.equal(await page.locator('#notice-ring').evaluate(node => node.getAnimations().length), 0);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.clock.setSystemTime(Date.now());
        const errorNotification = { type: 'state', events: [], error: 'Access was denied. Check permissions, then retry.', errorId: 10, errorExpiresAt: await page.evaluate(() => Date.now() + 15000) };
        await notify(errorNotification); await page.locator('#error').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#error-close').getAttribute('aria-label'), 'Dismiss notification');
        assert.ok(await page.locator('#error-ring').evaluate(node => node.getAnimations()[0]?.effect.getTiming().easing === 'linear'));
        await page.clock.fastForward(5000); await notify(errorNotification);
        assert.ok(Number(await page.locator('#error-seconds').innerText()) <= 10);
        await page.locator('#error-close').click(); assert.equal(await page.locator('#error').isVisible(), false);
        assert.equal(await page.evaluate(() => window.messages.at(-1).action), 'error-dismiss');
        assert.equal(await page.evaluate(() => window.messages.at(-1).options.id), 10);
        await page.clock.fastForward(1000); await notify(errorNotification);
        assert.equal(await page.locator('#error').isVisible(), false, 'Dismissal survives a delayed host reply and timer ticks.');
        await page.clock.fastForward(10001); await notify(errorNotification);
        assert.equal(await page.locator('#error').isVisible(), false, 'Expired errors do not return on repost.');
        // Setup notices use the same deadline as the top notification, without another host message.
        for (const [provider, statusId] of [['codex', 'setup-status'], ['copilot', 'assistant-status'], ['claude', 'claude-setup-status']]) {
            const applied = { ...notification, notice: 'Configuration applied. Restart the client.', noticeId: 20 + ['codex', 'copilot', 'claude'].indexOf(provider),
                noticeProvider: provider, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000), setupTab: provider,
                setup: { revision: 1, managed: true, conflict: false, options: { path: '/synthetic/config.toml', files: false } },
                assistantSetup: { managed: true, conflict: false, mode: 'editor', supported: ['editor'] },
                claudeSetup: { revision: 1, managed: true, configured: true, conflict: false, options: { path: '/synthetic/settings.json' } } };
            await notify(applied);
            const status = page.locator('#' + statusId);
            assert.equal(await status.isVisible(), false, 'The timed notice replaces the stable status.');
            assert.equal(await page.locator('#' + statusId + '-notice #notice').isVisible(), true, 'Setup uses one inline notification.');
            assert.equal(await page.locator('#notice-text').innerText(), applied.notice);
            assert.equal(await page.locator('#notice-close').isVisible(), true);
            assert.equal(await page.locator('#notice-seconds').innerText(), '15');
            assert.equal(await page.locator('#notification-home #notice').count(), 0, 'Do not repeat the same message above setup.');
            for (const theme of ['dark', 'light']) {
                await notify({ ...applied, preferences: { ...require('../out/preferences').defaults, theme } });
                const colors = await page.locator('#notice').evaluate(node => ({ foreground: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor }));
                assert.notEqual(colors.background, 'rgba(0, 0, 0, 0)');
                assert.notEqual(colors.foreground, colors.background);
            }
            await notify({ ...applied, preferences: require('../out/preferences').defaults });
            await page.setViewportSize({ width: 390, height: 1100 });
            assert.equal(await page.locator('#notice').evaluate(node => node.scrollWidth > node.clientWidth), false, 'Notification controls fit on a narrow screen.');
            await page.setViewportSize({ width: 1400, height: 1100 });
            await page.clock.fastForward(5000); await notify(applied);
            assert.equal(await page.locator('#notice-text').innerText(), applied.notice);
            assert.equal(await page.locator('#notice-seconds').innerText(), '10');
            await notify({ ...applied, setupTab: undefined });
            assert.equal(await page.locator('#notification-home #notice').isVisible(), true, 'The notice remains available after leaving setup.');
            await notify(applied);
            assert.equal(await page.locator('#' + statusId + '-notice #notice-seconds').innerText(), '10', 'Reopening setup preserves the deadline.');
            await page.clock.fastForward(10001);
            assert.equal(await status.locator('.setup-status-text').innerText(), 'Settings applied');
            assert.equal(await status.locator('.setup-success-icon').isVisible(), true);
            assert.equal(await page.locator('#notice').isVisible(), false);
            await notify({ ...applied, noticeId: applied.noticeId + 100, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000) });
            await page.locator('#notice-close').click();
            assert.equal(await status.locator('.setup-status-text').innerText(), 'Settings applied', 'Dismissal also clears inline instructions.');
        }
        const send = events => page.evaluate(events => window.postMessage({ type: 'state', events, demo: true, running: false }, location.origin), events);
        assert.equal((await page.locator('footer').innerText()).replace(/\s+/g, ' '), 'Agent Usage Meter · v' + require('../package.json').version + ' · Local monitoring');
        for (const [theme, color] of [['vscode-dark', 'rgb(221, 221, 221)'], ['vscode-light', 'rgb(51, 51, 51)'], ['vscode-high-contrast', 'rgb(255, 255, 0)']]) {
            await page.evaluate(({ theme, color }) => {
                document.body.className = theme;
                document.body.style.setProperty('--vscode-foreground', color);
            }, { theme, color });
            assert.equal(await page.locator('.robot-mouth').evaluate(icon => getComputedStyle(icon).fill), color);
        }
        await page.evaluate(() => { document.body.className = 'vscode-dark'; document.body.style.removeProperty('--vscode-foreground'); });
        assert.equal(await page.locator('.header-actions button').count(), 3);
        for (const label of ['Settings', 'Export history', 'Clear history']) {
            const button = page.locator('.header-actions').getByRole('button', { name: label, exact: true });
            assert.equal(await button.getAttribute('title'), label);
            assert.equal(await button.evaluate(node => getComputedStyle(node).borderTopWidth), '0px');
        }
        await send(demoEvents());
        await page.waitForFunction(() => document.getElementById('calls').textContent === '72');
        assert.match(await page.locator('#status').textContent(), /SYNTHETIC DEMO/);
        assert.equal(await page.locator('#warnings').innerText(), '1');
        const statusColours = await page.locator('#recent .event-status').evaluateAll(nodes => Object.fromEntries(nodes.map(node => [node.textContent, getComputedStyle(node, '::before').backgroundColor])));
        for (const status of ['success', 'error', 'unknown', 'approved', 'denied', 'sensitive-pattern', 'other']) assert.ok(statusColours[status], 'Visible status: ' + status);
        assert.notEqual(statusColours.success, statusColours.approved); assert.equal(statusColours.error, statusColours.denied);
        assert.equal(new Set(['success', 'approved', 'error', 'unknown', 'sensitive-pattern', 'other'].map(status => statusColours[status])).size, 6);
        for (const [theme, colour] of [['vscode-dark', 'rgb(221, 221, 221)'], ['vscode-light', 'rgb(51, 51, 51)'], ['vscode-high-contrast', 'rgb(255, 255, 0)']]) {
            await page.evaluate(({ theme, colour }) => { document.body.className = theme; document.body.style.setProperty('--vscode-foreground', colour); }, { theme, colour });
            const fills = await page.locator('.metrics .spark').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fill));
            assert.ok(fills.every(fill => fill === colour), 'Card graphs follow theme foreground, including warnings.');
            assert.equal(await page.locator('#warnings').evaluate(node => getComputedStyle(node).color), colour);
            const statusText = await page.locator('#recent .event-status').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color));
            assert.ok(statusText.every(text => text === colour), 'All outcome text follows the theme foreground.');
            const rowTints = await page.locator('#recent tr').evaluateAll(nodes => Object.fromEntries(nodes.map(node => [node.dataset.tone || node.className, getComputedStyle(node).backgroundImage])));
            const tintCount = new Set(Object.values(rowTints)).size;
            if (theme === 'vscode-high-contrast') assert.ok(tintCount >= 5, 'High-contrast theme fallback colours may coincide; labels still identify each status.');
            else assert.equal(tintCount, 6, 'Each outcome category tints the entire row.');
            const stopBackground = await page.locator('#receiver-toggle').evaluate(node => { const previous=node.dataset.running; node.dataset.running='true'; const background=getComputedStyle(node).backgroundImage; node.dataset.running=previous; return background; });
            const closeStyles = await page.locator('.close-button').evaluateAll(nodes => nodes.map(node => ({ color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundImage })));
            assert.ok(closeStyles.every(style => style.color === 'rgb(255, 255, 255)' && style.background === stopBackground), 'Screen close controls keep the blue Stop style.');
            const notificationStyles = await page.locator('.notification-close').evaluateAll(nodes => nodes.map(node => ({ color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor, image: getComputedStyle(node).backgroundImage, border: getComputedStyle(node).borderTopWidth })));
            assert.equal(notificationStyles.length, 2);
            assert.ok(notificationStyles.every(style => style.background === 'rgba(0, 0, 0, 0)' && style.image === 'none' && style.border === '0px'), 'Notification close icons have no button background or border.');
            assert.ok(notificationStyles.every(style => style.color === 'rgb(134, 191, 240)'), 'Notification close icons use the blue theme accent.');
            const unknownColour = await page.locator('#recent .event-status.neutral').first().evaluate(node => getComputedStyle(node, '::before').backgroundColor);
            assert.equal(unknownColour, await page.locator('.output-mark').evaluate(node => getComputedStyle(node).borderTopColor), 'Unknown uses the chart output accent.');
            if (theme !== 'vscode-high-contrast') {
                const backgrounds = await page.locator('#recent tr').evaluateAll(nodes => nodes.slice(0, 2).map(node => getComputedStyle(node).backgroundColor));
                assert.notEqual(backgrounds[0], backgrounds[1], 'Alternating row backgrounds stay visible.');
            }
        }
        await page.evaluate(() => { document.body.className = 'vscode-dark'; document.body.style.removeProperty('--vscode-foreground'); });
        assert.equal(await page.locator('footer .footer-icon').evaluate(node => getComputedStyle(node).color), await page.locator('footer').evaluate(node => getComputedStyle(node).color));
        assert.notEqual(await page.locator('#metric-warnings').evaluate(node => getComputedStyle(node).borderTopColor), await page.locator('#metric-calls').evaluate(node => getComputedStyle(node).borderTopColor));
        assert.match(await page.locator('#models').innerText(), /example-model/);
        assert.ok((await page.locator('#targets').innerText()).includes('docs/guide.md'));
        assert.match(await page.locator('#domains').innerText(), /docs.example.test/);
        assert.equal(await page.locator('#api-total').innerText(), '1'); assert.equal(await page.locator('#api-errors').innerText(), '1');
        assert.match(await page.locator('#api-statuses').innerText(), /HTTP 429/);
        assert.match(await page.locator('#approvals').innerText(), /read_file/);
        for (const id of ['approved', 'denied', 'unknown']) assert.equal(await page.locator('#approval-' + id).innerText(), '1');
        assert.equal(await page.locator('.metrics article').count(), 6);
        const summaryFonts = await page.locator('.activity-stat-code').evaluateAll(nodes => nodes.map(node => ({ code: getComputedStyle(node).fontSize, metric: getComputedStyle(node.closest('article')).fontSize })));
        assert.equal(summaryFonts.length, 3); assert.ok(summaryFonts.every(value => value.code === value.metric), 'TC, IT and OT match the Max/Recent text size.');
        assert.equal(await page.locator('.header-status .info-toggle').count(), 0);
        assert.equal(await page.locator('.spark').count(), 6); assert.ok(await page.locator('.spark rect').count() > 0);
        assert.equal(await page.locator('#tool-pie .pie-slice').count(), 3);
        assert.match(await page.locator('#pie-legend').innerText(), /read_file/);
        await page.locator('[aria-controls=model-help]').click(); assert.equal(await page.locator('#model-help').isVisible(), true);
        await page.locator('[aria-controls=model-help]').press('Escape');
        assert.equal(await page.locator('#token-detail').innerText(), '12 measured responses');
        assert.equal(await page.locator('#sessions').innerText(), '1');
        assert.match(await page.locator('#latency').innerText(), /ms/);
        {
            const previous = await page.evaluate(() => window.latestSyntheticState);
            const models = [
                { id: 'cached-1', kind: 'model', adapter: 'codex', model: 'partial-cache', inputTokens: 100, outputTokens: 20, cachedTokens: 40, timestamp: Date.now(), outcome: 'success' },
                { id: 'cached-2', kind: 'model', adapter: 'codex', model: 'partial-cache', inputTokens: 80, outputTokens: 10, timestamp: Date.now(), outcome: 'success' },
                { id: 'cached-3', kind: 'model', adapter: 'codex', model: 'zero-cache', inputTokens: 50, outputTokens: 5, cachedTokens: 0, timestamp: Date.now(), outcome: 'success' },
                { id: 'cached-4', kind: 'model', adapter: 'codex', model: 'missing-cache', inputTokens: 50, outputTokens: 5, timestamp: Date.now(), outcome: 'success' }
            ];
            await notify({ type: 'state', events: models });
            for (const [name, text, detail] of [['partial-cache', '40', '1 measured response'], ['zero-cache', '0', '1 measured response'], ['missing-cache', '—', 'No measured responses']]) {
                const row = page.locator('#models tr').filter({ has: page.locator('td:nth-child(2)', { hasText: name }) });
                const cell = row.locator('td').nth(5); assert.equal(await cell.innerText(), text);
                assert.ok((await cell.getAttribute('title')).includes(detail));
                assert.equal(await cell.getAttribute('aria-label'), await cell.getAttribute('title'));
                await cell.focus(); assert.equal(await cell.evaluate(node => node === document.activeElement), true);
            }
            await notify(previous);
            const original = await page.evaluate(() => window.latestSyntheticState);
            const events = [
                { id: 'latency-full-1', adapter: 'codex', kind: 'tool', tool: 'full', outcome: 'success', durationMs: 10, timestamp: Date.now() },
                { id: 'latency-full-2', adapter: 'codex', kind: 'tool', tool: 'full', outcome: 'success', durationMs: 30, timestamp: Date.now() },
                { id: 'latency-partial-1', adapter: 'codex', kind: 'tool', tool: 'partial', outcome: 'unknown', timestamp: Date.now() },
                { id: 'latency-partial-2', adapter: 'codex', kind: 'tool', tool: 'partial', outcome: 'success', durationMs: 50, timestamp: Date.now() },
                { id: 'latency-none', adapter: 'codex', kind: 'tool', tool: 'missing', outcome: 'unknown', timestamp: Date.now() }
            ];
            await notify({ type: 'state', events });
            for (const [tool, text, detail] of [['full', '20 ms', '2 measured calls'], ['partial', '50 ms', '1 measured call'], ['missing', '—', 'No latency samples']]) {
                const cell = page.locator('#tools tr').filter({ has: page.locator('td:first-child', { hasText: new RegExp('^' + tool + '$') }) }).locator('td').nth(4);
                assert.equal(await cell.innerText(), text);
                assert.ok((await cell.getAttribute('title')).includes(detail));
                assert.equal(await cell.getAttribute('aria-label'), await cell.getAttribute('title'));
                await cell.focus(); assert.equal(await cell.evaluate(node => node === document.activeElement), true);
            }
            await notify(original);
        }
        {
            const previous = await page.evaluate(() => window.latestSyntheticState), now = Date.now();
            const events = [
                { id: 'diag-before', adapter: 'claude', kind: 'model', session: 'diag-session', timestamp: now - 2000, model: 'example-model', inputTokens: 100, outputTokens: 10, cachedTokens: 80, cacheWriteTokens: 10, costUsdMicros: 500 },
                { id: 'diag-compaction', adapter: 'claude', kind: 'compaction', session: 'diag-session', timestamp: now - 1000, compactionCount: 1, compactionType: 'auto', preTokens: 100, postTokens: 20, outcome: 'success' },
                { id: 'diag-after', adapter: 'claude', kind: 'model', session: 'diag-session', timestamp: now, model: 'example-model', inputTokens: 100, outputTokens: 10, cachedTokens: 20, cacheWriteTokens: 30, costUsdMicros: 500 },
                { id: 'diag-other', adapter: 'codex', kind: 'model', timestamp: now, inputTokens: 1000, outputTokens: 1 },
                { id: 'diag-tool', adapter: 'claude', kind: 'tool', timestamp: now, tool: 'Read', durationMs: 11, toolInputBytes: 32, toolOutputBytes: 1024 },
                { id: 'diag-api', adapter: 'claude', kind: 'api', timestamp: now, durationMs: 100, attempt: 2 }
            ];
            await notify({ type: 'state', events, locale: 'en', messages: {} });
            assert.equal(await page.locator('#cache-ratio').innerText(), '50%');
            assert.equal(await page.locator('#cache-coverage').innerText(), '2 of 3 responses');
            assert.equal(await page.locator('#request-largest').innerText(), '1,000');
            assert.equal(await page.locator('#reported-cost').innerText(), '$0.001');
            assert.equal(await page.locator('#compaction-total').innerText(), '1');
        await page.locator('#usage-diagnostics details summary').click();
        const compactionNote = page.locator('#usage-diagnostics .compaction-notice');
        assert.equal(await compactionNote.isVisible(), true);
        assert.equal(await compactionNote.locator('.icon').count(), 1);
        assert.match(await compactionNote.innerText(), /Counters show increases after a baseline/);
        await page.locator('#usage-diagnostics details summary').click();
            assert.equal(await page.locator('#input-trend .input-dot').count(), 3);
            assert.equal(await page.locator('#input-trend [tabindex="0"]').count(), 1);
            const firstPoint = page.locator('#input-trend .input-dot').first();
            await firstPoint.focus();
            assert.match(await page.locator('#input-point-detail').innerText(), /Claude Code/);
            await page.keyboard.press('ArrowRight');
            assert.equal(await page.locator('#input-trend .input-dot').nth(1).evaluate(node => node === document.activeElement), true);
            await notify({ type: 'state', events, locale: 'en', messages: {} });
            assert.equal(await page.locator('#input-trend .input-dot').nth(1).evaluate(node => node === document.activeElement), true, 'Updates preserve the selected point and keyboard focus.');
            await page.keyboard.press('End');
            assert.match(await page.locator('#input-point-detail').innerText(), /Codex/);
            await page.keyboard.press('Home');
            assert.equal(await firstPoint.evaluate(node => node === document.activeElement), true);
            assert.match(await page.locator('#input-trend-help').innerText(), /cached input.*filtered history.*context window/);
            await page.locator('#usage-diagnostics details').evaluate(node => { node.open = true; });
            assert.match(await page.locator('#compactions').innerText(), /80%.*20%/s);
            assert.match(await page.locator('#latency-diagnostics').innerText(), /100 ms/);
            const sizeCells = await page.locator('#tools tr').first().locator('td').allInnerTexts();
            assert.deepEqual(sizeCells.slice(-2), ['32', '1,024']);
            await page.locator('#source').selectOption('codex');
            assert.equal(await page.locator('#cache-ratio').innerText(), '—'); assert.equal(await page.locator('#reported-cost').innerText(), '—'); assert.equal(await page.locator('#compaction-total').innerText(), '—');
            await page.locator('#source').selectOption('all');
            await page.locator('#usage-diagnostics details').evaluate(node => { node.open = false; });
            await notify(previous);
        }
        await page.locator('#about-toggle').click();
        await page.locator('#about-panel').waitFor({ state: 'visible' });
        assert.match(await page.locator('#about-panel').innerText(), /Understand how your coding agents use tools, tokens and time/);
        assert.ok(!(await page.locator('#about-panel').innerText()).includes('complete access audit'));
        assert.equal(await page.locator('#about-panel ol').count(), 0);
        const shortcuts = await page.locator('.about-actions li').evaluateAll(nodes => nodes.map(node => ({ y: node.getBoundingClientRect().y, icon: !!node.querySelector('svg') })));
        assert.equal(shortcuts.length, 2); assert.ok(shortcuts[1].y > shortcuts[0].y); assert.ok(shortcuts.every(node => node.icon));
        assert.deepEqual(await page.locator('.about-links a').evaluateAll(nodes => nodes.map(node => node.href)), ['https://aum.vadim.dev/', 'https://github.com/tekkidev/aum-vscode', 'https://linkedin.com/in/vadikus']);
        assert.equal(await page.locator('.about-links .icon').count(), 3);
        assert.equal(await page.locator('.about-links a').last().innerText(), 'Author on LinkedIn');
        const gradients = await page.locator('.about-links a, .about-license a, .about-actions .inline-link').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundImage));
        assert.ok(gradients.every(image => image.startsWith('linear-gradient(')), 'About links and actions share the blue gradient.');
        const decorativeIcons = page.locator('.about-actions .icon, .about-links .icon');
        assert.deepEqual(await decorativeIcons.evaluateAll(nodes => nodes.map(node => ({ interactive: !!node.closest('a,button'), color: getComputedStyle(node).color === getComputedStyle(document.body).color }))), Array.from({ length: 5 }, () => ({ interactive: false, color: true })));
        const messageCount = await page.evaluate(() => window.messages.length);
        await decorativeIcons.first().click();
        assert.equal(await page.evaluate(() => window.messages.length), messageCount, 'Decorative About icons do not activate actions.');
        assert.match(await page.locator('.about-license').innerText(), /Provided as is, without warranty/);
        await page.screenshot({ path: join(tmpdir(), 'aum-followups-about.png'), fullPage: true });
        for (const action of ['setup', 'settings']) {
            const link = page.locator('#about-panel .inline-link[data-action=' + action + ']');
            assert.equal(await link.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
            await link.focus(); await link.press('Enter');
            assert.equal(await page.evaluate(() => window.messages.at(-1).action), action);
        }
        await page.locator('#about-close').click();
        await page.locator('#about-panel').waitFor({ state: 'hidden' });
        await page.locator('[aria-controls=recent-help]').click();
        assert.match(await page.locator('#recent-help').innerText(), /Missing measurements stay unknown. This is not a complete access audit/);
        await page.locator('[aria-controls=recent-help]').press('Escape');
        assert.equal(await page.locator('#recent-help').isVisible(), false);
        assert.ok((await page.locator('#chart').textContent()).includes('Calls / min'));
        assert.ok((await page.locator('#chart').textContent()).includes('Tokens / min'));
        assert.ok((await page.locator('#chart').textContent()).includes('Time (local)'));
        const tokenMax = Number(await page.locator('#chart').getAttribute('data-token-max'));
        assert.ok(tokenMax > Number(await page.locator('#chart').getAttribute('data-call-max')));
        await page.locator('button[data-series=input]').click();
        assert.equal(await page.locator('#chart path[data-series=input]').count(), 0);
        assert.ok(Number(await page.locator('#chart').getAttribute('data-token-max')) < tokenMax);
        await page.locator('button[data-series=input]').click();
        await page.locator('#chart').focus(); await page.locator('#chart').press('End');
        assert.equal(await page.locator('#chart-tooltip').isVisible(), true);
        await page.locator('#chart').press('Escape');
        assert.equal(await page.locator('#chart-tooltip').isVisible(), false);
        await page.locator('#chart-window').selectOption('15');
        assert.equal(await page.locator('#chart .chart-hit').count(), 15);
        await page.locator('#chart-window').selectOption('60');
        assert.equal(await page.locator('#chart .chart-hit').count(), 60);
        await page.locator('#chart-window').selectOption('15');
        await page.locator('h1').click();
        await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-dashboard.png'), fullPage: true });
        await page.locator('#query').fill('docs.example.test');
        assert.equal(await page.locator('#domains tr').count(), 1); assert.equal(await page.locator('#calls').innerText(), '0');
        await page.locator('#query').fill('run_tests');
        assert.equal(await page.locator('#calls').innerText(), '24');
        await page.locator('#query').fill('');
        await send([{ id: 'test', kind: 'tool', adapter: 'codex', timestamp: Date.now(), tool: '<img src=x onerror=alert(1)>', outcome: 'unknown' },
            { id: 'status-injection', kind: 'file', adapter: 'codex', timestamp: Date.now(), fileCategory: '<img src=x onerror=alert(1)>', outcome: 'unknown' }]);
        await page.waitForFunction(() => document.getElementById('calls').textContent === '1');
        assert.equal(await page.locator('#tools img').count(), 0);
        assert.equal(await page.locator('#recent img').count(), 0);
        assert.ok((await page.locator('#recent .event-status.neutral').allTextContents()).includes('<img src=x onerror=alert(1)>'));
        assert.match(await page.locator('#tools').innerText(), /<img src=x/);
        assert.equal(await page.locator('#tokens').innerText(), '—');
        await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { origin: 'https://example.test', data: { type: 'state', events: [] } })));
        assert.equal(await page.locator('#calls').innerText(), '1');
        {
            const now = Date.now(); const event = { id: 'copilot-event', adapter: 'copilot', kind: 'tool', timestamp: now, tool: 'synthetic_tool', outcome: 'success', durationMs: 10 };
            const spans = [{ id: 'parent', trace: 'trace', service: 'editor-assistant', name: 'invoke_agent', start: now - 20, end: now, kind: 0, outcome: 'success' },
                { id: 'child', parent: 'parent', trace: 'trace', service: 'editor-assistant', name: 'execute_tool synthetic_tool', start: now - 10, end: now, kind: 0, outcome: 'error' },
                { id: 'orphan', parent: 'absent', trace: 'trace', service: 'editor-assistant', name: '<img src=x onerror=alert(1)>', start: now - 10, end: now, kind: 0, outcome: 'unknown' }];
            await page.evaluate(({ event, spans }) => window.postMessage({ type: 'state', events: [event], spans }, location.origin), { event, spans });
            await page.locator('#source').selectOption('copilot'); await page.waitForFunction(() => document.getElementById('calls').textContent === '1');
            assert.equal(await page.locator('#sessions').innerText(), '0'); assert.equal(await page.locator('#warnings').innerText(), '—');
            await page.locator('#traces summary').click(); await page.locator('.span-row').first().waitFor(); assert.equal(await page.locator('.span-row').count(), 3);
            assert.match(await page.locator('#traces').innerText(), /parent not received/); assert.equal(await page.locator('#traces img').count(), 0);
            assert.equal(await page.locator('#traces').isVisible(), true);
            for (const provider of ['codex', 'claude']) {
                await page.locator('#source').selectOption(provider);
                assert.equal(await page.locator('#traces').isVisible(), false, 'Copilot traces stay out of ' + provider);
            }
            await page.locator('#source').selectOption('all');
            assert.equal(await page.locator('#traces').isVisible(), true);
            await notify({ type: 'state', events: [], spans: [] });
            assert.equal(await page.locator('#traces').isVisible(), false);
            await page.locator('#source').selectOption('copilot');
            assert.match(await page.locator('#traces').innerText(), /No exported spans received/);
            await page.locator('#source').selectOption('codex'); assert.equal(await page.locator('#calls').innerText(), '0');
        }
        {
            const now = Date.now();
            const item = (id, adapter, kind, extra) => ({ id, adapter, kind, session: 'same-session', timestamp: now - 1000, outcome: 'success', ...extra });
            const mixed = [
                ...[100, 200, 300].map((durationMs, i) => item('codex-' + i, 'codex', 'tool', { tool: 'read_file', durationMs, outcome: i === 2 ? 'error' : 'success' })),
                ...[0, 1, 2, 3].map(i => item('copilot-' + i, 'copilot', 'tool', { tool: 'edit_file', durationMs: 1000, outcome: i === 3 ? 'error' : 'success' })),
                item('codex-model', 'codex', 'model', { model: 'example-model', inputTokens: 100, outputTokens: 20 }),
                item('copilot-model', 'copilot', 'model', { model: 'example-model', inputTokens: 500, outputTokens: 50 }),
                item('warning', 'codex', 'file', { fileCategory: 'sensitive-pattern' }),
                item('api-200', 'codex', 'api', { httpStatus: 200 }), item('api-429', 'codex', 'api', { httpStatus: 429 }),
                item('api-unknown', 'codex', 'api', { outcome: 'unknown' }),
                ...['approved', 'approved', 'denied', 'unknown'].map((decision, i) => item('decision-' + i, 'codex', 'decision', { tool: 'read_file', decision })),
            ];
            await page.evaluate(events => window.postMessage({ type: 'state', events, receiverRunning: true, assistantRunning: true, running: true, enabledProviders: ['codex', 'copilot'] }, location.origin), mixed);
            await page.locator('#source').selectOption('all');
            await page.waitForFunction(() => document.getElementById('calls').textContent === '7');
            assert.equal(await page.locator('#tokens').innerText(), '670'); assert.equal(await page.locator('#sessions').innerText(), '2');
            assert.equal(await page.locator('#success').innerText(), '71.4%'); assert.equal(await page.locator('#latency').innerText(), '657.1 ms');
            assert.equal(await page.locator('#receiver-toggle').getAttribute('data-running'), 'true');
            assert.equal(await page.locator('#receiver-toggle').evaluate(node => getComputedStyle(node).color), 'rgb(255, 255, 255)');
            assert.ok(!await page.locator('#metric-latency').evaluate(node => node.classList.contains('metric-warning')));
            await page.evaluate(events => window.postMessage({ type: 'state', events, running: true, receiverRunning: true, assistantRunning: true, latencyWarningMs: 500 }, location.origin), mixed);
            await page.waitForFunction(() => document.getElementById('metric-latency').classList.contains('metric-warning'));
            assert.match(await page.locator('#latency-detail').innerText(), /Above 500 ms/);
            assert.equal(await page.locator('#latency').evaluate(node => getComputedStyle(node).color), await page.locator('#calls').evaluate(node => getComputedStyle(node).color));
            assert.equal(await page.locator('#spark-latency').evaluate(node => getComputedStyle(node).fill), await page.locator('#spark-calls').evaluate(node => getComputedStyle(node).fill));
            await page.evaluate(events => window.postMessage({ type: 'state', events, running: true, receiverRunning: true, assistantRunning: true, latencyWarningMs: 0 }, location.origin), mixed);
            await page.waitForFunction(() => !document.getElementById('metric-latency').classList.contains('metric-warning'));
            assert.ok((await page.locator('.provider-measurement').evaluateAll(nodes => nodes.map(node => getComputedStyle(node, '::before').backgroundColor))).every(colour => colour === 'rgb(221, 221, 221)'));
            assert.equal(await page.locator('#split-calls .codex strong').innerText(), '3'); assert.equal(await page.locator('#split-calls .copilot strong').innerText(), '4');
            assert.equal(await page.locator('#split-warnings .copilot strong').innerText(), '—'); assert.equal(await page.locator('.metric-split:visible').count(), 6);
            const bars = () => page.locator('#chart .calls-bar').evaluateAll(nodes => nodes.reduce((sum, node) => sum + Number(node.dataset.calls), 0));
            assert.equal(await bars(), 7);
            assert.equal(await page.locator('#activity-calls-max').innerText(), 'Max: 7');
            assert.equal(await page.locator('#activity-input-max').innerText(), 'Max: 600');
            assert.equal(await page.locator('#activity-output-max').innerText(), 'Max: 70');
            assert.equal(await page.locator('#api-total').innerText(), '3'); assert.equal(await page.locator('#api-errors').innerText(), '1'); assert.equal(await page.locator('#api-unknown').innerText(), '1');
            assert.equal(await page.locator('#approval-approved').innerText(), '2'); assert.equal(await page.locator('#approval-denied').innerText(), '1');
            assert.equal(await page.locator('#api-statuses li').count(), 3);
            const heights = await page.locator('.filters input,.filters select').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
            assert.ok(heights.every(height => height === heights[0]));
            assert.match(await page.locator('.robot-shell').getAttribute('fill'), /meter-shell/); assert.match(await page.locator('.robot-visor').getAttribute('fill'), /meter-visor/);
            await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-combined.png'), fullPage: true });
            await page.locator('#source').selectOption('codex'); assert.equal(await bars(), 3); assert.equal(await page.locator('#activity-input-max').innerText(), 'Max: 100'); assert.equal(await page.locator('#activity-calls-max').innerText(), 'Max: 3'); assert.equal(await page.locator('.metric-split:visible').count(), 0);
            await page.locator('#source').selectOption('copilot'); assert.equal(await bars(), 4); assert.equal(await page.locator('#request-panels').isVisible(), false);
            assert.equal(await page.locator('#warnings').innerText(), '—');
            await page.locator('#source').selectOption('all');
            const option = await page.locator('#session option').filter({ hasText: 'Copilot' }).getAttribute('value');
            await page.locator('#session').selectOption(option); assert.equal(await page.locator('#calls').innerText(), '4');
            await page.locator('#session').selectOption(''); await page.locator('#source').selectOption('codex');
        }
        const now = Date.now();
        await send([
            { id: 'measured-first', adapter: 'codex', kind: 'model', timestamp: now - 180000, outcome: 'success', inputTokens: 100, outputTokens: 10 },
            { id: 'missing-middle', adapter: 'codex', kind: 'model', timestamp: now - 120000, outcome: 'unknown', inputTokens: 300 },
            { id: 'measured-last', adapter: 'codex', kind: 'model', timestamp: now - 60000, outcome: 'success', inputTokens: 200, outputTokens: 20 },
        ]);
        await page.waitForFunction(() => document.getElementById('token-detail').textContent === '2 measured responses');
        assert.equal((await page.locator('#chart path[data-series=input]').getAttribute('d')).match(/M/g).length, 2, 'Missing measurements break the token line.');
        assert.equal(await page.locator('#activity-input-max').innerText(), 'Max: 200');
        assert.equal(await page.locator('#activity-output-max').innerText(), 'Max: 20');
        assert.equal(await page.locator('#activity-input-recent').innerText(), 'Recent: —');
        assert.equal(await page.locator('#activity-output-recent').innerText(), 'Recent: —');
        assert.ok(Number(await page.locator('#chart').getAttribute('data-token-max')) < 300, 'Incomplete token buckets do not distort the visible axis.');
        assert.equal(await page.locator('.activity-summary .activity-stat').count(), 3);
        assert.equal(await page.locator('.activity-summary h2').count(), 0);
        assert.deepEqual(await page.locator('.activity-stat-code').allTextContents(), ['TC', 'IT', 'OT']);
        const cardTints = await page.locator('.activity-stat').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundColor));
        assert.equal(new Set(cardTints).size, 3, 'Summary cards have distinct category tints.');
        assert.equal(await page.locator('.calls-stat .activity-stat-icon').getAttribute('title'), 'Total calls');
        assert.equal(await page.locator('.input-stat .activity-stat-icon').getAttribute('title'), 'Input tokens');
        assert.equal(await page.locator('.output-stat .activity-stat-icon').getAttribute('title'), 'Output tokens');
        await page.locator('#chart').scrollIntoViewIfNeeded();
        const chartBox = await page.locator('#chart').boundingBox();
        await page.mouse.move(chartBox.x + chartBox.width / 2, chartBox.y + chartBox.height / 2);
        assert.equal(await page.locator('.chart-ruler').getAttribute('visibility'), 'visible');
        const callReading = Number((await page.locator('.calls-reading').textContent()).replaceAll(',', ''));
        const tokenReading = Number((await page.locator('.tokens-reading').textContent()).replaceAll(',', ''));
        assert.ok(tokenReading > callReading, 'Horizontal guide uses distinct left and right axis scales.');
        assert.equal(await page.locator('#chart-tooltip').isVisible(), true);
        await page.locator('#chart').focus(); await page.locator('#chart').press('End');
        assert.equal(await page.locator('.chart-ruler').getAttribute('visibility'), 'visible');
        await page.locator('#chart').press('Escape');
        assert.equal(await page.locator('.chart-ruler').getAttribute('visibility'), 'hidden');
        await page.locator('#chart').blur();
        const colors = await page.locator('.activity-stat-icon').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color));
        assert.equal(new Set(colors).size, 3);
        await page.setViewportSize({ width: 390, height: 844 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.equal(await page.locator('[data-action=demo]').count(), 0);
        await page.locator('#receiver-toggle').click();
        assert.ok(await page.evaluate(() => window.messages.some(message => message.action === 'toggle')));
        {
            await page.setViewportSize({ width: 1400, height: 1100 });
            const setup = { revision: 8, managed: false, conflict: false, hook: 'disabled', options: { path: '/synthetic/config.toml', files: false, disableAnalytics: true, disableFeedback: true } };
            await notify({ type: 'state', events: [], setupTab: 'codex', setup });
            for (const width of [1400, 1000, 760, 600, 390]) {
                await page.setViewportSize({ width, height: 1100 });
                const bounds = await page.locator('.provider-tabs>button').evaluateAll(nodes => nodes.map(node => {
                    const box = node.getBoundingClientRect(); return { width: box.width, height: box.height, top: box.top, right: box.right, overflow: node.scrollWidth > node.clientWidth };
                }));
                assert.ok(bounds.every(box => Math.abs(box.width - bounds[0].width) < 1), 'Equal provider columns at ' + width);
                assert.ok(bounds.every(box => box.right <= width && !box.overflow), 'Provider labels fit at ' + width);
                if (width > 480) assert.ok(bounds.every(box => box.top === bounds[0].top && box.height === bounds[0].height), 'Three equal tabs at ' + width);
            }
            await page.setViewportSize({ width: 1400, height: 1100 });
            const assistantSetup = { managed: false, conflict: false, mode: 'editor', supported: ['editor'] };
            const claudeSetup = { revision: 8, managed: false, configured: false, conflict: false, options: { path: '/synthetic/user/settings.json' } };
            for (const [selected, panel, apply] of [['codex', 'setup', 'setup'], ['copilot', 'assistant', 'assistant'], ['claude', 'claude', 'claude']]) {
                await page.evaluate(({ selected, setup, assistantSetup, claudeSetup }) => window.postMessage({ type: 'state', events: [], running: true, receiverRunning: true, assistantRunning: true, claudeRunning: true, setupTab: selected, setup, assistantSetup, claudeSetup }, location.origin), { selected, setup, assistantSetup, claudeSetup });
                await page.locator('#' + panel + '-panel').waitFor({ state: 'visible' });
                assert.equal(await page.locator('#' + panel + '-panel .provider-actions button.primary').count(), 1, 'Setup has one primary action: ' + selected);
                assert.equal(await page.locator('#' + panel + '-panel .setup-or').count(), 0);
                assert.equal(await page.locator('#' + apply + '-apply-label').innerText(), 'Apply and start', 'First apply keeps its label even if collection started manually.');
                const statusId = selected === 'claude' ? 'claude-setup-status' : panel + '-status';
                assert.equal(await page.locator('#' + statusId + ' .setup-success-icon').isVisible(), false);
            }
            assert.equal(await page.locator('.provider-name>.icon').count(), 0);
            assert.equal(await page.locator('[data-action=check-hook]').isEnabled(), true);
            assert.equal(await page.locator('#hook-toggle').isVisible(), false, 'An unconfigured integration has no redundant Install control.');
            await notify({ type: 'state', events: [], setupTab: 'codex', setup: { ...setup, revision: 18 } });
            await page.screenshot({ path: join(tmpdir(), 'aum-hook-setup.png'), fullPage: true });
            await page.locator('[name=observation][value=files]').check();
            assert.match(await page.locator('#hook-pending').innerText(), /Applying these settings installs/);
            await notify({ type: 'state', events: [], setupTab: 'codex', setup: { ...setup, revision: 19, hook: 'installed' } });
            assert.equal(await page.locator('#hook-toggle').isVisible(), true);
            assert.equal(await page.locator('#hook-toggle').isEnabled(), true);
            assert.equal(await page.locator('#hook-toggle-label').innerText(), 'Remove hook');
            assert.match(await page.locator('#hook-status').innerText(), /without saved integration settings/);
            for (const hook of ['disabled', 'installed']) {
                await notify({ type: 'state', events: [], setupTab: 'codex', setup: { ...setup, revision: hook === 'disabled' ? 20 : 21, hook, options: { ...setup.options, files: false } } });
                assert.equal(await page.locator('[name=observation][value=usage]').isChecked(), true, 'Restored setup does not retain target consent.');
                assert.equal(await page.locator('#hook-pending').isVisible(), false, 'Applying the restored form does not silently reinstall a hook.');
                assert.equal(await page.locator('#hook-toggle').isVisible(), hook === 'installed', 'A preserved hook always keeps its Remove control.');
            }
            for (const [selected, panel, apply] of [['codex', 'setup', 'setup'], ['copilot', 'assistant', 'assistant'], ['claude', 'claude', 'claude']]) {
                for (const running of [false, true]) {
                    await notify({ type: 'state', events: [], running, receiverRunning: running, assistantRunning: running, claudeRunning: running, setupTab: selected, setup: { ...setup, managed: true }, assistantSetup: { ...assistantSetup, managed: true }, claudeSetup: { ...claudeSetup, managed: true, configured: true } });
                    const actions = page.locator('#' + panel + '-panel .provider-actions');
                    assert.deepEqual(await actions.locator('button').evaluateAll(nodes => nodes.map(node => node.id)), [apply + '-apply', apply + '-restore']);
                    assert.equal(await actions.locator('button.primary').count(), 1, 'Saved setup has one primary collection control.');
                    assert.equal(await page.locator('#' + apply + '-apply-label').innerText(), running ? 'Stop collection' : 'Start collection');
                    const statusId = selected === 'claude' ? 'claude-setup-status' : panel + '-status';
                    const status = page.locator('#' + statusId);
                    assert.equal(await status.locator('.setup-success-icon .icon').isVisible(), true);
                    assert.equal(await status.evaluate(node => getComputedStyle(node).fontWeight), '700');
                    assert.equal(await status.evaluate(node => getComputedStyle(node).color), await page.locator('body').evaluate(node => getComputedStyle(node).color));
                    if (selected !== 'copilot') assert.equal(await status.locator('.setup-status-text').innerText(), 'Settings applied');
                    const selectedTab = page.locator('#provider-tab-' + selected);
                    assert.notEqual(await selectedTab.evaluate(node => getComputedStyle(node).backgroundColor), await page.locator('.provider-tabs [aria-selected=false]').first().evaluate(node => getComputedStyle(node).backgroundColor));
                    if (running) {
                        const colors = await selectedTab.evaluate(node => {
                            const swatch = document.createElement('span'); swatch.style.color = 'var(--accent)'; node.append(swatch);
                            const accent = getComputedStyle(swatch).color; swatch.remove();
                            return { accent, dot: getComputedStyle(node.querySelector('small'), '::before').backgroundColor };
                        });
                        assert.equal(colors.dot, colors.accent);
                    }
                    if (selected === 'codex' && !running) await page.screenshot({ path: join(tmpdir(), 'aum-settings-applied.png'), fullPage: true });
                    const primary = page.locator('#' + apply + '-apply');
                    assert.equal(await primary.getAttribute('data-action'), 'provider-toggle');
                    assert.equal(await primary.locator(running ? '.provider-stop' : '.provider-play').isVisible(), true);
                    await primary.click();
                    assert.ok(await page.evaluate(selected => window.messages.at(-1).action === 'provider-toggle' && window.messages.at(-1).options.provider === selected, selected));
                    if (selected !== 'copilot') {
                        const field = page.locator(selected === 'codex' ? '#disable-feedback' : '#claude-config-path');
                        if (selected === 'codex') await field.uncheck(); else await field.fill(claudeSetup.options.path + '.edited');
                        assert.equal(await page.locator('#' + apply + '-apply-label').innerText(), running ? 'Apply changes' : 'Update and start');
                        assert.equal(await primary.getAttribute('data-action'), apply + '-apply');
                        await primary.click();
                        assert.equal(await page.evaluate(() => window.messages.at(-1).action), apply + '-apply');
                        if (selected === 'codex') await field.check(); else await field.fill(claudeSetup.options.path);
                        assert.equal(await page.locator('#' + apply + '-apply-label').innerText(), running ? 'Stop collection' : 'Start collection', 'Reverting the draft restores the collection action.');
                    }
                    assert.equal(await page.locator('#' + apply + '-restore').isVisible(), true);
                }
            }
            assert.equal(await page.locator('[data-action=check-hook]').isEnabled(), true);
            await page.locator('#live').hover(); await page.locator('#live-details').waitFor({ state: 'visible' });
            const popup = await page.locator('#collection-state').evaluate(node => ({ size: parseFloat(getComputedStyle(node).fontSize), height: node.getBoundingClientRect().height }));
            assert.equal(popup.size, 12); assert.ok(popup.height <= 20, 'Live status is a compact label, not a metric-sized heading.');
            await page.mouse.move(0, 0);
            for (const panel of ['codex', 'claude']) {
                await page.evaluate(({ panel, setup, assistantSetup, claudeSetup }) => window.postMessage({ type: 'state', events: [], setupTab: panel, setup, assistantSetup, claudeSetup }, location.origin), { panel, setup, assistantSetup, claudeSetup });
                const picker = page.locator((panel === 'codex' ? '#setup-panel' : '#claude-panel') + ' .config-picker');
                const field = await picker.locator('input').boundingBox(), button = await picker.locator('button').boundingBox();
                assert.equal(Math.round(field.y + field.height), Math.round(button.y + button.height), 'File picker controls share a baseline.');
                assert.equal(field.height, button.height);
            }
            assert.equal(await page.locator('footer').evaluate(node => getComputedStyle(node).gap), '6px');
            await page.setViewportSize({ width: 390, height: 844 });
        }
        {
            const previous = await page.evaluate(() => window.latestSyntheticState);
            const options = { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false };
            await notify({ type: 'state', events: [], setupTab: 'codex', receiverRunning: true, setup: { revision: 999, options, baseline: options, managed: true, conflict: false, needsUpdate: true } });
            assert.equal(await page.locator('#setup-apply-label').innerText(), 'Apply changes');
            assert.equal(await page.locator('#setup-apply').getAttribute('data-action'), 'setup-apply');
            assert.equal(await page.locator('#setup-status .setup-status-text').innerText(), 'Apply changes to update this integration.');
            await notify(previous);
        }
        const setup = { revision: 1, managed: false, conflict: false,
            options: { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false } };
        await page.evaluate(setup => window.postMessage({ type: 'state', events: [], running: true, setupTab: 'codex', setup }, location.origin), setup);
        await page.locator('#setup-panel').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#setup-panel .setup-or').count(), 0);
        assert.equal(await page.locator('#setup-panel .provider-actions button.primary').count(), 1);
        assert.equal(await page.locator('#assistant-panel .setup-or').count(), 0);
        assert.equal(await page.locator('#dashboard-content').isVisible(), false);
        assert.equal(await page.locator('#receiver-label').innerText(), 'Stop collection');
        assert.equal(await page.locator('#live').getAttribute('data-running'), 'true');
        assert.equal(await page.locator('#receiver-stop').isVisible(), true);
        assert.equal(await page.locator('#setup-restore').isEnabled(), false);
        assert.equal(await page.locator('#hook-toggle').isEnabled(), false);
        await page.locator('[name=observation][value=files]').check();
        await page.locator('#disable-feedback').uncheck();
        await page.locator('#file-names').check(); await page.locator('#domain-names').check();
        await page.locator('#setup-apply').click();
        assert.ok(await page.evaluate(() => window.messages.some(message => message.action === 'setup-apply' && message.options.files && message.options.fileNames && message.options.domains && !message.options.disableFeedback)));
        await page.evaluate(setup => window.postMessage({ type: 'state', events: [], running: true, setupTab: 'codex', setup }, location.origin), setup);
        assert.equal(await page.locator('[name=observation][value=files]').isChecked(), true, 'Incoming activity does not discard unsaved form choices.');
        await page.evaluate(setup => window.postMessage({ type: 'state', events: [], running: true, setupTab: 'codex', setup: { ...setup, revision: 2, managed: true } }, location.origin), setup);
        await page.evaluate(setup => window.postMessage({ type: 'state', events: [], running: true, busy: true, setup: { ...setup, revision: 2, managed: true } }, location.origin), setup);
        await page.waitForFunction(() => document.getElementById('config-path').disabled);
        assert.equal(await page.locator('[name=observation][value=usage]').isEnabled(), false);
        await page.evaluate(setup => window.postMessage({ type: 'state', events: [], running: true, setupTab: 'codex', setup: { ...setup, revision: 2, managed: true } }, location.origin), setup);
        await page.locator('#setup-apply-label').filter({ hasText: 'Start collection' }).waitFor();
        assert.equal(await page.locator('#setup-restore').isEnabled(), true);
        assert.equal(await page.locator('#setup-panel .provider-actions button.primary').count(), 1);
        assert.equal(await page.locator('#hook-toggle').isEnabled(), true);
        await page.evaluate(setup => window.postMessage({ type: 'state', events: [], running: true, setupTab: 'codex', setup: { ...setup, revision: 2, managed: true, hook: 'installed' } }, location.origin), setup);
        await page.locator('#hook-badge').filter({ hasText: /^Configured$/ }).waitFor();
        assert.equal(await page.locator('#hook-toggle-label').innerText(), 'Remove hook');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Setup fits a narrow editor.');
        await page.setViewportSize({ width: 1400, height: 1100 });
        await page.locator('#live').hover();
        await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-setup-reviewed.png'), fullPage: true });
        await page.mouse.move(0, 0);
        await page.setViewportSize({ width: 390, height: 844 });
        assert.match(await page.locator('#hook-status').innerText(), /If target observations are missing/);
        assert.equal(await page.locator('#hook-toggle').getAttribute('data-running'), 'true');
        assert.equal(await page.locator('[data-action=check-hook]').innerText(), 'Check hook files');
        await page.locator('#hook-toggle').click();
        await notify({ type: 'state', events: [], setupTab: 'codex', setup: { ...setup, revision: 4, managed: true, hook: 'disabled' } });
        await page.locator('[name=observation][value=files]').check();
        await page.locator('#file-names').check(); await page.locator('#domain-names').check();
        await page.locator('#disable-feedback').uncheck(); await page.locator('#hook-toggle').click();
        assert.ok(await page.evaluate(() => {
            const draft = window.messages.findLast(message => message.action === 'hook-toggle').options;
            return draft.files && draft.fileNames && draft.domains && !draft.disableFeedback;
        }), 'Install hook sends the currently selected settings.');
        await notify({ type: 'state', events: [], running: true, setupTab: 'codex', setup: { ...setup, revision: 3, managed: true, conflict: true } });
        await page.waitForFunction(() => document.getElementById('setup-apply').disabled);
        assert.equal(await page.locator('#setup-restore').isEnabled(), false);
        assert.equal(await page.locator('#hook-toggle').isEnabled(), false);
        await page.evaluate(() => window.postMessage({ type: 'state', events: [], running: false, error: 'Access was denied. Check permissions, then retry.', errorId: 1, errorExpiresAt: Date.now() + 15000 }, location.origin));
        await page.locator('#error').waitFor({ state: 'visible' });
        assert.match(await page.locator('#error').innerText(), /Access was denied/);
        assert.equal(await page.locator('#receiver-toggle').isEnabled(), true);
        await page.evaluate(() => window.postMessage({ type: 'state', events: [], running: false }, location.origin));
        await page.locator('#error').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#live').getAttribute('data-running'), 'false');
        await page.evaluate(() => window.postMessage({ type: 'state', events: [], setupTab: 'copilot', assistantSetup: { managed: false, conflict: false, mode: 'editor', supported: ['editor'] } }, location.origin));
        await page.locator('#assistant-panel').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#assistant-mode option[value=agentHost]').isDisabled(), true);
        await page.locator('#assistant-apply').click();
        assert.ok(await page.evaluate(() => window.messages.some(message => message.action === 'assistant-apply' && message.options.mode === 'editor')));
        await page.evaluate(() => window.postMessage({ type: 'state', events: [], setupTab: 'copilot', assistantSetup: { managed: false, conflict: false, mode: 'editor', supported: [] } }, location.origin));
        await page.waitForFunction(() => document.getElementById('assistant-apply').disabled);
        assert.match(await page.locator('#assistant-status').innerText(), /does not provide/);
        {
            const setup = { revision: 9, managed: true, conflict: false, options: { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false } };
            const assistantSetup = { managed: true, conflict: false, mode: 'editor', supported: ['editor'] };
            await page.evaluate(({ setup, assistantSetup }) => window.postMessage({ type: 'state', events: [], setup, assistantSetup, setupTab: 'codex' }, location.origin), { setup, assistantSetup });
            await page.locator('#setup-panel').waitFor();
            const stoppedColour = await page.locator('#setup-apply').evaluate(node => getComputedStyle(node).backgroundImage);
            await page.evaluate(({ setup, assistantSetup }) => window.postMessage({ type: 'state', events: [], running: true, receiverRunning: true, setup, assistantSetup, setupTab: 'codex' }, location.origin), { setup, assistantSetup });
            await page.waitForFunction(() => document.getElementById('setup-apply').dataset.running === 'true');
            assert.notEqual(await page.locator('#setup-apply').evaluate(node => getComputedStyle(node).backgroundImage), stoppedColour);
            assert.equal(await page.locator('#setup-apply').evaluate(node => getComputedStyle(node).backgroundImage), await page.locator('#receiver-toggle').evaluate(node => getComputedStyle(node).backgroundImage));
            await page.locator('#disable-feedback').uncheck();
            await page.locator('#provider-tab-copilot').click();
            assert.ok(await page.evaluate(() => window.messages.some(message => message.action === 'setup-tab' && message.options.provider === 'copilot')));
            await page.evaluate(({ setup, assistantSetup }) => window.postMessage({ type: 'state', events: [], setup, assistantSetup, setupTab: 'copilot' }, location.origin), { setup, assistantSetup });
            await page.locator('#assistant-panel').waitFor(); assert.equal(await page.locator('#setup-panel').isVisible(), false);
            await page.locator('#provider-tab-copilot').focus(); await page.locator('#provider-tab-copilot').press('Home');
            assert.ok(await page.evaluate(() => window.messages.at(-1).action === 'setup-tab' && window.messages.at(-1).options.provider === 'codex'));
            await page.evaluate(({ setup, assistantSetup }) => window.postMessage({ type: 'state', events: [], setup, assistantSetup, setupTab: 'codex' }, location.origin), { setup, assistantSetup });
            await page.locator('#setup-panel').waitFor(); assert.equal(await page.locator('#disable-feedback').isChecked(), false, 'Switching tabs preserves unsaved provider settings.');
            await page.locator('#setup-apply').click();
            assert.equal(await page.evaluate(() => window.messages.at(-1).action), 'setup-apply', 'An edited form applies changes instead of starting with stale settings.');
        }
        {
            const now = Date.now() - 500;
            const events = [
                ...['codex', 'copilot', 'claude'].map(adapter => ({ id: adapter, adapter, kind: 'tool', timestamp: now, tool: 'synthetic_tool', outcome: 'success', durationMs: 5 })),
                { id: 'claude-model', adapter: 'claude', kind: 'model', timestamp: now, outcome: 'success', inputTokens: 180, outputTokens: 20, cachedTokens: 50 },
                { id: 'claude-request', adapter: 'claude', kind: 'api', timestamp: now, outcome: 'success' },
                { id: 'claude-decision', adapter: 'claude', kind: 'decision', timestamp: now, outcome: 'unknown', tool: 'Read', decision: 'approved' },
            ];
            await page.evaluate(events => window.postMessage({ type: 'state', events, running: true, receiverRunning: true, assistantRunning: true, claudeRunning: true }, location.origin), events);
            await page.locator('#source').selectOption('all');
            assert.equal(await page.locator('#calls').innerText(), '3'); assert.equal(await page.locator('#split-calls .provider-measurement').count(), 3);
            assert.equal(await page.locator('#split-calls .claude strong').innerText(), '1');
            await page.locator('#live').hover(); await page.locator('#live-details').waitFor({ state: 'visible' });
            assert.match(await page.locator('#live-details').innerText(), /Claude Code · 4 retained events · Collecting/);
            await page.locator('#source').selectOption('claude');
            assert.equal(await page.locator('#calls').innerText(), '1'); assert.equal(await page.locator('#tokens').innerText(), '200');
            assert.equal(await page.locator('#warnings').innerText(), '—'); assert.equal(await page.locator('#api-total').innerText(), '1');
            assert.equal(await page.locator('#spark-warnings rect').count(), 0, 'Unavailable Claude file observations do not draw zero-valued bars.');
            await notify({ type: 'state', events: events.filter(event => event.adapter === 'claude'), receiverRunning: false, assistantRunning: false, claudeRunning: true });
            await page.locator('#source').selectOption('all');
            assert.equal(await page.locator('#warnings').innerText(), '—');
            assert.equal(await page.locator('#spark-warnings rect').count(), 0, 'Combined view remains unavailable when only Claude has activity.');
            await notify({ type: 'state', events, receiverRunning: true, assistantRunning: true, claudeRunning: true });
            await page.locator('#source').selectOption('all');
            assert.equal(await page.locator('#warnings').innerText(), '0');
            assert.equal(await page.locator('#spark-warnings rect').count(), 15, 'Codex observations permit a measured zero.');
            await page.locator('#source').selectOption('claude');
            assert.equal(await page.locator('#approval-approved').innerText(), '1');
            const cards = await page.locator('.activity-summary>article').evaluateAll(nodes => nodes.map(node => ({ height: node.getBoundingClientRect().height, border: getComputedStyle(node).borderTopColor })));
            const spacing = await page.locator('.activity-summary').evaluate(node => node.nextElementSibling.getBoundingClientRect().top - node.getBoundingClientRect().bottom); assert.ok(spacing >= 16);
            assert.equal(cards.length, 3); assert.ok(cards.every(card => card.height === cards[0].height)); assert.equal(new Set(cards.map(card => card.border)).size, 3);
            const options = { path: '/synthetic/user/settings.json' };
            await page.evaluate(({ events, options }) => window.postMessage({ type: 'state', events, setupTab: 'claude', claudeSetup: { revision: 1, options, baseline: options, managed: false, conflict: false } }, location.origin), { events, options });
            await page.locator('#claude-panel').waitFor({ state: 'visible' });
            await page.locator('#claude-config-path').fill('/synthetic/other/settings.json'); await page.locator('#claude-apply').click();
            assert.equal(await page.evaluate(() => window.messages.at(-1).options.path), '/synthetic/other/settings.json');
            assert.equal(await page.evaluate(() => window.messages.at(-1).action), 'claude-apply');
            assert.ok(await page.evaluate(() => window.messages.some(m => m.type === 'draft' && m.panel === 'claude' && m.dirty)));
        }
        {
            const prefs = require('../out/preferences').defaults;
            const allLocales = require('node:fs').readdirSync(join(__dirname, '../media/locales')).filter(file => /^bundle\.l10n\..+\.json$/.test(file));
            for (const file of allLocales) {
                const locale = file.slice('bundle.l10n.'.length, -5); const messages = JSON.parse(await readFile(join(__dirname, '../media/locales', file), 'utf8'));
                await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], preferences: prefs, settingsOpen: false }, location.origin), prefs);
                await page.waitForFunction(() => document.getElementById('settings-panel').hidden);
                const selection = locale === 'pt-br' ? 'pt-BR' : locale === 'zh-cn' ? 'zh-CN' : locale;
                await page.evaluate(({ locale, selection, messages, prefs }) => window.postMessage({ type: 'state', events: [], locale, messages, preferences: { ...prefs, language: selection }, settingsOpen: true }, location.origin), { locale, selection, messages, prefs });
                await page.waitForFunction(text => document.getElementById('settings-title').textContent === text, messages.Settings);
                assert.equal(await page.locator('html').getAttribute('lang'), locale);
                assert.equal(await page.locator('#receiver-label').innerText(), messages['Start collection']);
                assert.equal(await page.locator('footer > span:last-child').innerText(), messages['Local monitoring']);
                assert.equal(await page.locator('#usage-diagnostics h2').innerText(), messages['Usage diagnostics']);
                assert.equal(await page.locator('#live').getAttribute('aria-label'), messages['Local monitoring inactive']);
                assert.equal(await page.locator('#notice-close').getAttribute('title'), messages['Dismiss notification']);
                assert.equal(await page.locator('#setup-panel .setup-or').count(), 0);
                assert.equal(await page.locator('.output-stat .activity-stat-icon').getAttribute('title'), messages['Output tokens']);
                assert.equal(await page.locator('#activity-input-recent').textContent(), messages['Recent: {0}'].replace('{0}', '—'));
                assert.equal(await page.locator('#setting-language').inputValue(), locale === 'pt-br' ? 'pt-BR' : locale === 'zh-cn' ? 'zh-CN' : locale);
            }
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', messages: {}, preferences: { ...prefs, theme: 'light' }, settingsOpen: false }, location.origin), prefs);
            await page.waitForFunction(() => document.body.dataset.colorTheme === 'light');
            assert.equal(await page.locator('body').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(244, 244, 244)');
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: { ...prefs, theme: 'dark' }, settingsOpen: false }, location.origin), prefs);
            await page.waitForFunction(() => document.body.dataset.colorTheme === 'dark');
            assert.equal(await page.locator('#metric-warnings').evaluate(node => getComputedStyle(node).borderTopColor), await page.locator('#metric-calls').evaluate(node => getComputedStyle(node).borderTopColor));
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: prefs, settingsOpen: true }, location.origin), prefs);
            await page.locator('#setting-maxEvents').fill('2000');
            await page.locator('[data-action=settings-apply]').click();
            assert.ok(await page.evaluate(() => window.messages.some(message => message.action === 'settings-apply' && message.options.maxEvents === 2000 && message.options.exportFormat === 'json')));
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: prefs, settingsOpen: true, busy: true }, location.origin), prefs);
            await page.waitForFunction(() => document.getElementById('setting-maxEvents').disabled);
            const noteFonts = await page.locator('#settings-panel .settings-info p').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fontSize));
            assert.equal(noteFonts.length, 3); assert.equal(new Set(noteFonts).size, 1);
            assert.equal(await page.locator('#settings-panel .settings-info > .icon').isVisible(), true);
            assert.equal(await page.locator('#settings-panel [data-action=settings-close]').count(), 1, 'Settings keeps its heading close control.');
            assert.equal(await page.locator('#settings-panel .setup-actions button').count(), 4);
            assert.notEqual(await page.locator('#settings-panel .settings-info').evaluate(node => getComputedStyle(node).backgroundColor), await page.locator('#settings-panel').evaluate(node => getComputedStyle(node).backgroundColor));
            await page.screenshot({ path: join(tmpdir(), 'aum-followups-settings.png'), fullPage: true });
            assert.equal(await page.locator('#setting-maxEvents').inputValue(), '2000', 'Incoming busy updates preserve the settings draft.');
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: prefs, running: true, receiverRunning: true, activeSince: Date.now() - 3661000, settingsOpen: false }, location.origin), prefs);
            await page.waitForFunction(() => /^Active 1:01:0[1-9]$/.test(document.getElementById('status').textContent));
            await page.locator('#live').focus();
            await page.locator('#live-details').waitFor({ state: 'visible' });
            assert.equal(await page.locator('.collection-summary').count(), 0);
            assert.match(await page.locator('#live-details').innerText(), /Local monitoring active/);
            const initial = await page.locator('#status').innerText();
            await page.waitForFunction(initial => document.getElementById('status').textContent !== initial, initial, { timeout: 3000 });
            assert.equal(await page.locator('#status').getAttribute('role'), 'timer');
        }
        await page.locator('#source').selectOption('all'); await page.locator('#query').fill(''); await page.locator('#session').selectOption('');
        // Every timestamp view uses the selected clock; incoming updates preserve an edited settings draft.
        const clockEvents = [{ id: 'clock-example', adapter: 'codex', kind: 'tool', tool: 'read_file', timestamp: new Date().setHours(13, 5, 0, 0), outcome: 'success' }];
        for (const [timeFormat, systemHourCycle, expected] of [['system', 'h23', /13:05:00/], ['system', 'h12', /1:05:00 PM/], ['12h', 'h23', /1:05:00 PM/], ['24h', 'h12', /13:05:00/]]) {
            await notify({ type: 'state', events: clockEvents, locale: 'en-US', systemHourCycle, preferences: { ...require('../out/preferences').defaults, timeFormat } });
            await page.waitForFunction(() => document.getElementById('recent').textContent.includes('read_file'));
            assert.match(await page.locator('#recent').innerText(), expected);
        }
        await notify({ type: 'state', events: [{ ...clockEvents[0], timestamp: new Date().setHours(0, 5, 0, 0) }], locale: 'en-US', preferences: { ...require('../out/preferences').defaults, timeFormat: '24h' } });
        await page.waitForFunction(() => document.getElementById('recent').textContent.includes('00:05:00'));
        await notify({ type: 'state', events: [], preferences: require('../out/preferences').defaults, settingsOpen: true });
        await page.locator('#setting-timeFormat').selectOption('12h');
        await notify({ type: 'state', events: [], preferences: require('../out/preferences').defaults, settingsOpen: true, busy: true });
        assert.equal(await page.locator('#setting-timeFormat').inputValue(), '12h');
        await notify({ type: 'state', events: [], preferences: require('../out/preferences').defaults, settingsOpen: true });
        await page.locator('[data-action=settings-apply]').click();
        assert.equal(await page.evaluate(() => window.messages.findLast(message => message.action === 'settings-apply').options.timeFormat), '12h');
        // A successful request can lack an HTTP status, and that label follows the locale.
        await notify({ type: 'state', events: [{ id: 'api-no-status', adapter: 'claude', kind: 'api',
            timestamp: Date.now(), outcome: 'success' }], locale: 'fr',
            messages: require('../media/locales/bundle.l10n.fr.json') });
        await page.locator('#source').selectOption('all');
        await page.locator('#query').fill('');
        await page.locator('#session').selectOption('');
        await page.waitForFunction(() => document.getElementById('api-total').textContent === '1');
        assert.equal(await page.locator('#api-errors').innerText(), '0');
        assert.equal(await page.locator('#api-unknown').innerText(), '0');
        assert.equal(await page.locator('#api-statuses li > .status-label').innerText(), require('../media/locales/bundle.l10n.fr.json')['Not reported']);
        assert.equal(await page.locator('#api-statuses li strong').innerText(), '1');
        const chip = await page.locator('#api-statuses li').evaluate(node => ({ height: node.getBoundingClientRect().height, border: getComputedStyle(node).borderTopWidth }));
        assert.ok(chip.height <= 28, 'HTTP response counts stay compact.'); assert.equal(chip.border, '0px');
        const missingStatusInfo = page.locator('#api-statuses .info-toggle');
        assert.equal(await page.locator('#api-statuses li').evaluate(node => node.firstElementChild.classList.contains('info')), true);
        await missingStatusInfo.focus();
        assert.equal(await page.locator('#http-unreported-help').isVisible(), true);
        assert.equal(await page.locator('#http-unreported-help').innerText(), require('../media/locales/bundle.l10n.fr.json')['No HTTP status code was supplied. The outcome is tracked separately.']);
        await missingStatusInfo.press('Escape');
        assert.equal(await page.locator('#http-unreported-help').isVisible(), false);
        await notify({ type: 'state', events: [{ id: 'api-replaced', adapter: 'claude', kind: 'api', timestamp: Date.now(), outcome: 'success' }] });
        await page.locator('#api-statuses .info-toggle').click();
        assert.equal(await page.locator('#http-unreported-help').isVisible(), true);
        await page.locator('[aria-controls=targets-help]').focus();
        assert.match(await page.locator('#targets-help').innerText(), /Outside and sensitive paths stay hidden even when enabled/);
        assert.match(await page.locator('#targets-help').innerText(), /Earlier names cannot be recovered/);
        await page.locator('[aria-controls=targets-help]').press('Escape');
        await page.locator('#api-statuses').screenshot({ path: join(tmpdir(), 'aum-compact-http-status.png') });
        await page.screenshot({ path: join(tmpdir(), 'aum-missing-http-status.png'), fullPage: true });
        // Capture the real dashboard using fictional fixtures and no provider accounts.
        await page.setViewportSize({ width: 1500, height: 1140 });
        const screenshotNow = new Date('2026-12-01T13:45:37').getTime(); await page.clock.setSystemTime(screenshotNow);
        const scene = { type: 'state', events: screenshotEvents(screenshotNow), demo: true, running: true, receiverRunning: true, assistantRunning: true, claudeRunning: true, enabledProviders: ['codex', 'copilot', 'claude'], locale: 'en', preferences: { ...require('../out/preferences').defaults, timeFormat: '24h' } };
        await notify(scene); await page.locator('#dashboard-content').waitFor({ state: 'visible' });
        await page.locator('#query').fill(''); await page.locator('#source').selectOption('all');
        const screenshotPath = process.env.AGENT_USAGE_METER_SCREENSHOT || join(tmpdir(), 'agent-usage-meter-synthetic.png');
        const variant = suffix => screenshotPath.replace(/(\.png)?$/, suffix + '.png');
        await page.mouse.move(0, 0); await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
        await page.screenshot({ path: screenshotPath, fullPage: true });
        const summary = await page.locator('#usage-diagnostics').boundingBox();
        const overviewHeight = Math.ceil(summary.y + summary.height + 14);
        await page.setViewportSize({ width: 1500, height: overviewHeight });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: variant('-overview'), clip: { x: 0, y: 0, width: 1500, height: overviewHeight } });
        await page.setViewportSize({ width: 1500, height: 1140 });
        await notify({ ...scene, preferences: { ...scene.preferences, theme: 'light' } });
        const contrast = await page.locator('#metric-calls').evaluate(card => {
            const luminance = color => {
                const rgb = color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; });
                return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
            };
            const background = luminance(getComputedStyle(card).backgroundColor);
            const probe = document.createElement('span'); probe.style.color = 'var(--link-end)'; card.append(probe);
            const endpoint = luminance(getComputedStyle(probe).color); probe.remove();
            const endpointContrast = (Math.max(endpoint, background) + 0.05) / (Math.min(endpoint, background) + 0.05);
            return [card.querySelector('h2'), card.querySelector('strong'), card.querySelector('p'), document.querySelector('#about-panel .inline-link')].map(node => {
                const foreground = luminance(getComputedStyle(node).color);
                return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
            }).concat(endpointContrast);
        });
        assert.ok(contrast.every(ratio => ratio >= 4.5), 'Light cards and About links retain readable text.');
        // Dashboard overrides must remain readable when the editor uses the opposite theme.
        const nativeStyle = await page.locator('html').getAttribute('style');
        const nativeClass = await page.locator('body').getAttribute('class');
        for (const [host, theme] of [['dark', 'light'], ['light', 'dark'], ['dark', 'system'], ['light', 'system']]) {
            await page.evaluate(host => {
                document.body.className = 'vscode-' + host;
                const palette = host === 'light' ? { foreground: '#333', descriptionForeground: '#626262', 'editor-background': '#fff', 'editorWidget-background': '#f7f7f7', 'editorHoverWidget-background': '#fff', 'editorHoverWidget-foreground': '#333' } :
                    { foreground: '#ddd', descriptionForeground: '#aaa', 'editor-background': '#1e1e1e', 'editorWidget-background': '#252525', 'editorHoverWidget-background': '#252525', 'editorHoverWidget-foreground': '#ddd' };
                for (const [key, value] of Object.entries(palette)) document.documentElement.style.setProperty('--vscode-' + key, value);
            }, host);
            await notify({ ...scene, preferences: { ...scene.preferences, theme } });
            if (theme === 'light' || (host === 'light' && theme === 'system')) {
                assert.equal(await page.locator('body').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(244, 244, 244)');
                const surfaces = await page.locator('article:not(.activity-stat), .inline-panel').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundColor));
                assert.ok(surfaces.length > 0 && surfaces.every(color => color === 'rgb(255, 255, 255)'), 'Light mode uses white cards on a soft gray page.');
            }
            await page.locator('#live').hover(); await page.locator('#live-details').waitFor({ state: 'visible' });
            const ratios = await page.evaluate(() => {
                const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
                const popup = document.getElementById('live-details');
                return [...popup.querySelectorAll('#collection-state, #status-meta > span'), document.getElementById('chart-tooltip')].map(node => {
                    const background = luminance(getComputedStyle(node.closest('#live-details') || node).backgroundColor), foreground = luminance(getComputedStyle(node).color);
                    return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
                });
            });
            assert.ok(ratios.length > 2 && ratios.every(ratio => ratio >= 4.5), 'Popup contrast with ' + theme + ' dashboard and ' + host + ' editor.');
            await page.keyboard.press('Escape'); await page.mouse.move(0, 0);
        }
        await page.evaluate(({ nativeStyle, nativeClass }) => {
            if (nativeStyle === null) document.documentElement.removeAttribute('style'); else document.documentElement.setAttribute('style', nativeStyle);
            if (nativeClass === null) document.body.removeAttribute('class'); else document.body.setAttribute('class', nativeClass);
        }, { nativeStyle, nativeClass });
        await notify({ ...scene, preferences: { ...scene.preferences, theme: 'light' } });
        await page.screenshot({ path: variant('-light'), fullPage: true });
        await page.setViewportSize({ width: 1500, height: 1140 });
        await page.emulateMedia({ forcedColors: 'active' });
        const forcedLinks = await page.locator('.about-links a, .about-actions .inline-link').evaluateAll(nodes => nodes.map(node => ({ background: getComputedStyle(node).backgroundImage, fill: getComputedStyle(node).webkitTextFillColor })));
        assert.ok(forcedLinks.every(style => style.background === 'none' && style.fill !== 'rgba(0, 0, 0, 0)'), 'Forced colours keep solid, visible link text.');
        await page.emulateMedia({ forcedColors: 'none' });
        assert.deepEqual(errors, []); assert.deepEqual(external, []);
        await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-dashboard-tested.png'), fullPage: true });
        console.log('PASS: dashboard rendering, measurements, filters, narrow layout, injection/origin guards and zero external requests.');
    } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
