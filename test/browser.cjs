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
const { targetPathDetails } = require('../out/target-path');
const { demoEvents, screenshotEvents } = require('./demo.cjs');
const { testModelRanking } = require('./model-ranking-browser.cjs');
const { testCollectionFreshness } = require('./freshness-browser.cjs');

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
            window.acquireVsCodeApi = () => ({ postMessage: message => { window.messages.push(message); if (['about', 'about-close'].includes(message.action)) window.postMessage({ ...window.latestSyntheticState, aboutOpen: message.action === 'about', settingsOpen: false, setupTab: undefined }, location.origin); }, getState: () => state, setState: value => { state = value; window.savedViewState = value; } });
        });
        const html = dashboardHtml({ css: origin + '/dashboard.css', js: origin + '/dashboard.js', chartjs: origin + '/activity-data.js', version: require('../package.json').version, cspSource: origin, nonce: 'synthetic-nonce' });
        await testModelRanking({ browser, html, origin });
        await testCollectionFreshness({ browser, html, origin });
        // Keep icons bounded before the webview stylesheet arrives.
        const startup = await browser.newPage({ viewport: { width: 1200, height: 900 }, javaScriptEnabled: false });
        let releaseStyles;
        const stylesPending = new Promise(resolve => { releaseStyles = resolve; });
        await startup.route(origin + '/dashboard.css', async route => { await stylesPending; await route.continue(); });
        await startup.route(origin + '/startup', route => route.fulfill({ body: html, contentType: 'text/html' }));
        try {
            await startup.goto(origin + '/startup', { waitUntil: 'commit' });
            await startup.locator('.brand-robot').waitFor({ state: 'attached' });
            const beforeStyles = await startup.locator('.brand-robot').boundingBox();
            assert.equal(beforeStyles.width, 48, 'The robot keeps its intrinsic width while CSS is pending.');
            assert.equal(beforeStyles.height, 48, 'The robot keeps its intrinsic height while CSS is pending.');
            const icons = await startup.locator('svg.icon').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
            assert.ok(icons.every(box => box.width <= 48 && box.height <= 48), 'Other icons also stay bounded without CSS.');
            releaseStyles();
            await startup.waitForLoadState('load');
            const afterStyles = await startup.locator('.brand-robot').boundingBox();
            assert.equal(afterStyles.width, 48); assert.equal(afterStyles.height, 48);
        } finally { releaseStyles(); await startup.close(); }
        await page.route(origin + '/index', route => route.fulfill({ body: html, contentType: 'text/html' }));
        await page.clock.install({ time: Date.now() });
        await page.goto(origin + '/index');
        await page.waitForFunction(() => window.messages.some(message => message.type === 'ready'));
        const notify = value => page.evaluate(value => new Promise(resolve => {
            window.addEventListener('message', () => resolve(), { once: true });
            window.postMessage(value, location.origin);
        }), { ...value, events: value.events.map(event => event.filePath ? { ...event, pathDetails: targetPathDetails(event.filePath, event.targetType === 'directory') } : event) });
        // Every integration reports its configuration status beside its own actions.
        const setupState = { type: 'state', events: [],
            setup: { revision: 1, managed: true, conflict: false, options: { path: '/synthetic/config.toml', files: false } },
            assistantSetup: { managed: true, conflict: false, mode: 'editor', supported: ['editor'] },
            claudeSetup: { revision: 1, managed: true, configured: true, conflict: false, options: { path: '/synthetic/settings.json' } },
            cursorSetup: { revision: 1, managed: true, configured: true, conflict: false, options: { path: '/synthetic/hooks.json', files: false } } };
        for (const [provider, statusId, stateKey] of [['codex', 'setup-status', 'setup'], ['copilot', 'assistant-status', 'assistantSetup'], ['claude', 'claude-setup-status', 'claudeSetup'], ['cursor', 'cursor-setup-status', 'cursorSetup']]) {
            for (const theme of ['dark', 'light']) {
                await notify({ ...setupState, setupTab: provider, preferences: { ...require('../out/preferences').defaults, theme } });
                const status = page.locator('#' + statusId);
                assert.equal(await status.innerText(), 'Settings applied', provider + ' has its own applied status.');
                assert.equal(await status.evaluate(node => node.nextElementSibling.classList.contains('provider-actions')), true, provider + ' status immediately precedes its Apply/Restore actions.');
                assert.equal(await status.evaluate(node => node.closest('.hook-card') === null), true, 'Integration status is separate from hook status.');
                for (const width of [390, 1400]) {
                    await page.setViewportSize({ width, height: 1100 });
                    if (provider === 'codex') {
                        const emphasis = await page.locator('#codex-hook-consent strong').evaluate(node => {
                            const inline = getComputedStyle(node); const paragraph = getComputedStyle(node.parentElement);
                            return { inline: [inline.fontSize, inline.fontFamily, inline.lineHeight], paragraph: [paragraph.fontSize, paragraph.fontFamily, paragraph.lineHeight], weight: Number(inline.fontWeight) };
                        });
                        assert.deepEqual(emphasis.inline, emphasis.paragraph, 'The option label keeps the paragraph font in ' + theme + ' at ' + width + 'px.');
                        assert.ok(emphasis.weight >= 600, 'The option label remains bold.');
                    }
                    const panel = status.locator('..');
                    assert.equal(await panel.evaluate(node => node.scrollWidth > node.clientWidth), false, provider + ' setup fits at ' + width + 'px.');
                    const restoration = panel.locator('fieldset.setup-restoration');
                    assert.equal(await restoration.count(), 1, provider + ' has the same restoration section.');
                    assert.equal(await restoration.locator('legend').innerText(), 'Settings and restoration');
                    assert.equal(await restoration.evaluate(node => node.classList.contains('setup-info')), false);
                    const statusBox = await status.boundingBox();
                    const actionsBox = await panel.locator('.provider-actions').boundingBox();
                    assert.ok(statusBox.y + statusBox.height <= actionsBox.y, provider + ' status does not overlap its controls.');
                }
            }
            await notify({ ...setupState, setupTab: provider, [stateKey]: { ...setupState[stateKey], conflict: true } });
            assert.equal(await page.locator('#' + statusId).evaluate(node => node.classList.contains('setup-applied')), false, 'A configuration conflict cannot retain the applied success style.');
            assert.notEqual(await page.locator('#' + statusId).innerText(), 'Settings applied');
        }
        // Overview interactions keep source-qualified sessions and collector state separate.
        const overviewNow = await page.evaluate(() => Date.now());
        const sharedSession = '1'.repeat(24);
        const observation = (id, adapter, kind, extra = {}) => ({ id, adapter, kind, session: sharedSession, timestamp: overviewNow - 1000, outcome: 'success', ...extra });
        const overviewEvents = [observation('a', 'codex', 'tool', { timestamp: overviewNow - 10000 }), observation('b', 'codex', 'tool', { outcome: 'error' }),
            observation('c', 'codex', 'model', { inputTokens: 1000, outputTokens: 100 }), observation('d', 'codex', 'file'),
            observation('e', 'cursor', 'tool', { outcome: 'unknown' }), observation('f', 'claude', 'api', { session: '2'.repeat(24), httpStatus: 503 }),
            observation('g', 'copilot', 'model', { session: '3'.repeat(24), inputTokens: 0, outputTokens: 0 })];
        const overviewState = { ...setupState, events: overviewEvents, running: true, receiverRunning: true, assistantRunning: true, claudeRunning: true,
            cursorRunning: false, enabledProviders: ['codex', 'copilot', 'claude', 'cursor'], preferences: require('../out/preferences').defaults };
        await notify(overviewState);
        assert.equal(await page.locator('#session-rows tr').count(), 4);
        assert.ok(await page.locator('.session-bar').count() > 0);
        const headerTops = await page.locator('.session-table th').evaluateAll(nodes => nodes.map(node => {
            const range = document.createRange(); range.selectNodeContents(node.firstChild); return range.getBoundingClientRect().top;
        }));
        assert.ok(headerTops.every(top => Math.abs(top - headerTops[0]) < 1), 'Column titles share their first header line.');
        const axisBox = await page.locator('#session-time-range').boundingBox(), timelineBox = await page.locator('.session-timeline').first().boundingBox();
        assert.ok(Math.abs(axisBox.x - timelineBox.x) < 1 && Math.abs(axisBox.width - timelineBox.width) < 1, 'Header dates and row timelines share endpoints.');
        const nameBox = await page.locator('.session-select').first().boundingBox(), tokensBox = await page.locator('.session-token-reading').first().boundingBox();
        const seenBox = await page.locator('.session-seen').first().boundingBox(), meterBox = await page.locator('.session-token-meter').first().boundingBox();
        assert.ok(Math.abs(nameBox.y - tokensBox.y) < 1, 'Session and token values share their first line.');
        assert.ok(Math.abs(seenBox.y + seenBox.height / 2 - meterBox.y - meterBox.height / 2) < 1, 'Session times and token bars share their second line.');
        assert.equal(await page.locator('.freshness-caption').count(), 0);
        const tableFonts = await page.evaluate(() => {
            const size = selector => getComputedStyle(document.querySelector(selector)).fontSize;
            return [size('.session-select'), size('.session-token-reading'), size('#recent td'), size('.session-seen'), size('.session-table th')];
        });
        assert.equal(tableFonts[0], tableFonts[2]); assert.equal(tableFonts[1], tableFonts[2], 'Session values match the other table cells.');
        assert.equal(tableFonts[3], tableFonts[4], 'Secondary session text matches table header size.');
        assert.equal(await page.locator('.session-timeline').first().evaluate(node => {
            const baseline = Number(node.querySelector('.session-baseline').getAttribute('y1'));
            return [...node.querySelectorAll('.session-axis-mark')].every(mark => Math.max(Number(mark.getAttribute('y1')), Number(mark.getAttribute('y2'))) <= baseline);
        }), true, 'Timeline end marks rise above the baseline only.');
        assert.equal(await page.locator('.freshness-row').count(), 4);
        assert.equal(await page.locator('.freshness-heatmap rect').count(), 96);
        assert.equal(await page.locator('#outcome-all').innerText(), '7');
        assert.equal(await page.locator('#outcome-error').innerText(), '2');
        assert.equal(await page.locator('#outcome-unknown').innerText(), '1');
        assert.equal(await page.locator('#outcome-success').innerText(), '3');
        assert.equal(await page.locator('#outcome-other').innerText(), '1');
        assert.equal(await page.locator('[data-outcome=other] span').innerText(), 'Other');
        const categoryCount = await page.locator('[data-outcome]:not([data-outcome=all]) strong').allTextContents();
        assert.equal(categoryCount.reduce((sum, value) => sum + Number(value), 0), 7);
        const baseline = await page.locator('.session-timeline').first().evaluate(node => node.getBoundingClientRect().y + Number(node.querySelector('.session-baseline').getAttribute('y1')) / 32 * node.getBoundingClientRect().height);
        assert.ok(Math.abs(baseline - meterBox.y - meterBox.height) < 1, 'The timeline baseline aligns with the token meter bottom.');
        await page.locator('[data-outcome=success]').click();
        assert.equal(await page.locator('#recent tr').count(), 3);
        assert.equal(await page.evaluate(() => window.savedViewState.outcome), 'success');
        await page.locator('[data-outcome=other]').click();
        assert.equal(await page.locator('#recent tr').count(), 1);
        assert.equal(await page.locator('#calls').innerText(), '0');
        assert.equal(await page.locator('#empty').innerText(), 'No tool calls match the current filters.');
        assert.equal(await page.evaluate(() => window.savedViewState.outcome), 'other');
        await page.locator('[data-outcome=all]').click();
        assert.ok((await page.locator('.session-token-reading').allTextContents()).includes('0 / 0'), 'Reported zero remains a measurement.');
        const freshnessCounts = () => page.locator('.freshness-heatmap rect title').allTextContents().then(values => values.map(value => value.split('Observations:').at(-1)));
        const beforeOutcome = await freshnessCounts();
        const beforeAge = await page.locator('.freshness-seen').first().innerText();
        await page.clock.fastForward(2000);
        assert.notEqual(await page.locator('.freshness-seen').first().innerText(), beforeAge, 'Freshness ages advance without new events.');
        await page.locator('[data-outcome="error"]').click();
        assert.equal(await page.locator('#recent tr').count(), 2); assert.equal(await page.locator('#calls').innerText(), '1');
        assert.equal(await page.locator('#api-errors').innerText(), '1', 'HTTP failures do not trust a contradictory success flag.');
        assert.deepEqual(await freshnessCounts(), beforeOutcome, 'Failure filters do not filter collector freshness.');
        assert.equal(await page.evaluate(() => window.savedViewState.outcome), 'error');
        await page.locator('[data-outcome="unknown"]').click();
        assert.equal(await page.locator('#recent tr').count(), 1, 'Targets and sessions are not unknown completions.');
        await page.locator('[data-outcome="all"]').click();
        await page.locator('button.session-select').filter({ hasText: 'Codex' }).press('Enter');
        assert.equal(await page.locator('#session').inputValue(), JSON.stringify(['codex', sharedSession]));
        await notify(overviewState);
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.sessionKey), JSON.stringify(['codex', sharedSession]), 'Live updates preserve keyboard focus on a session.');
        assert.equal(await page.locator('#calls').innerText(), '2');
        assert.equal(await page.locator('#session-rows tr').count(), 1);
        assert.equal(await page.locator('.freshness-row').count(), 4);
        await page.locator('#source').selectOption('cursor');
        assert.equal(await page.locator('#calls').innerText(), '1'); assert.equal(await page.locator('#tokens').innerText(), '—');
        await page.locator('[data-outcome="error"]').click();
        assert.equal(await page.locator('#recent tr').count(), 0); assert.equal(await page.locator('#session-empty').isVisible(), true);
        await page.locator('[data-outcome="all"]').click(); await page.locator('#source').selectOption('all');
        for (const theme of ['dark', 'light']) {
            await notify({ ...overviewState, preferences: { ...overviewState.preferences, theme } });
            for (const width of [390, 1400]) {
                await page.setViewportSize({ width, height: 1100 });
                assert.equal(await page.locator('.insights-grid').evaluate(node => node.scrollWidth > node.clientWidth), false, 'Overview stays within the dashboard at ' + width + 'px.');
                assert.equal(await page.locator('body').evaluate(node => node.scrollWidth > innerWidth), false);
            }
        }
        // Pagination and reset controls preserve independent filters and live-update state.
        const pagedEvents = Array.from({ length: 19 }, (_, index) => observation('page-' + index, index % 2 ? 'cursor' : 'codex', 'tool', { session: String(index).padStart(24, '0'), timestamp: overviewNow - index * 1000 }));
        pagedEvents.push(observation('no-session', 'claude', 'file', { session: undefined }));
        const pagedState = { ...overviewState, events: pagedEvents };
        await notify(pagedState);
        assert.equal(await page.locator('#session-rows tr').count(), 8);
        assert.equal(await page.locator('#session-page').innerText(), 'Page 1 of 3');
        assert.equal(await page.locator('#session-unassigned').innerText(), 'Observations without a session: 1');
        const missingBox = await page.locator('#session-unassigned').boundingBox(), paginationBox = await page.locator('#session-pagination').boundingBox();
        assert.ok(Math.abs(missingBox.y + missingBox.height / 2 - paginationBox.y - paginationBox.height / 2) < 1, 'Coverage and pagination share one footer row.');
        assert.equal(await page.locator('#session-overview .scroll').evaluate(node => node.scrollHeight > node.clientHeight), false);
        assert.equal(await page.locator('#session-previous').isDisabled(), true);
        await page.locator('#session-next').click();
        const secondPage = await page.locator('#session-rows button').evaluateAll(nodes => nodes.map(node => node.dataset.sessionKey));
        assert.equal(await page.locator('#session-coverage').innerText(), '9-16 of 19');
        await notify(pagedState);
        assert.equal(await page.locator('#session-page').innerText(), 'Page 2 of 3');
        assert.deepEqual(await page.locator('#session-rows button').evaluateAll(nodes => nodes.map(node => node.dataset.sessionKey)), secondPage);
        await page.locator('#session-next').click();
        assert.equal(await page.locator('#session-rows tr').count(), 3);
        assert.equal(await page.locator('#session-next').isDisabled(), true);
        assert.equal(await page.evaluate(() => document.activeElement.id), 'session-previous');
        await notify({ ...pagedState, events: pagedEvents.slice(0, 2) });
        assert.equal(await page.locator('#session-pagination').isVisible(), false);
        assert.equal(await page.locator('#session-rows tr').count(), 2);
        await notify(pagedState);
        await page.locator('#session-next').click();
        const filterGeometry = () => page.locator('#query, #session, #source').evaluateAll(nodes => nodes.map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return { x: x + window.scrollX, y: y + window.scrollY, width, height }; }));
        const initialFilterGeometry = await filterGeometry();
        await page.locator('#query').fill('read_file');
        assert.equal(await page.locator('#query-clear').isVisible(), true);
        assert.deepEqual(await filterGeometry(), initialFilterGeometry, 'Search clearing uses reserved space like the dropdown filters.');
        await page.locator('#query-clear').press('Enter');
        assert.equal(await page.locator('#query').inputValue(), '');
        assert.equal(await page.evaluate(() => window.savedViewState.query), '');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'query');
        assert.equal(await page.locator('#query-clear').isVisible(), false);
        assert.deepEqual(await filterGeometry(), initialFilterGeometry);
        assert.equal(await page.locator('#query-clear path').getAttribute('d'), await page.locator('#source-clear path').getAttribute('d'), 'Search and dropdown clearing use the same Bootstrap glyph.');
        await page.locator('#source').selectOption('cursor');
        assert.deepEqual(await filterGeometry(), initialFilterGeometry, 'Showing a clear control must not resize or move the global filters.');
        assert.equal(await page.locator('#session-page').innerText(), 'Page 1 of 2');
        assert.equal(await page.locator('#source-clear').isVisible(), true);
        await page.locator('#source-clear').press('Enter');
        assert.equal(await page.locator('#source').inputValue(), 'all');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'source');
        assert.equal(await page.locator('#source-clear').isVisible(), false);
        assert.deepEqual(await filterGeometry(), initialFilterGeometry, 'Clearing a source keeps every filter in place.');
        await page.locator('#session-rows button').first().click();
        assert.deepEqual(await filterGeometry(), initialFilterGeometry, 'Selecting a session keeps every filter in place.');
        assert.equal(await page.locator('#session-clear').isVisible(), true);
        await page.locator('#session-clear').click();
        assert.equal(await page.locator('#session').inputValue(), '');
        assert.equal(await page.locator('#session-rows tr').count(), 8);
        assert.equal(await page.locator('#session-clear').isVisible(), false);
        assert.deepEqual(await filterGeometry(), initialFilterGeometry, 'Clearing a session keeps every filter in place.');
        for (const id of ['session', 'source']) {
            const select = page.locator('#' + id), reset = page.locator('#' + id + '-clear');
            await select.selectOption({ index: 1 });
            const selectBox = await select.boundingBox(), resetBox = await reset.boundingBox();
            assert.ok(resetBox.x > selectBox.x && resetBox.x + resetBox.width < selectBox.x + selectBox.width, 'The clear icon is inside the dropdown border.');
            assert.ok(resetBox.y >= selectBox.y && resetBox.y + resetBox.height <= selectBox.y + selectBox.height);
            await reset.click();
        }
        await page.locator('#chart-window').selectOption('60');
        assert.equal(await page.locator('#chart-window-clear').count(), 0, 'Only global filters have clear controls.');
        assert.equal(await page.locator('#chart-window').inputValue(), '60');
        assert.equal(await page.evaluate(() => window.savedViewState.chartMinutes), 60);
        await page.locator('#chart-window').selectOption('15');
        assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'chart-window', options: { minutes: 15 } });
        assert.equal(await page.evaluate(() => window.savedViewState.session), '');
        assert.equal(await page.evaluate(() => window.savedViewState.source), 'all');
        assert.equal(await page.locator('#session-overview').evaluate(node => node.previousElementSibling?.id), 'recent-observations');
        // Configured, paused, collecting and historical-only rows use independent state.
        await notify({ ...overviewState, events: [], running: false, receiverRunning: false, assistantRunning: false, claudeRunning: false, cursorRunning: false, enabledProviders: ['cursor'] });
        assert.equal(await page.locator('[data-provider=codex] .freshness-status').innerText(), 'Stopped');
        assert.equal(await page.locator('[data-provider=cursor] .freshness-status').innerText(), 'Paused');
        assert.equal(await page.locator('.freshness-seen').filter({ hasText: 'No retained activity' }).count(), 4);
        await notify({ type: 'state', events: [], preferences: overviewState.preferences });
        assert.equal(await page.locator('.freshness-row').count(), 0);
        assert.equal(await page.locator('#freshness-empty').isVisible(), true);
        await notify({ type: 'state', events: [observation('old', 'codex', 'tool', { timestamp: overviewNow - 7200000 })], preferences: overviewState.preferences });
        assert.equal(await page.locator('[data-provider=codex] .freshness-status').innerText(), 'Not configured');
        assert.equal(await page.locator('.heat-observed').count(), 0);
        assert.notEqual(await page.locator('.freshness-seen').innerText(), 'No retained activity');
        await page.setViewportSize({ width: 1400, height: 1100 });
        for (const theme of ['dark', 'light']) {
            await notify({ ...overviewState, preferences: { ...overviewState.preferences, theme } });
            assert.equal(await page.locator('#outcome-filter-label').innerText(), 'Filter by outcome');
            const outcomeFonts = await page.evaluate(() => {
                const reference = getComputedStyle(document.getElementById('chart-window')).fontSize;
                const values = [...document.querySelectorAll('.outcome-buttons button, .outcome-buttons strong')].map(node => getComputedStyle(node).fontSize);
                return { reference, values };
            });
            assert.ok(outcomeFonts.values.every(size => size === outcomeFonts.reference), 'Outcome labels and counts match the chart dropdown text size.');
            const controlBox = await page.locator('.outcome-controls').boundingBox(), barBox = await page.locator('#outcome-distribution').boundingBox();
            const buttonsBox = await page.locator('.outcome-buttons').boundingBox();
            assert.ok(barBox.x >= buttonsBox.x + buttonsBox.width && barBox.x - buttonsBox.x - buttonsBox.width <= 16, 'The distribution starts after the filters.');
            assert.ok(Math.abs(barBox.x + barBox.width - controlBox.x - controlBox.width) < 1, 'The bar reaches the right edge of the filter row.');
            const headingBox = await page.locator('.outcome-heading').boundingBox(), helpBox = await page.locator('.outcome-heading .info-toggle').boundingBox();
            await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-outcome-' + theme + '.png'), clip: { x: controlBox.x, y: headingBox.y, width: controlBox.width, height: controlBox.y + controlBox.height - headingBox.y } });
            const filterBox = await page.locator('.filters').boundingBox(), navBox = await page.locator('nav').boundingBox();
            assert.ok(Math.abs((headingBox.y - filterBox.y - filterBox.height) - (filterBox.y - navBox.y - navBox.height)) < 1, 'Outcome and search labels have the same gap from the controls above them.');
            assert.ok(helpBox.y >= headingBox.y && helpBox.y + helpBox.height <= headingBox.y + headingBox.height, 'Help sits on the label line.');
            const failureBox = await page.locator('.outcome-segment.error').boundingBox();
            assert.ok(Math.abs(failureBox.height - barBox.height) < 1 && Math.abs(failureBox.y - barBox.y) < 1, 'All segments share the track height.');
            const distribution = await page.locator('#outcome-distribution').evaluate(node => {
                const failure = node.querySelector('.error'); const width = node.getBoundingClientRect().width;
                return { specified: parseFloat(failure.style.width), rendered: failure.getBoundingClientRect().width / width * 100 };
            });
            assert.ok(Math.abs(distribution.specified - distribution.rendered) < 0.1, 'Rendered widths follow the visual floor allocation.');
            await page.setViewportSize({ width: 390, height: 1100 });
            await page.locator('.outcome-heading .info-toggle').click();
            const help = await page.locator('#outcome-help').boundingBox();
            assert.ok(help.x >= 0 && help.x + help.width <= 390, 'Outcome help stays inside a narrow viewport.');
            await page.locator('.outcome-heading .info-toggle').click();
            await page.setViewportSize({ width: 1400, height: 1100 });
            const selectedBackgrounds = [];
            for (const name of ['all', 'error', 'unknown']) {
                await page.locator('[data-outcome="' + name + '"]').click();
                selectedBackgrounds.push(await page.locator('[data-outcome="' + name + '"]').evaluate(node => getComputedStyle(node).backgroundColor));
            }
            assert.equal(new Set(selectedBackgrounds).size, 3, 'Selected outcomes have distinct theme-aware backgrounds.');
            await page.locator('[data-outcome="all"]').click();
            for (const width of [390, 1400]) {
                await page.setViewportSize({ width, height: 1100 });
                await notify({ type: 'state', events: [], aboutOpen: true, preferences: { ...overviewState.preferences, theme } });
                const about = await page.locator('#about-panel').boundingBox();
                const content = await page.locator('#about-panel>p,#about-panel>ul').evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return { x: box.x, right: box.right }; }));
                assert.ok(content.every(box => box.x - about.x >= 15 && about.x + about.width - box.right >= 15), 'About keeps consistent inner padding.');
                assert.equal(await page.locator('#about-panel').evaluate(node => node.scrollWidth > node.clientWidth), false);
                assert.equal(await page.locator('body').evaluate(node => node.scrollWidth > innerWidth), false);
            }
        }
        // Keep the remaining scenarios independent of these setup drafts.
        await page.reload();
        await page.waitForFunction(() => window.messages.some(message => message.type === 'ready'));
        const notification = { type: 'state', events: [], notice: 'Settings applied.', noticeId: 1, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000) };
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
            const applied = { ...notification, notice: 'Configuration applied. Press Ctrl+Shift+P, then run Developer: Reload Window.', noticeId: 20 + ['codex', 'copilot', 'claude'].indexOf(provider),
                noticeProvider: provider, noticeExpiresAt: await page.evaluate(() => Date.now() + 15000), setupTab: provider,
                setup: { revision: 1, managed: true, conflict: false, options: { path: '/synthetic/config.toml', files: false } },
                assistantSetup: { managed: true, conflict: false, mode: 'editor', supported: ['editor'] },
                claudeSetup: { revision: 1, managed: true, configured: true, conflict: false, options: { path: '/synthetic/settings.json' } } };
            await notify(applied);
            const status = page.locator('#' + statusId);
            assert.equal(await status.isVisible(), false, 'The timed notice replaces the stable status.');
            assert.equal(await page.locator('#' + statusId + '-notice #notice').isVisible(), true, 'Setup uses one inline notification.');
            assert.equal(await page.locator('#notice-text').innerText(), applied.notice);
            assert.deepEqual(await page.locator('#notice-text strong').allTextContents(), ['Ctrl+Shift+P', 'Developer: Reload Window']);
            const restart = { codex: 'setup-restart', copilot: 'assistant-restart', claude: 'claude-restart' }[provider];
            assert.deepEqual(await page.locator('#' + restart + ' strong').allTextContents(), ['Ctrl+Shift+P', 'Developer: Reload Window']);
            assert.equal(await page.locator('#' + restart).evaluate(node => getComputedStyle(node).fontSize === getComputedStyle(node.querySelector('strong')).fontSize), true);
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
            assert.equal(await page.locator('.robot-mouth').evaluate(icon => getComputedStyle(icon).fill), theme === 'vscode-high-contrast' ? color : 'rgb(239, 229, 232)');
            const face = await page.locator('.robot-face').evaluate(icon => getComputedStyle(icon).fill);
            if (theme === 'vscode-high-contrast') assert.equal(face, await page.locator('body').evaluate(body => getComputedStyle(body).backgroundColor));
            else assert.match(face, /meter-face/);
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
        assert.equal(summaryFonts.length, 3); assert.ok(summaryFonts.every(value => value.code === value.metric), 'TC, IT and OT match the activity reading text size.');
        assert.equal(await page.locator('.header-status .info-toggle').count(), 0);
        assert.equal(await page.locator('.spark').count(), 6); assert.ok(await page.locator('.spark rect').count() > 0);
        assert.equal(await page.locator('#tool-pie .pie-slice').count(), 3);
        assert.match(await page.locator('#pie-legend').innerText(), /read_file/);
        {
            const previous = await page.evaluate(() => window.latestSyntheticState);
            const ringNow = await page.evaluate(() => Date.now());
            for (const count of [8, 10, 11, 101]) {
                const groups = Array.from({ length: count }, (_, i) => ({ tool: 'synthetic_tool_' + i, calls: i % 3 + 1 }));
                const events = groups.flatMap(({ tool, calls }, i) => Array.from({ length: calls }, (_, j) => ({ id: 'ring-' + i + '-' + j, adapter: 'codex', kind: 'tool', tool, timestamp: ringNow, outcome: 'success' })));
                await notify({ ...previous, events });
                assert.equal(await page.locator('#tool-pie .pie-slice').count(), Math.min(count, 10));
                const values = await page.locator('#pie-legend li > span:last-child').allTextContents();
                assert.equal(values.reduce((total, value) => total + Number(value), 0), events.length, 'Every tool call contributes to the ring.');
                const other = page.locator('#pie-legend li').filter({ hasText: /^Other/ });
                assert.equal(await other.count(), count > 10 ? 1 : 0, 'Show all tools up to ten, then aggregate the smaller groups.');
                if (count > 10) {
                    const largest = groups.map(group => group.calls).sort((a, b) => b - a).slice(0, 9).reduce((sum, value) => sum + value, 0);
                    assert.equal(Number(await other.locator('span').last().innerText()), events.length - largest);
                    assert.equal(await page.locator('#tool-pie .slice-other').count(), 1);
                } else {
                    const colors = await page.locator('#tool-pie .pie-slice').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).stroke));
                    assert.equal(new Set(colors).size, count, 'Each tool has its own ring color.');
                }
                const circumference = await page.locator('#tool-pie .pie-slice').evaluateAll(nodes => nodes.reduce((sum, node) => sum + Number(node.getAttribute('stroke-dasharray').split(' ')[0]), 0));
                assert.ok(Math.abs(circumference - 2 * Math.PI * 57) < 0.000001, 'Ring segments cover all calls without dropping small tools.');
            }
            await notify(previous);
        }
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
                const cell = row.locator('td').nth(7); assert.equal(await cell.innerText(), text);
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
                { id: 'tool-zero', adapter: 'claude', kind: 'tool', timestamp: now, tool: 'Measured', outcome: 'success', toolInputBytes: 0, toolOutputBytes: 32 },
                { id: 'tool-unknown', adapter: 'codex', kind: 'tool', timestamp: now, tool: 'Missing', outcome: 'unknown' },
                { id: 'tokens-full', adapter: 'codex', kind: 'model', timestamp: now, model: 'request-model', outcome: 'unknown', inputTokens: 20000, outputTokens: 500 },
                { id: 'tokens-zero', adapter: 'claude', kind: 'model', timestamp: now, outcome: 'success', inputTokens: 0, outputTokens: 0 },
                { id: 'tokens-partial', adapter: 'copilot', kind: 'model', timestamp: now, outcome: 'unknown', outputTokens: 10 },
                { id: 'tokens-api', adapter: 'claude', kind: 'api', timestamp: now, outcome: 'success', inputTokens: 999, httpStatus: 200 }
            ];
            await notify({ type: 'state', events, locale: 'en', messages: {} });
            const tokenCell = id => page.locator('#recent tr[data-observation-id="' + id + '"] td').nth(5);
            assert.equal(await page.locator('#recent-tokens-header').isVisible(), true);
            assert.equal(await page.locator('#recent tr[data-observation-id="tokens-api"] td').nth(6).innerText(), 'HTTP 200');
            for (const [id, value] of [['tokens-full', '20K / 500'], ['tokens-zero', '0 / 0'], ['tokens-partial', '— / 10'], ['tokens-api', '—'], ['tool-zero', '—']]) assert.equal(await tokenCell(id).innerText(), value);
            assert.equal(await tokenCell('tokens-full').getAttribute('title'), 'Input tokens: 20,000 · Output tokens: 500');
            await tokenCell('tokens-full').focus(); assert.equal(await tokenCell('tokens-full').evaluate(cell => cell === document.activeElement), true);
            const headers = page.locator('#tools').locator('..').locator('thead th');
            for (const index of [3, 7, 8]) assert.equal(await headers.nth(index).isVisible(), true);
            await page.locator('#query').fill('Measured');
            assert.equal(await headers.nth(3).isVisible(), false);
            assert.equal(await headers.nth(7).isVisible(), true, 'An explicit zero is a size measurement.');
            assert.equal(await page.locator('#tools td').nth(7).innerText(), '0');
            assert.equal(await page.locator('#recent-tokens-header').isVisible(), false);
            await page.locator('#query').fill('Missing');
            assert.equal(await headers.nth(3).isVisible(), true);
            for (const index of [7, 8]) assert.equal(await headers.nth(index).isVisible(), false);
            await page.locator('#query').fill(''); await notify(previous);
        }
        {
            const previous = await page.evaluate(() => window.latestSyntheticState), now = Date.now();
            const events = [
                { id: 'diag-before', adapter: 'claude', kind: 'model', session: 'diag-session', timestamp: now - 2000, model: 'example-model', inputTokens: 100, outputTokens: 10, reasoningTokens: 4, firstTokenMs: 25, cachedTokens: 80, cacheWriteTokens: 10, costUsdMicros: 500 },
                { id: 'diag-compaction', adapter: 'claude', kind: 'compaction', session: 'diag-session', timestamp: now - 1000, compactionCount: 1, compactionType: 'auto', preTokens: 100, postTokens: 20, outcome: 'success' },
                { id: 'diag-after', adapter: 'claude', kind: 'model', session: 'diag-session', timestamp: now, model: 'example-model', inputTokens: 100, outputTokens: 10, reasoningTokens: 2, firstTokenMs: 75, cachedTokens: 20, cacheWriteTokens: 30, costUsdMicros: 500 },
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
            assert.equal(await page.locator('#reasoning-total').innerText(), '6');
            assert.equal(await page.locator('#reasoning-detail').innerText(), '2 of 3 responses');
            assert.equal(await page.locator('#reasoning-share').getAttribute('aria-valuenow'), '30');
            assert.equal(await page.locator('#cache-trend .cache-point').count() >= 1, true);
            assert.match(await page.locator('#latency-diagnostics').innerText(), /Time to first token.*Samples: 2.*50 ms.*75 ms/s);
            const timingBars = page.locator('#latency-diagnostics li');
            assert.equal(await timingBars.nth(0).locator('.latency-median').evaluate(node => node.style.width), '11%');
            assert.equal(await timingBars.nth(1).locator('.latency-median').evaluate(node => node.style.width), '100%');
            assert.equal(await timingBars.nth(2).locator('.latency-median').evaluate(node => node.style.width), '50%');
            assert.equal(await timingBars.nth(2).locator('.latency-p95').evaluate(node => node.style.left), '75%');
            assert.equal(await page.locator('#cache-point-detail').isVisible(), false);
            const cachePoint = page.locator('#cache-trend .cache-point').first(); await cachePoint.focus();
            assert.match(await page.locator('#cache-point-detail').innerText(), /Claude Code.*Cache read/);
            await notify({ type: 'state', events, locale: 'en', messages: {} });
            assert.equal(await page.locator('#cache-trend .cache-point').first().evaluate(node => node === document.activeElement), true);

            const compactionInfo = page.locator('[aria-controls=compaction-help]');
            await compactionInfo.click();
            assert.equal(await page.locator('#compaction-help').isVisible(), true);
            assert.equal(await compactionInfo.locator('.icon').count(), 1);
            assert.match(await page.locator('#compaction-help').innerText(), /Counters show increases after a baseline/);
            await compactionInfo.press('Escape');
            assert.equal(await page.locator('#compaction-help').isVisible(), false);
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
            assert.equal(await page.locator('#input-trend-help').isVisible(), false);
            await page.locator('[aria-controls=input-trend-help]').click();
            assert.match(await page.locator('#input-trend-help').innerText(), /maximum.*all retained.*current filters.*120 recent.*cached input.*context-window/);
            await page.locator('[aria-controls=input-trend-help]').press('Escape');
            await page.locator('#response-diagnostics details').evaluate(node => { node.open = true; });
            assert.match(await page.locator('#compactions').innerText(), /80%.*20%/s);
            assert.match(await page.locator('#compaction-outcomes').innerText(), /success: 1/);
            assert.equal(await page.locator('#compaction-outcomes li').count(), 1, 'Zero outcome categories do not add noise.');
            assert.match(await page.locator('#latency-diagnostics').innerText(), /100 ms/);
            const sizeCells = await page.locator('#tools tr').first().locator('td').allInnerTexts();
            assert.deepEqual(sizeCells.slice(-2), ['32', '1,024']);
            await page.locator('#source').selectOption('codex');
            assert.equal(await page.locator('#cache-ratio').innerText(), '—'); assert.equal(await page.locator('#reported-cost').innerText(), '—'); assert.equal(await page.locator('#compaction-total').innerText(), '—');
            assert.equal(await page.locator('#reasoning-share').isVisible(), false);
            assert.equal(await page.locator('#cache-trend .cache-point').count(), 0);
            assert.equal(await page.locator('#compaction-outcomes').isVisible(), false);
            assert.equal(await page.locator('#reasoning-detail').innerText(), 'No measured responses');
            assert.equal(await page.locator('#latency-diagnostics .latency-track:visible').count(), 0, 'Missing durations do not draw zero-value bars.');
            await page.locator('#source').selectOption('all');
            await page.locator('#response-diagnostics details').evaluate(node => { node.open = false; });
            await notify({ type: 'state', events: [{ id: 'timing-only', adapter: 'copilot', kind: 'model', timestamp: now, model: 'timing-only-model', reasoningTokens: 3, firstTokenMs: 0 }], locale: 'en', messages: {} });
            const timingOnly = page.locator('#models tr').filter({ hasText: 'timing-only-model' });
            assert.equal(await timingOnly.locator('td').nth(2).innerText(), '0 of 1');
            assert.equal(await timingOnly.locator('td').nth(2).getAttribute('title'), '0 of 1 responses');
            assert.equal(await timingOnly.locator('td').nth(3).innerText(), '—');
            assert.equal(await timingOnly.locator('td').nth(5).innerText(), '3');
            assert.equal(await timingOnly.locator('td').nth(6).innerText(), '0 ms / 0 ms');
            const zeroTiming = page.locator('#latency-diagnostics li').last();
            assert.equal(await zeroTiming.locator('.latency-track').isVisible(), true, 'A measured zero remains a measurement.');
            assert.equal(await zeroTiming.locator('.latency-median').evaluate(node => node.style.width), '0%');
            assert.match(await zeroTiming.innerText(), /0 ms.*0 ms/s);
            assert.equal(await page.locator('#reasoning-share').isVisible(), false);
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
        assert.equal(await page.locator('.about-support > span').innerText(), 'Support the project');
        assert.equal(await page.locator('.about-support a').innerText(), 'Star on GitHub');
        assert.equal(await page.locator('.about-support a').getAttribute('href'), 'https://github.com/tekkidev/aum-vscode');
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
        const beforeEscape = await page.evaluate(() => window.latestSyntheticState);
        await page.evaluate(() => { window.forwardedEscapes = 0; for (const type of ['keydown', 'keyup']) window.addEventListener(type, event => { if (event.key === 'Escape') window.forwardedEscapes++; }); });
        for (const [view, action] of [[{ settingsOpen: true }, 'settings-close'], [{ setupTab: 'codex' }, 'setup-close'], [{ setupTab: 'copilot' }, 'setup-close'], [{ setupTab: 'claude' }, 'setup-close'], [{ aboutOpen: true }, 'about-close']]) {
            await notify({ type: 'state', events: [], preferences: require('../out/preferences').defaults, ...view });
            const count = await page.evaluate(() => window.messages.length);
            const forwarded = await page.evaluate(() => window.forwardedEscapes);
            await page.locator('[data-action="' + action + '"]').focus();
            await page.keyboard.down('Escape');
            assert.equal(await page.evaluate(() => window.messages.length), count, 'A confirmation must wait until Escape is released.');
            await page.keyboard.up('Escape');
            const sent = await page.evaluate(count => window.messages.slice(count), count);
            assert.equal(sent.at(-1).action, action);
            assert.equal(await page.evaluate(() => window.forwardedEscapes), forwarded, 'Handled Escape must not reach the editor and dismiss its discard dialog.');
            if (action !== 'about-close') assert.equal(sent[0].type, 'draft', 'Escape reports the draft before requesting the same close action as the button.');
        }
        await notify({ type: 'state', events: [], settingsOpen: true });
        await page.locator('#live').focus();
        await page.locator('#live-details').waitFor({ state: 'visible' });
        let escapeCount = await page.evaluate(() => window.messages.length);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#live-details').isVisible(), false);
        assert.equal(await page.evaluate(() => window.messages.length), escapeCount, 'The first Escape dismisses the nested info popover.');
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => window.messages.at(-1).action), 'settings-close');
        await notify({ type: 'state', events: [], settingsOpen: true, busy: true });
        escapeCount = await page.evaluate(() => window.messages.length);
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => window.messages.length), escapeCount, 'Busy panels keep the same disabled close behavior.');
        await notify({ type: 'state', events: [], settingsOpen: true });
        await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })));
        assert.equal(await page.evaluate(() => window.messages.length), escapeCount, 'Escape during text composition does not close a panel.');
        await notify(beforeEscape);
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
        assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'chart-window', options: { minutes: 60 } });
        {
            const previous = await page.evaluate(() => window.latestSyntheticState);
            const restored = await browser.newPage();
            try {
                await restored.addInitScript(() => { window.acquireVsCodeApi = () => ({ getState: () => undefined, setState() {}, postMessage() {} }); });
                await restored.route(origin + '/restored', route => route.fulfill({ body: html, contentType: 'text/html' }));
                await restored.goto(origin + '/restored');
                const restoredState = { ...previous, preferences: require('../out/preferences').defaults, chartMinutes: 60 };
                await restored.evaluate(value => window.postMessage(value, location.origin), restoredState);
                await restored.waitForFunction(() => document.getElementById('chart-window').value === '60');
                assert.equal(await restored.locator('#chart .chart-hit').count(), 60, 'A recreated webview restores the saved selection over the default.');
                await restored.locator('#chart-window').selectOption('30');
                await restored.evaluate(value => window.postMessage(value, location.origin), restoredState);
                assert.equal(await restored.locator('#chart-window').inputValue(), '30', 'A delayed unchanged host state does not undo a new selection.');
            } finally { await restored.close(); }
        }
        await page.locator('#chart-window').selectOption('15');
        await page.locator('h1').click();
        await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-dashboard.png'), fullPage: true });
        await page.locator('#query').fill('docs.example.test');
        assert.equal(await page.locator('#domains tr').count(), 1); assert.equal(await page.locator('#calls').innerText(), '0');
        await page.locator('#query').fill('run_tests');
        assert.equal(await page.locator('#calls').innerText(), '24');
        await page.locator('#query').fill('');
        await send([{ id: 'test', kind: 'tool', adapter: 'codex', timestamp: Date.now(), tool: '<img src=x onerror=alert(1)>', outcome: 'unknown' },
            { id: 'status-injection', kind: 'file', adapter: 'codex', timestamp: Date.now(), fileCategory: '<img src=x onerror=alert(1)>', filePath: '<img src=x onerror=alert(1)>', outcome: 'unknown' }]);
        await page.waitForFunction(() => document.getElementById('calls').textContent === '1');
        assert.equal(await page.locator('#tools img').count(), 0);
        assert.equal(await page.locator('#recent img').count(), 0);
        assert.equal(await page.locator('#targets img').count(), 0);
        assert.ok((await page.locator('#recent .event-status.neutral').allTextContents()).includes('<img src=x onerror=alert(1)>'));
        assert.match(await page.locator('#tools').innerText(), /<img src=x/);
        assert.equal(await page.locator('#tokens').innerText(), '—');
        await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { origin: 'https://example.test', data: { type: 'state', events: [] } })));
        assert.equal(await page.locator('#calls').innerText(), '1');
        {
            const now = Date.now(); const event = { id: 'copilot:child', adapter: 'copilot', kind: 'tool', timestamp: now, tool: 'synthetic_tool', outcome: 'success', durationMs: 10 };
            const request = { id: 'copilot:request', adapter: 'copilot', kind: 'model', timestamp: now, model: 'synthetic-model', outcome: 'success', inputTokens: 20000, outputTokens: 500 };
            const spans = [{ id: 'parent', trace: 'trace', service: 'editor-assistant', name: 'invoke_agent', start: now - 20, end: now, kind: 0, outcome: 'success' },
                { id: 'request', parent: 'parent', trace: 'trace', service: 'editor-assistant', name: 'chat synthetic-model', start: now - 20, end: now - 10, kind: 0, outcome: 'success' },
                { id: 'child', parent: 'parent', trace: 'trace', service: 'editor-assistant', name: 'execute_tool synthetic_tool', start: now - 10, end: now, kind: 0, outcome: 'error' },
                { id: 'orphan', parent: 'absent', trace: 'trace', service: 'editor-assistant', name: '<img src=x onerror=alert(1)>', start: now - 10, end: now, kind: 0, outcome: 'unknown' }];
            await notify({ type: 'state', events: [event, request], spans, locale: 'en', messages: {} });
            await page.locator('#source').selectOption('copilot'); await page.waitForFunction(() => document.getElementById('calls').textContent === '1');
            assert.equal(await page.locator('#sessions').innerText(), '0'); assert.equal(await page.locator('#warnings').innerText(), '—');
            await page.locator('#traces summary').click(); await page.locator('.span-row').first().waitFor(); assert.equal(await page.locator('.span-row').count(), 4);
            assert.match(await page.locator('#traces').innerText(), /parent not received/); assert.equal(await page.locator('#traces img').count(), 0);
            assert.equal(await page.locator('#traces').isVisible(), true);
            assert.equal(await page.locator('#traces .span-tokens').innerText(), '20K input · 500 output');
            assert.equal(await page.locator('#traces .span-tokens').getAttribute('title'), 'Input tokens: 20,000 · Output tokens: 500');
            const linked = page.locator('#traces button[data-span-id="request"]');
            await linked.focus(); await linked.press('Enter');
            assert.equal(await page.evaluate(() => document.activeElement.dataset.observationId), request.id);
            await notify({ type: 'state', events: [event, request], spans, locale: 'en', messages: {} });
            assert.equal(await page.evaluate(() => document.activeElement.dataset.observationId), request.id, 'The linked observation keeps focus after refresh.');
            await page.locator('#traces button[data-span-id="request"]').focus();
            await notify({ type: 'state', events: [event, request], spans, locale: 'en', messages: {} });
            assert.equal(await page.evaluate(() => document.activeElement.dataset.spanId), 'request', 'Trace buttons keep focus after refresh.');
            await page.locator('#query').fill('synthetic_tool');
            assert.equal(await page.locator('#traces button[data-span-id="request"]').count(), 0, 'No link points to a filtered-out row.');
            assert.equal(await page.locator('#traces .span-tokens').count(), 1, 'Trace context remains independent of activity filters.');
            await page.locator('#query').fill('');
            await notify({ type: 'state', events: [event], spans, locale: 'en', messages: {} });
            assert.equal(await page.locator('#traces .span-tokens').count(), 0, 'Pruned measurements are not reconstructed from timing.');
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
            assert.equal(await page.locator('#activity-calls-max').innerText(), '7');
            assert.equal(await page.locator('#activity-input-max').innerText(), '600');
            assert.equal(await page.locator('#activity-output-max').innerText(), '70');
            assert.equal(await page.locator('#api-total').innerText(), '3'); assert.equal(await page.locator('#api-errors').innerText(), '1'); assert.equal(await page.locator('#api-unknown').innerText(), '1');
            assert.equal(await page.locator('#approval-approved').innerText(), '2'); assert.equal(await page.locator('#approval-denied').innerText(), '1');
            assert.equal(await page.locator('#api-statuses tr').count(), 3);
            const heights = await page.locator('.filters input,.filters select').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
            assert.ok(heights.every(height => height === heights[0]));
            assert.match(await page.locator('.robot-shell').getAttribute('fill'), /meter-shell/); assert.match(await page.locator('.robot-visor').getAttribute('fill'), /meter-visor/);
            await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-combined.png'), fullPage: true });
            await page.locator('#source').selectOption('codex'); assert.equal(await bars(), 3); assert.equal(await page.locator('#activity-input-max').innerText(), '100'); assert.equal(await page.locator('#activity-calls-max').innerText(), '3'); assert.equal(await page.locator('.metric-split:visible').count(), 0);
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
        assert.equal(await page.locator('#activity-input-max').innerText(), '200');
        assert.equal(await page.locator('#activity-output-max').innerText(), '20');
        assert.equal(await page.locator('#activity-input-recent').innerText(), '—');
        assert.equal(await page.locator('#activity-output-recent').innerText(), '—');
        assert.ok(Number(await page.locator('#chart').getAttribute('data-token-max')) < 300, 'Incomplete token buckets do not distort the visible axis.');
        assert.equal(await page.locator('.activity-summary .activity-stat').count(), 3);
        for (const key of ['calls', 'input', 'output']) {
            for (const [reading, label] of [['max', 'Max'], ['recent', 'Recent']]) {
                const element = page.locator('#activity-' + key + '-' + reading);
                const value = await element.innerText();
                assert.equal(await element.getAttribute('title'), label + ': ' + value);
                assert.equal(await element.getAttribute('aria-label'), label + ': ' + value);
                assert.equal(await element.getAttribute('role'), 'img');
                assert.equal(await element.locator('svg[aria-hidden=true]').count(), 1);
                await element.focus(); assert.equal(await element.evaluate(node => document.activeElement === node), true);
            }
        }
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
                assert.equal(bounds.length, 4);
                const columns = width > 1000 ? 4 : width > 480 ? 2 : 1;
                assert.equal(new Set(bounds.map(box => box.top)).size, 4 / columns, 'Responsive provider rows at ' + width);
                assert.ok(bounds.every(box => box.height === bounds[0].height), 'Equal provider tab heights at ' + width);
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
            await notify({ type: 'state', events: [], preferences: prefs });
            await page.locator('#source').selectOption('all'); await page.locator('#query').fill('');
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
                assert.equal(await page.locator('#footer-monitoring').innerText(), messages['Local monitoring']);
                assert.equal(await page.locator('#codex-hook-consent strong').textContent(), messages['Also observe supported tool targets']);
                assert.equal(await page.locator('#codex-hook-consent').textContent(), messages["Applying settings installs the file-observation hook if {0} is selected. This adds a PostToolUse helper to hooks.json beside config.toml and requires Node.js 20+ and hook review and trust in Codex. It does not inspect shell-internal access or block tools."].replace('{0}', messages['Also observe supported tool targets']));
                assert.equal(await page.locator('#codex-hook-consent strong').evaluate(node => {
                    const inline = getComputedStyle(node); const paragraph = getComputedStyle(node.parentElement);
                    return inline.fontSize === paragraph.fontSize && inline.fontFamily === paragraph.fontFamily && inline.lineHeight === paragraph.lineHeight && Number(inline.fontWeight) >= 600;
                }), true, 'The translated option label keeps the paragraph font in ' + locale + '.');
                assert.equal(await page.locator('#recent-tokens-header').textContent(), messages['Tokens (in/out)']);
                assert.equal(await page.locator('#cursor-panel strong').innerText(), messages['Start a new Cursor chat after applying or restoring.']);
                assert.ok(Number(await page.locator('#cursor-panel strong').evaluate(element => getComputedStyle(element).fontWeight)) >= 600);
                assert.deepEqual(await page.locator('#settings-panel .settings-group legend').allTextContents(), ['General', 'Limits', 'Monitoring'].map(key => messages[key]));
                assert.equal(await page.locator('#settings-limits p').innerText(), messages['Row limits affect display only. Totals and exports use all retained activity.']);
                assert.equal(await page.locator('#event-limit-range').innerText(), '(' + (1000).toLocaleString(locale) + '-' + (20000).toLocaleString(locale) + ')');
                await notify({ type: 'state', events: [{ id: 'synthetic-sensitive-target', adapter: 'codex', kind: 'file', timestamp: Date.now(), outcome: 'unknown', fileCategory: 'sensitive-pattern' }], locale, messages, preferences: { ...prefs, language: selection }, settingsOpen: true });
                assert.equal(await page.locator('#targets .target-warning').getAttribute('title'), messages['Matches a sensitive-path pattern']);
                assert.equal(await page.locator('#targets .target-warning').getAttribute('aria-label'), messages['Matches a sensitive-path pattern']);
                assert.equal(await page.locator('#usage-diagnostics h2').innerText(), messages['Usage diagnostics']);
                assert.equal(await page.locator('#cache-trend-heading').innerText(), messages['Cache read over time']);
                assert.equal(await page.locator('#response-diagnostics h2').innerText(), messages['Response details']);
                assert.equal(await page.locator('#latency-diagnostics li').last().locator('.latency-name > span').first().innerText(), messages['Time to first token']);
                assert.equal(await page.locator('#reasoning-share').getAttribute('aria-label'), messages['Reasoning share of measured output']);
                assert.equal(await page.locator('#live').getAttribute('aria-label'), messages['Local monitoring inactive']);
                assert.equal(await page.locator('#notice-close').getAttribute('title'), messages['Dismiss notification']);
                assert.equal(await page.locator('#setup-panel .setup-or').count(), 0);
                assert.equal(await page.locator('.output-stat .activity-stat-icon').getAttribute('title'), messages['Output tokens']);
                assert.equal(await page.locator('#activity-input-recent .activity-stat-value').textContent(), '—');
                for (const key of ['calls', 'input', 'output']) {
                    for (const [reading, label] of [['max', 'Max: {0}'], ['recent', 'Recent: {0}']]) {
                        const element = page.locator('#activity-' + key + '-' + reading);
                        const expected = messages[label].replace('{0}', await element.locator('.activity-stat-value').textContent());
                        assert.equal(await element.getAttribute('title'), expected);
                        assert.equal(await element.getAttribute('aria-label'), expected);
                    }
                }
                assert.equal(await page.locator('#setting-language').inputValue(), locale === 'pt-br' ? 'pt-BR' : locale === 'zh-cn' ? 'zh-CN' : locale);
            }
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', messages: {}, preferences: { ...prefs, theme: 'light' }, settingsOpen: false }, location.origin), prefs);
            await page.waitForFunction(() => document.body.dataset.colorTheme === 'light');
            assert.equal(await page.locator('body').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(244, 244, 244)');
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: { ...prefs, theme: 'dark' }, settingsOpen: false }, location.origin), prefs);
            await page.waitForFunction(() => document.body.dataset.colorTheme === 'dark');
            assert.equal(await page.locator('#metric-warnings').evaluate(node => getComputedStyle(node).borderTopColor), await page.locator('#metric-calls').evaluate(node => getComputedStyle(node).borderTopColor));
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: prefs, settingsOpen: true }, location.origin), prefs);
            const eventLimit = page.locator('#setting-maxEvents');
            assert.equal(await eventLimit.locator('..').innerText(), 'Event limit (1,000-20,000)');
            const applyCount = () => page.evaluate(() => window.messages.filter(message => message.action === 'settings-apply').length);
            const initialApplyCount = await applyCount();
            for (const value of ['999', '20001', '', '1500.5']) {
                await eventLimit.fill(value);
                await page.locator('[data-action=settings-apply]').click();
                assert.equal(await applyCount(), initialApplyCount, 'Invalid event limits never reach the extension host.');
                assert.equal(await eventLimit.getAttribute('aria-invalid'), 'true');
                assert.equal(await eventLimit.evaluate(node => node === document.activeElement), true, 'Validation focuses the event-limit field.');
                assert.ok(await eventLimit.evaluate(node => node.validationMessage.length > 0));
                assert.equal(await eventLimit.inputValue(), value, 'Validation preserves the draft for correction.');
            }
            for (const value of ['1000', '1500', '20000']) {
                await eventLimit.fill(value);
                await page.locator('[data-action=settings-apply]').click();
                assert.equal(await eventLimit.getAttribute('aria-invalid'), null);
                assert.equal(await page.evaluate(() => window.messages.findLast(message => message.action === 'settings-apply').options.maxEvents), Number(value));
            }
            await page.locator('#setting-maxEvents').fill('20001');
            await page.locator('[data-action=settings-apply]').click();
            for (const theme of ['dark', 'light']) {
                await notify({ type: 'state', events: [], locale: 'en', preferences: { ...prefs, theme }, settingsOpen: true });
                await page.setViewportSize({ width: 1200, height: 1140 });
                await page.locator('#settings-panel').screenshot({ path: join(tmpdir(), 'agent-usage-meter-event-limit-' + theme + '.png') });
            }
            await page.locator('#setting-maxEvents').fill('2000');
            assert.equal(await page.locator('#setting-tableRowLimit').inputValue(), '100');
            await page.locator('#setting-tableRowLimit').fill('125');
            await page.locator('#setting-showStatusBarOnStartup').check();
            await page.locator('[data-action=settings-apply]').click();
            assert.ok(await page.evaluate(() => window.messages.some(message => message.action === 'settings-apply' && message.options.maxEvents === 2000 && message.options.tableRowLimit === 125 && message.options.exportFormat === 'json' && message.options.showStatusBarOnStartup === true)));
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: prefs, settingsOpen: true, busy: true }, location.origin), prefs);
            await page.waitForFunction(() => document.getElementById('setting-maxEvents').disabled);
            const noteFonts = await page.locator('#settings-panel .settings-info p').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fontSize));
            assert.equal(noteFonts.length, 3); assert.equal(new Set(noteFonts).size, 1);
            assert.equal(await page.locator('#settings-panel .settings-info > .icon').isVisible(), true);
            assert.equal(await page.locator('#settings-panel [data-action=settings-close]').count(), 1, 'Settings keeps its heading close control.');
            assert.equal(await page.locator('#settings-panel .setup-actions button').count(), 4);
            assert.notEqual(await page.locator('#settings-panel .settings-info').evaluate(node => getComputedStyle(node).backgroundColor), await page.locator('#settings-panel').evaluate(node => getComputedStyle(node).backgroundColor));
            for (const theme of ['dark', 'light']) {
                await notify({ type: 'state', events: [], preferences: { ...prefs, theme }, settingsOpen: true, busy: true });
                for (const width of [360, 1200]) {
                    await page.setViewportSize({ width, height: 1140 });
                    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Table settings fit narrow panels.');
                    assert.equal(await page.locator('#startup-note').count(), 0, 'Startup has one concise label.');
                    assert.equal(await page.locator('.startup-setting').innerText(), 'Show Agent Usage Meter icon in the status bar on startup');
                    assert.equal(await page.locator('.startup-setting').evaluate(node => getComputedStyle(node).borderTopWidth), '1px', 'A divider separates startup from the fields.');
                    const fields = await page.locator('#settings-panel .settings-group').evaluateAll(groups => groups.map(group => [...group.querySelectorAll('input,select')].map(field => ({ id: field.id, x: field.getBoundingClientRect().x, width: field.getBoundingClientRect().width }))));
                    assert.deepEqual(fields.map(group => group.map(field => field.id.replace('setting-', ''))), [['theme', 'language', 'timeFormat', 'defaultSource', 'chartMinutes', 'exportFormat', 'showStatusBarOnStartup'], ['retentionDays', 'maxEvents', 'tableRowLimit'], ['port', 'claudePort', 'cursorPort', 'latencyWarningMs']]);
                    for (let group = 1; group < fields.length; group++) for (let column = 0; column < 3; column++) {
                        assert.ok(Math.abs(fields[0][column].x - fields[group][column].x) < 1, 'Settings groups share column alignment.');
                        assert.ok(Math.abs(fields[0][column].width - fields[group][column].width) < 1, 'Settings controls share column widths.');
                    }
                }
                await page.locator('#settings-panel').screenshot({ path: join(tmpdir(), 'agent-usage-meter-table-settings-' + theme + '.png') });
            }
            await page.screenshot({ path: join(tmpdir(), 'aum-followups-settings.png'), fullPage: true });
            assert.equal(await page.locator('#setting-maxEvents').inputValue(), '2000', 'Incoming busy updates preserve the settings draft.');
            await page.evaluate(prefs => window.postMessage({ type: 'state', events: [], locale: 'en', preferences: prefs, running: true, receiverRunning: true, activeSince: Date.now() - 3661000, settingsOpen: false }, location.origin), prefs);
            await page.waitForFunction(() => /^Active 1:01:0[1-9]$/.test(document.getElementById('active-time').textContent));
            await page.locator('#live').focus();
            await page.locator('#live-details').waitFor({ state: 'visible' });
            assert.equal(await page.locator('.collection-summary').count(), 0);
            assert.match(await page.locator('#live-details').innerText(), /Local monitoring active/);
            const initial = await page.locator('#active-time').innerText();
            await page.waitForFunction(initial => document.getElementById('active-time').textContent !== initial, initial, { timeout: 3000 });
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
        assert.equal(await page.locator('#api-statuses tr td').first().innerText(), require('../media/locales/bundle.l10n.fr.json')['Not reported']);
        assert.equal(await page.locator('#api-statuses tr td').last().innerText(), '1');
        const missingStatus = page.locator('#api-statuses tr td').first();
        assert.equal(await missingStatus.getAttribute('title'), require('../media/locales/bundle.l10n.fr.json')['No HTTP status code was supplied. The outcome is tracked separately.']);
        await missingStatus.focus(); assert.ok((await missingStatus.getAttribute('aria-label')).includes(await missingStatus.getAttribute('title')));
        await notify({ type: 'state', events: [{ id: 'api-replaced', adapter: 'claude', kind: 'api', timestamp: Date.now(), outcome: 'success' }] });
        await page.locator('[aria-controls=targets-help]').focus();
        await page.locator('[aria-controls=targets-help]').press('Escape');
        const beforeTargetLinks = await page.evaluate(() => window.latestSyntheticState);
        for (const help of ['targets-help', 'domains-help', 'chart-help']) {
            await page.locator('#query').focus();
            const toggle = page.locator('[aria-controls=' + help + ']');
            await toggle.hover();
            const trigger = await toggle.boundingBox();
            const popup = page.locator('#' + help);
            const content = await popup.boundingBox();
            assert.ok(content.y >= 0 && content.y + content.height <= await page.evaluate(() => innerHeight), 'The popup fits vertically in the viewport.');
            await page.mouse.move(trigger.x + trigger.width / 2, content.y < trigger.y ? trigger.y - 3 : trigger.y + trigger.height + 3, { steps: 5 });
            await page.clock.fastForward(250);
            assert.equal(await popup.isVisible(), true, 'A popup remains open while the pointer pauses in its gap.');
            await page.mouse.move(content.x + content.width / 2, content.y + content.height / 2, { steps: 10 });
            await page.clock.fastForward(250);
            assert.equal(await popup.isVisible(), true, 'Hovering the popup cancels delayed closure.');
            const link = popup.locator('[data-target-focus]');
            if (await link.count()) {
                await link.click();
                assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'setup-tab', options: { provider: 'codex' } });
            }
            await toggle.press('Escape'); await page.locator('#query').focus(); await page.mouse.move(0, 0);
            await page.clock.fastForward(250); assert.equal(await popup.isVisible(), false);
        }
        for (const [help, field, enabled] of [['targets-help', 'file-names', true], ['domains-help', 'domain-names', true], ['targets-help', 'file-names', false]]) {
            await notify({ type: 'state', events: [], locale: 'en', messages: {}, preferences: { ...require('../out/preferences').defaults, theme: field === 'domain-names' ? 'light' : 'dark' } });
            await page.locator('#query').focus();
            await page.locator('[aria-controls=' + help + ']').focus();
            await page.keyboard.press('Tab');
            const link = page.locator('#' + help + ' [data-target-focus]');
            assert.equal(await link.evaluate(node => node === document.activeElement), true, 'The settings shortcut is reachable by keyboard.');
            assert.equal(await page.locator('#' + help).getAttribute('role'), 'dialog');
            assert.match(await link.evaluate(node => getComputedStyle(node).backgroundImage), /^linear-gradient/);
            assert.equal(await link.evaluate(node => getComputedStyle(node).borderTopWidth), '0px');
            await page.locator('#' + help).screenshot({ path: join(tmpdir(), 'aum-' + help + '-' + field + '.png') });
            await page.keyboard.press('Enter');
            assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'setup-tab', options: { provider: 'codex' } });
            await notify({ type: 'state', events: [], setupTab: 'codex', setup: { revision: enabled ? 15 : 16, managed: true, conflict: false, options: { path: '/synthetic/config.toml', files: enabled, fileNames: false, domains: false } } });
            assert.equal(await page.evaluate(() => document.activeElement.id || document.activeElement.value), enabled ? field : 'files');
            assert.equal(await page.locator('#file-names').isChecked(), false, 'Opening target settings does not grant consent.');
            assert.equal(await page.locator('#domain-names').isChecked(), false);
            assert.equal(await page.locator('[name=observation][value=files]').isChecked(), enabled);
        }
        await notify(beforeTargetLinks);
        await page.locator('#api-statuses').screenshot({ path: join(tmpdir(), 'aum-compact-http-status.png') });
        await page.screenshot({ path: join(tmpdir(), 'aum-missing-http-status.png'), fullPage: true });
        // Capture the real dashboard using fictional fixtures and no provider accounts.
        await page.setViewportSize({ width: 1200, height: 1140 });
        // Cursor setup and filtering share the dashboard without fabricating missing token measurements.
        {
            const cursorSetup = { revision: 1, managed: true, configured: true, conflict: false, options: { path: '/synthetic/cursor/hooks.json', files: true, fileNames: true, domains: true } };
            const events = [
                { id: 'cursor-tool', adapter: 'cursor', kind: 'tool', tool: 'Read', timestamp: Date.now(), outcome: 'success', durationMs: 25, session: 'synthetic-cursor-session' },
                { id: 'cursor-file', adapter: 'cursor', kind: 'file', tool: 'Read', timestamp: Date.now(), outcome: 'unknown', filePath: '/synthetic/.env', fileCategory: 'sensitive-pattern', fileType: 'other', operation: 'read', session: 'synthetic-cursor-session' },
                { id: 'cursor-compact', adapter: 'cursor', kind: 'compaction', timestamp: Date.now(), outcome: 'unknown', compactionCount: 1, compactionType: 'auto', preTokens: 120000 }
            ];
            await page.setViewportSize({ width: 1400, height: 1100 });
            await notify({ type: 'state', events, cursorSetup, setupTab: 'cursor', cursorRunning: true, running: true, cursorEndpoint: 'http://127.0.0.1:4822', enabledProviders: ['cursor'], preferences: require('../out/preferences').defaults });
            await page.locator('#cursor-panel').waitFor({ state: 'visible' });
            assert.equal(await page.locator('#cursor-config-path').inputValue(), cursorSetup.options.path);
            assert.equal(await page.locator('#cursor-apply-label').innerText(), 'Stop collection');
            await page.locator('#cursor-file-names').uncheck();
            assert.equal(await page.locator('#cursor-apply-label').innerText(), 'Apply changes');
            await page.locator('#cursor-apply').click();
            assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'cursor-apply', options: { ...cursorSetup.options, fileNames: false } });
            await notify({ type: 'state', events, cursorSetup, cursorRunning: true, running: true, cursorEndpoint: 'http://127.0.0.1:4822', enabledProviders: ['cursor'], preferences: require('../out/preferences').defaults });
            await page.locator('#source').selectOption('cursor');
            assert.equal(await page.locator('#calls').innerText(), '1'); assert.equal(await page.locator('#tokens').innerText(), '—'); assert.equal(await page.locator('#warnings').innerText(), '1');
            assert.equal(await page.locator('#request-panels').isVisible(), false);
            assert.equal(await page.locator('#targets tr').count(), 1); assert.equal(await page.locator('#compaction-total').innerText(), '1');
            assert.match(await page.locator('#footer-receivers').innerText(), /127\.0\.0\.1:4822/);
            assert.match(await page.locator('#footer-receivers [title]').getAttribute('title'), /Cursor/);
            for (const theme of ['light', 'dark']) {
                await notify({ type: 'state', events, cursorSetup, setupTab: 'cursor', cursorRunning: true, running: true, preferences: { ...require('../out/preferences').defaults, theme } });
                await page.locator('#cursor-panel').waitFor({ state: 'visible' });
                assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
                await page.screenshot({ path: join(tmpdir(), 'aum-cursor-setup-' + theme + '.png'), fullPage: true });
                await page.evaluate(() => window.scrollTo(0, 0));
                const panel = await page.locator('#agent-setup-panel').boundingBox();
                const tabs = await page.locator('.provider-tabs').boundingBox();
                await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-integrations-' + theme + '.png'), clip: { x: panel.x, y: panel.y, width: panel.width, height: tabs.y + tabs.height - panel.y + 16 } });
            }
        }
        const screenshotNow = new Date('2026-12-01T13:45:37').getTime(); await page.clock.setSystemTime(screenshotNow);
        // Reference values are independent of the dashboard aggregators.
        {
            const audit = require('./measurement-fixture.cjs')(screenshotNow);
            const auditState = { type: 'state', events: audit, running: true, receiverRunning: true, cursorRunning: true, locale: 'en', preferences: require('../out/preferences').defaults };
            await notify(auditState); await page.locator('#source').selectOption('all'); await page.locator('#query').fill(''); await page.locator('#session').selectOption('');
            assert.equal(await page.locator('#calls').innerText(), '5'); assert.equal(await page.locator('#tokens').getAttribute('title'), '406,650 tokens');
            assert.equal(await page.locator('#success').innerText(), '75%'); assert.equal(await page.locator('#latency').getAttribute('title'), '1,220 milliseconds');
            assert.equal(await page.locator('#sessions').innerText(), '4'); assert.equal(await page.locator('#warnings').innerText(), '1');
            assert.equal(await page.locator('#request-largest').innerText(), '395,811'); assert.equal(await page.locator('#request-coverage').innerText(), '3 of 4 responses · Latest 3 shown');
            assert.equal(await page.locator('#request-input-detail').innerText(), 'Median 10,000 · P95 395,811'); assert.equal(await page.locator('#input-trend .input-dot').count(), 3);
            assert.equal(await page.locator('#cache-ratio').innerText(), '49.8%'); assert.equal(await page.locator('#reported-cost').innerText(), '$0.003');
            assert.equal(await page.locator('#reasoning-total').innerText(), '10'); assert.equal(await page.locator('#reasoning-share-label').innerText(), '20%'); assert.equal(await page.locator('#compaction-total').innerText(), '2');
            assert.equal(await page.locator('#api-total').innerText(), '2'); assert.equal(await page.locator('#api-errors').innerText(), '1'); assert.equal(await page.locator('#api-unknown').innerText(), '0');
            for (const id of ['approval-approved', 'approval-denied', 'approval-unknown']) assert.equal(await page.locator('#' + id).innerText(), '1');
            const command = page.locator('#tools tr').filter({ hasText: 'tool_command' }); assert.equal(await command.locator('td').nth(1).innerText(), '2'); assert.equal(await command.locator('td').nth(4).innerText(), '2,600 ms');
            assert.equal(await page.locator('#targets tr').count(), 2); assert.equal(await page.locator('#domains tr td').last().innerText(), '2');
            const lower = { id: 'audit-lower', adapter: 'codex', kind: 'model', timestamp: screenshotNow, outcome: 'success', inputTokens: 300, outputTokens: 20 };
            await notify({ ...auditState, events: [...audit, lower] }); assert.equal(await page.locator('#request-largest').innerText(), '395,811'); assert.equal(await page.locator('#input-trend .input-dot').count(), 4);
            await notify({ ...auditState, events: [...audit, lower, { ...lower, id: 'audit-higher', inputTokens: 500000 }] }); assert.equal(await page.locator('#request-largest').innerText(), '500,000');
            await page.locator('#source').selectOption('claude'); assert.equal(await page.locator('#calls').innerText(), '1'); assert.equal(await page.locator('#request-largest').innerText(), '10,000'); assert.equal(await page.locator('#tokens').getAttribute('title'), '10,500 tokens');
            await page.locator('#source').selectOption('all'); await page.locator('#session').selectOption(JSON.stringify(['codex', 'a'.repeat(24)])); assert.equal(await page.locator('#calls').innerText(), '2'); assert.equal(await page.locator('#request-largest').innerText(), '395,811');
            await page.locator('#session').selectOption(''); await page.locator('#query').fill('tool_command'); assert.equal(await page.locator('#calls').innerText(), '2'); assert.equal(await page.locator('#request-largest').innerText(), '—');
            await page.locator('#query').fill(''); await notify({ ...auditState, events: [] }); assert.equal(await page.locator('#calls').innerText(), '0'); assert.equal(await page.locator('#tokens').innerText(), '—'); assert.equal(await page.locator('#request-largest').innerText(), '—');
            assert.equal(await page.locator('#input-trend .input-dot').count(), 0);
            const sampled = [{ ...lower, id: 'audit-older-max', timestamp: screenshotNow - 150000, inputTokens: 395811 }, ...Array.from({ length: 121 }, (_, i) => ({ ...lower, id: 'audit-sampled-' + i, timestamp: screenshotNow - (121 - i) * 1000, inputTokens: 100 + i }))];
            await notify({ ...auditState, events: sampled }); assert.equal(await page.locator('#request-largest').innerText(), '395,811'); assert.equal(await page.locator('#input-trend .input-dot').count(), 120);
            assert.equal(await page.locator('#request-coverage').innerText(), '122 of 122 responses · Latest 120 shown');
            assert.ok(!(await page.locator('#input-trend').textContent()).includes('395.8K'), 'The recent plot has its own scale while the maximum retains its full scope.');
        }
        const scene = { type: 'state', events: screenshotEvents(screenshotNow), demo: true, running: true, receiverRunning: true, assistantRunning: true, claudeRunning: true, enabledProviders: ['codex', 'copilot', 'claude'], locale: 'en', preferences: { ...require('../out/preferences').defaults, timeFormat: '24h' } };
        await notify(scene); await page.locator('#dashboard-content').waitFor({ state: 'visible' });
        await page.locator('#query').fill(''); await page.locator('#source').selectOption('all');
        await notify({ ...scene, events: [{ id: 'synthetic-sibling-target', adapter: 'codex', kind: 'file', tool: 'apply_patch', timestamp: screenshotNow, outcome: 'unknown', fileCategory: 'other', fileType: 'source', operation: 'write', filePath: '/synthetic/other-project/src/example.ts' }] });
        assert.equal(await page.locator('#targets .path-label').first().getAttribute('data-path'), '/synthetic/other-project/src/example.ts');
        assert.equal(await page.locator('#targets [data-target-action=target-reveal]').first().getAttribute('title'), '/synthetic/other-project/src');
        assert.equal(await page.locator('#recent .path-label').first().getAttribute('title'), '/synthetic/other-project/src/example.ts');
        await page.locator('#query').fill('other-project'); assert.equal(await page.locator('#targets tr').count(), 1);
        await page.locator('#query').fill('unmatched-project'); assert.ok(!(await page.locator('#targets').innerText()).includes('example.ts'));
        await page.locator('#query').fill('');
        const domainEvents = [
            ['web-a-1', 'session-a-123456789', 'codex', 'docs.example.test', 1000],
            ['web-b', 'session-b-123456789', 'codex', 'docs.example.test', 3000],
            ['web-a-2', 'session-a-123456789', 'codex', 'docs.example.test', 2000],
            ['web-missing', undefined, 'codex', 'docs.example.test', 4000],
            ['web-peer', 'session-a-123456789', 'claude', 'docs.example.test', 5000],
        ].map(([id, session, adapter, domain, offset]) => ({ id, session, adapter, domain, timestamp: screenshotNow + offset, kind: 'web', outcome: 'unknown' }));
        for (const theme of ['dark', 'light']) {
            await page.setViewportSize({ width: 1500, height: 1140 });
            await notify({ ...scene, preferences: { ...scene.preferences, theme, timeFormat: '24h' }, events: domainEvents });
            const rows = await page.locator('#domains tr').evaluateAll(rows => rows.map(row => [...row.cells].map(cell => ({ text: cell.textContent, title: cell.title }))));
            assert.equal(rows.length, 4, 'Domains are separated by provider and session, including absent sessions.');
            assert.equal(rows[0][1].title, 'Claude Code · session-a-123456789');
            assert.equal(rows[1][1].text, '—');
            assert.equal(rows[2][1].text, 'session-b-12');
            assert.equal(rows[3][3].text, '2', 'Nonconsecutive observations from one session are counted together.');
            assert.ok(rows[3][2].title.includes(new Date(screenshotNow + 2000).toLocaleTimeString('en', { hourCycle: 'h23' })));
            await page.locator('#domains').scrollIntoViewIfNeeded();
            await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-domains-' + theme + '.png') });
            await page.locator('#source').selectOption('codex');
            assert.equal(await page.locator('#domains tr').count(), 3);
            await page.locator('#session').selectOption(JSON.stringify(['codex', 'session-a-123456789']));
            assert.equal(await page.locator('#domains tr').count(), 1);
            assert.equal(await page.locator('#domains tr td').last().innerText(), '2');
            await page.locator('#session').selectOption(''); await page.locator('#source').selectOption('all');
        }
        await notify(scene);
        const targetCases = [
            ['/synthetic/home/.ssh/id_ed25519', '/synthetic/home/.ssh', true],
            ['/synthetic/project/src/example.ts', '/synthetic/project/src', false],
            ['/synthetic/other/src/example.ts', '/synthetic/other/src', false],
            ['D:/other/src/example.ts', 'D:/other/src', false],
            ['/example.ts', '/', false], ['C:/example.ts', 'C:/', false],
            ['//server/share/Project/file #1.ts', '//server/share/Project', false],
            ['/synthetic/' + 'long-project-name/'.repeat(12) + 'file.ts', '/synthetic/' + 'long-project-name/'.repeat(11) + 'long-project-name', false],
        ];
        const pathEvents = targetCases.map(([filePath, , sensitive], i) => ({ id: 'synthetic-path-' + i, adapter: 'codex', kind: 'file', tool: 'read_file', timestamp: screenshotNow, outcome: 'unknown', filePath, fileCategory: sensitive ? 'sensitive-pattern' : 'other', operation: 'read', targetType: 'file' }));
        for (const theme of ['dark', 'light']) for (const width of [1500, 390, 320]) {
            await page.setViewportSize({ width, height: 1140 });
            await notify({ ...scene, preferences: { ...scene.preferences, theme }, events: pathEvents });
            assert.equal(await page.locator('#targets tr').count(), targetCases.length, 'Targets with matching basenames stay distinct across roots.');
            const rows = await page.locator('#targets tr').evaluateAll(rows => rows.map(row => ({ path: row.querySelector('.path-label').dataset.path, folder: row.querySelector('[data-target-action=target-reveal]').title })));
            targetCases.forEach(([path, folder], i) => { assert.equal(rows[i].path, path); assert.equal(rows[i].folder, folder); });
            assert.ok((await page.locator('#targets .path-label').last().innerText()).includes('...'), 'Long paths shorten in the middle.');
            assert.ok((await page.locator('#targets .path-label').last().innerText()).endsWith('file.ts'));
            const copy = page.locator('#targets button.path-label').last();
            assert.equal(await copy.getAttribute('title'), pathEvents.at(-1).filePath + ' (click to copy)');
            await copy.hover();
            assert.equal(await page.locator('#path-tooltip').isHidden(), true, 'The hover hint uses the original native tooltip.');
            assert.equal(await copy.evaluate(node => getComputedStyle(node).cursor), 'default');
            assert.equal(await copy.evaluate(node => getComputedStyle(node).textDecorationLine), 'none');
            assert.equal(await page.locator('#targets .path-action[data-target-action=target-copy]').count(), 0);
            assert.ok(!(await copy.innerText()).includes('…'));
            await copy.click();
            assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'target-copy', options: { id: pathEvents.at(-1).id } });
            assert.equal(await page.locator('#path-tooltip').isHidden(), true, 'A click alone does not claim clipboard success.');
            const confirmed = { ...scene, preferences: { ...scene.preferences, theme }, events: pathEvents, copiedTarget: { id: pathEvents.at(-1).id, expiresAt: Date.now() + 1400 } };
            await notify(confirmed);
            await page.locator('#path-tooltip').waitFor({ state: 'visible' });
            assert.equal(await page.locator('#path-tooltip').innerText(), 'Copied');
            assert.equal(await page.locator('#path-tooltip svg').count(), 0);
            const tooltipBox = await page.locator('#path-tooltip').boundingBox();
            assert.ok(tooltipBox.x >= 0 && tooltipBox.x + tooltipBox.width <= width, 'Copy confirmation stays within the viewport.');
            if (width === 1500) await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-copied-' + theme + '.png') });
            await page.locator('#path-tooltip').waitFor({ state: 'hidden' });
            assert.equal(await copy.getAttribute('title'), pathEvents.at(-1).filePath + ' (click to copy)');
            await copy.focus(); await copy.press('Enter');
            assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'target-copy', options: { id: pathEvents.at(-1).id } });
            const reveal = page.locator('#targets [data-target-action=target-reveal]').nth(1); await reveal.click();
            assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'action', action: 'target-reveal', options: { id: pathEvents[1].id } });
            assert.equal(await page.locator('#targets [data-target-action=target-reveal]').nth(3).isDisabled(), process.platform !== 'win32');
            const warning = page.locator('#targets tr.caution .target-warning');
            assert.equal(await warning.count(), 1); assert.equal(await warning.locator('svg').count(), 1);
            assert.equal(await warning.textContent(), '');
            assert.equal(await warning.getAttribute('title'), 'Matches a sensitive-path pattern');
            assert.equal(await warning.getAttribute('aria-label'), 'Matches a sensitive-path pattern');
            await warning.focus(); assert.equal(await warning.evaluate(node => node === document.activeElement), true);
            for (const column of [2, 3, 4]) {
                assert.equal(await page.locator('.target-table th').nth(column - 1).evaluate(node => getComputedStyle(node).textAlign), 'center');
                assert.equal(await page.locator('#targets tr').first().locator('td').nth(column - 1).evaluate(node => getComputedStyle(node).textAlign), 'center');
            }
            if (width === 1500) {
                assert.equal(await page.locator('#targets .path-label').nth(1).innerText(), pathEvents[1].filePath, 'Short paths use the available space without truncation.');
                await page.locator('[aria-controls=targets-help]').focus();
                assert.ok(!(await page.locator('#targets-help').innerText()).includes('Click a target path to copy it.'));
                await page.locator('[aria-controls=targets-help]').press('Escape');
            }
            assert.equal(await page.locator('#recent tr.caution .path-label').getAttribute('title'), '/synthetic/home/.ssh/id_ed25519');
            assert.equal(await page.locator('#warnings').innerText(), '1');
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Long paths stay inside scrollable tables.');
            if (width === 1500) await page.locator('article').filter({ has: page.locator('#targets') }).screenshot({ path: join(tmpdir(), 'aum-full-target-paths-' + theme + '.png') });
        }
        await page.setViewportSize({ width: 1200, height: 1140 });
        for (const theme of ['dark', 'light']) {
            await notify({ ...scene, preferences: { ...scene.preferences, theme } });
            const panels = await page.locator('#request-panels > article').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
            assert.ok(Math.abs(panels[0] - panels[1]) < 1, 'API requests and approvals have equal widths.');
            const target = await page.locator('#target-panels > article').first().boundingBox();
            const domain = await page.locator('#target-panels > article').last().boundingBox();
            assert.equal(target.width, domain.width); assert.ok(domain.y > target.y + target.height);
            assert.equal(await page.locator('#api-unknown + span').innerText(), 'Unknown');
            const headers = await page.locator('#request-panels table thead').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
            assert.ok(Math.abs(headers[0] - headers[1]) < 1, 'The HTTP and approval table headers align.');
            await page.locator('#request-panels').screenshot({ path: join(tmpdir(), 'agent-usage-meter-api-requests-' + theme + '.png') });
        }
        {
            const prefs = require('../out/preferences').defaults;
            const rows = [];
            for (let i = 0; i < 140; i++) {
                const common = { adapter: 'codex', timestamp: screenshotNow - (140 - i) * 1000, outcome: 'success', session: 'session-' + i };
                rows.push({ ...common, id: 'limit-tool-' + i, kind: 'tool', tool: 'tool-' + i, durationMs: 20 },
                    { ...common, id: 'limit-file-' + i, kind: 'file', filePath: '/synthetic/project/file-' + i + '.ts', fileType: 'source', fileCategory: 'other', operation: 'read' },
                    { ...common, id: 'limit-web-' + i, kind: 'web', domain: 'host-' + i + '.example.test' },
                    { ...common, id: 'limit-model-' + i, kind: 'model', model: 'model-' + i, inputTokens: 10, outputTokens: 2 },
                    { ...common, id: 'limit-decision-' + i, kind: 'decision', tool: 'tool-' + i, decision: 'approved' });
            }
            for (const [tableRowLimit, expected] of [[undefined, 100], [10, 10], [125, 125], [1000, 140], [20000, 100]]) {
                await notify({ type: 'state', events: rows, preferences: { ...prefs, tableRowLimit } });
                await page.locator('#source').selectOption('all');
                for (const id of ['tools', 'models', 'approvals', 'targets', 'domains']) {
                    assert.equal(await page.locator('#' + id + ' tr').count(), expected, id + ' follows the bounded display limit.');
                }
                assert.equal(await page.locator('#recent tr').count(), tableRowLimit === 1000 ? rows.length : expected);
                assert.equal(await page.locator('#calls').innerText(), '140', 'Summary totals use all retained events.');
                assert.equal(await page.locator('#recent tr').first().locator('td').nth(3).innerText(), 'tool-139', 'The recent table keeps the newest events.');
            }
        }
        const listeners = { ...scene, endpoint: 'http://127.0.0.1:4821', claudeEndpoint: 'http://127.0.0.1:4931' };
        await notify(listeners);
        assert.deepEqual(await page.locator('#footer-receivers > span').allTextContents(), ['· 127.0.0.1:4821', '· 127.0.0.1:4931']);
        assert.equal(await page.locator('#footer-receivers .icon').count(), 2);
        assert.deepEqual(await page.locator('#footer-receivers > span').evaluateAll(nodes => nodes.map(node => node.title)), ['Receives Codex activity locally', 'Receives Claude Code activity locally']);
        await page.locator('#footer-receivers > span').first().focus();
        assert.equal(await page.locator('#footer-receivers > span').first().getAttribute('aria-label'), 'Receives Codex activity locally: 127.0.0.1:4821');
        for (const width of [320, 1200]) {
            await page.setViewportSize({ width, height: 1140 });
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Receiver addresses wrap inside the footer.');
        }
        await page.locator('footer').screenshot({ path: join(tmpdir(), 'agent-usage-meter-footer.png') });
        assert.deepEqual(await page.locator('#live-receiver-addresses > span').allTextContents(), ['Codex 127.0.0.1:4821', 'Claude Code 127.0.0.1:4931']);
        for (const theme of ['dark', 'light']) {
            await notify({ ...listeners, demo: false, activeSince: screenshotNow - 348000, preferences: { ...scene.preferences, theme } });
            await page.locator('footer').screenshot({ path: join(tmpdir(), 'agent-usage-meter-footer-' + theme + '.png') });
            await page.mouse.move(0, 0); await page.locator('#live').hover();
            await page.locator('#live-details').waitFor({ state: 'visible' });
            assert.equal(await page.locator('#status > .icon').count(), 1);
            assert.equal(await page.locator('#live-receivers > .icon').count(), 1);
            assert.equal(await page.locator('#status').evaluate(node => getComputedStyle(node).fontFamily), await page.locator('#live-receivers').evaluate(node => getComputedStyle(node).fontFamily));
            await page.locator('#live-details').screenshot({ path: join(tmpdir(), 'agent-usage-meter-live-' + theme + '.png') });
            await page.locator('#live').press('Escape');
        }
        await page.locator('#source').selectOption('copilot');
        assert.ok((await page.locator('#footer-receivers').innerText()).includes('4821'), 'Receiver addresses describe collection independently of the view filter.');
        await page.locator('#source').selectOption('all');
        await notify({ ...listeners, receiverRunning: false });
        assert.equal(await page.locator('#footer-receivers').textContent(), '· 127.0.0.1:4931');
        assert.equal(await page.locator('#live-receiver-addresses').innerText(), '127.0.0.1:4931');
        await notify({ ...listeners, receiverRunning: false, claudeRunning: false });
        assert.equal(await page.locator('#footer-receivers').isVisible(), false, 'A file exporter has no receiver port.');
        assert.equal(await page.locator('#live-receivers').isVisible(), false);
        await notify({ ...listeners, endpoint: 'http://127.0.0.1:4999', claudeRunning: false });
        assert.equal(await page.locator('#footer-receivers').textContent(), '· 127.0.0.1:4999');
        await notify({ ...listeners, endpoint: 'https://example.invalid/SYNTHETIC_PRIVATE', claudeEndpoint: 'not a URL' });
        assert.equal(await page.locator('#footer-receivers').isVisible(), false);
        assert.ok(!(await page.locator('footer').innerText()).includes('SYNTHETIC_PRIVATE'));
        const volume = Array.from({ length: 20000 }, (_, i) => ({ ...pathEvents[1], id: 'synthetic-volume-' + i, filePath: '/synthetic/' + 'a'.repeat(420) + '/' + i + '.ts' }));
        await notify({ ...scene, events: volume });
        assert.equal(await page.locator('#targets tr').count(), 100); assert.equal(await page.locator('#recent tr').count(), 100);
        assert.equal(await page.locator('#file-detail').innerText(), '20,000 target observations');
        for (const id of ['targets', 'recent']) {
            const scroll = page.locator('#' + id).locator('xpath=ancestor::div[contains(@class,"scroll")]');
            const before = await scroll.locator('th').first().boundingBox();
            await scroll.evaluate(node => { node.scrollTop = 300; });
            const after = await scroll.locator('th').first().boundingBox();
            assert.ok(Math.abs(before.y - after.y) < 1, id + ' column headers stay visible while scrolling.');
            assert.ok(await scroll.evaluate(node => node.scrollTop > 0));
            await scroll.evaluate(node => { node.scrollTop = 0; });
        }
        await page.locator('#query').fill('/19999.ts'); assert.equal(await page.locator('#targets tr').count(), 1);
        await page.locator('#query').fill('');
        const observed = Array.from({ length: 5 }, (_, i) => ({
            id: 'synthetic-target-' + i, adapter: 'codex', kind: 'file', tool: 'view_image', timestamp: screenshotNow,
            outcome: 'unknown', fileCategory: 'other', fileType: i < 2 ? 'other' : i < 4 ? 'source' : undefined,
            targetType: i === 4 ? 'directory' : 'file', operation: i < 2 ? 'read' : 'write',
        }));
        const result = { id: 'synthetic-image-result', adapter: 'codex', kind: 'tool', tool: 'view_image', timestamp: screenshotNow, outcome: 'success' };
        await notify({ ...scene, events: [...observed, result] });
        const groups = await page.locator('#targets tr').evaluateAll(rows => rows.map(row => [...row.cells].map(cell => cell.textContent)));
        assert.deepEqual(groups, [
            ['(name not collected)', '—', 'other', 'read', '2'],
            ['(name not collected)', '—', 'source', 'write', '2'],
            ['(name not collected)', '—', 'directory', 'write', '1'],
        ]);
        assert.equal(await page.locator('#calls').innerText(), '1');
        assert.equal(await page.locator('#file-detail').innerText(), '5 target observations');
        assert.equal(await page.locator('#recent tr').count(), 6);
        assert.equal(await page.locator('#recent tr').filter({ hasText: 'success' }).count(), 1);
        assert.equal(await page.locator('#recent tr').filter({ hasText: 'other' }).count(), 5);
        const later = Array.from({ length: 100 }, (_, i) => ({ ...result, id: 'synthetic-later-' + i, timestamp: screenshotNow + i + 1 }));
        await notify({ ...scene, events: [...observed, ...later] });
        assert.equal(await page.locator('#recent tr').count(), 100);
        assert.deepEqual(await page.locator('#targets tr').evaluateAll(rows => rows.map(row => row.lastElementChild.textContent)), ['2', '2', '1']);
        assert.equal(await page.locator('#recent tr').filter({ hasText: 'other' }).count(), 0, 'Recent rows are capped without dropping earlier retained target totals.');
        await page.clock.setFixedTime(screenshotNow);
        await notify(scene);
        for (const key of ['calls', 'input', 'output']) {
            const reading = await page.locator('#activity-' + key + '-recent .activity-stat-value').innerText();
            assert.ok(reading !== '—' && reading !== '0', 'Screenshot examples include recent ' + key + ' activity.');
        }
        const screenshotPath = process.env.AGENT_USAGE_METER_SCREENSHOT || join(tmpdir(), 'agent-usage-meter-synthetic.png');
        const variant = suffix => screenshotPath.replace(/(\.png)?$/, suffix + '.png');
        await page.mouse.move(0, 0); await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
        await page.screenshot({ path: screenshotPath, fullPage: true });
        await page.locator('#models').locator('xpath=ancestor::article').screenshot({ path: variant('-models-dark') });
        await page.evaluate(() => window.scrollTo(0, 0));
        const summary = await page.locator('#diagnostics').boundingBox();
        assert.equal(await page.locator('.metrics').evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length), 3);
        assert.deepEqual(await page.locator('.diagnostic-grid').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).gridTemplateColumns.split(' ').length)), [3, 3]);
        const overviewHeight = Math.ceil(summary.y + summary.height + 14);
        await page.setViewportSize({ width: 1200, height: overviewHeight });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: variant('-overview'), clip: { x: 0, y: 0, width: 1200, height: overviewHeight } });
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
        await page.setViewportSize({ width: 1200, height: overviewHeight });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: variant('-light-overview'), clip: { x: 0, y: 0, width: 1200, height: overviewHeight } });
        await page.setViewportSize({ width: 1500, height: 1140 });
        // Dashboard overrides must remain readable when the editor uses the opposite theme.
        const nativeStyle = await page.locator('html').getAttribute('style');
        const nativeClass = await page.locator('body').getAttribute('class');
        const warmPalettes = new Map();
        for (const [host, theme] of [['dark', 'light'], ['light', 'dark'], ['dark', 'system'], ['light', 'system']]) {
            await page.evaluate(host => {
                document.body.className = 'vscode-' + host;
                const palette = host === 'light' ? { foreground: '#333', descriptionForeground: '#626262', 'editor-background': '#fff', 'editorWidget-background': '#f7f7f7', 'editorHoverWidget-background': '#fff', 'editorHoverWidget-foreground': '#333' } :
                    { foreground: '#ddd', descriptionForeground: '#aaa', 'editor-background': '#1e1e1e', 'editorWidget-background': '#252525', 'editorHoverWidget-background': '#252525', 'editorHoverWidget-foreground': '#ddd' };
                for (const [key, value] of Object.entries(palette)) document.documentElement.style.setProperty('--vscode-' + key, value);
            }, host);
            await notify({ ...scene, preferences: { ...scene.preferences, theme } });
            const effectiveTheme = theme === 'system' ? host : theme;
            const warmPalette = await page.locator('body').evaluate(node => {
                const style = getComputedStyle(node);
                return ['--gold', '--ember', '--accent'].map(key => style.getPropertyValue(key).trim());
            });
            if (warmPalettes.has(effectiveTheme)) assert.deepEqual(warmPalette, warmPalettes.get(effectiveTheme), 'Warm accents follow the dashboard theme independently of the editor.');
            else warmPalettes.set(effectiveTheme, warmPalette);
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
        await page.locator('#models').locator('xpath=ancestor::article').screenshot({ path: variant('-models-light') });
        await page.setViewportSize({ width: 1500, height: 1140 });
        await page.emulateMedia({ forcedColors: 'active' });
        const forcedLinks = await page.locator('.about-links a, .about-actions .inline-link').evaluateAll(nodes => nodes.map(node => ({ background: getComputedStyle(node).backgroundImage, fill: getComputedStyle(node).webkitTextFillColor })));
        assert.ok(forcedLinks.every(style => style.background === 'none' && style.fill !== 'rgba(0, 0, 0, 0)'), 'Forced colours keep solid, visible link text.');
        const forcedBar = await page.locator('.ranking-track>span').first().evaluate(node => ({ image: getComputedStyle(node).backgroundImage, color: getComputedStyle(node).backgroundColor }));
        assert.equal(forcedBar.image, 'none'); assert.notEqual(forcedBar.color, 'rgba(0, 0, 0, 0)', 'Forced colours keep model ranking bars visible.');
        await page.emulateMedia({ forcedColors: 'none' });
        assert.deepEqual(errors, []); assert.deepEqual(external, []);
        await page.screenshot({ path: join(tmpdir(), 'agent-usage-meter-dashboard-tested.png'), fullPage: true });
        for (const theme of ['dark', 'light']) {
            await notify({ ...scene, preferences: { ...scene.preferences, theme } });
            for (const width of [1500, 768, 390, 320]) {
                await page.setViewportSize({ width, height: 1100 });
                await page.locator('#diagnostics').scrollIntoViewIfNeeded();
                await page.waitForTimeout(100);
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'No page overflow at ' + width);
                const dimensions = await page.locator('#cache-trend').evaluate(svg => [svg.clientWidth, svg.viewBox.baseVal.width]);
                assert.ok(Math.abs(dimensions[0] - dimensions[1]) <= 1, 'Cache labels keep their physical size on narrow screens.');
                await page.locator('#response-diagnostics details').evaluate(node => { node.open = true; });
                assert.equal(await page.locator('#compaction-outcomes .outcome-bar').isVisible(), true);
                const cache = page.locator('#cache-trend .cache-point'); await cache.first().focus();
                await page.keyboard.press('End'); assert.equal(await cache.last().evaluate(node => node === document.activeElement), true);
                await page.keyboard.press('Home'); assert.equal(await cache.first().evaluate(node => node === document.activeElement), true);
                const inputColor = await page.locator('#input-trend .input-dot').first().evaluate(dot => {
                    const fill = getComputedStyle(dot).fill;
                    const tokenColor = getComputedStyle(document.querySelector('.input-stat .activity-stat-icon')).color;
                    const cacheColor = getComputedStyle(document.querySelector('#cache-trend .cache-line.codex')).stroke;
                    const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
                    const foreground = luminance(fill), background = luminance(getComputedStyle(dot.closest('article')).backgroundColor);
                    return { fill, tokenColor, cacheColor, contrast: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05) };
                });
                assert.equal(inputColor.fill, inputColor.tokenColor, 'Request inputs share the input-token color in ' + theme);
                assert.notEqual(inputColor.fill, inputColor.cacheColor, 'Request inputs differ from the Codex cache series.');
                assert.ok(inputColor.contrast >= 3, 'Request-input dots remain visible in ' + theme);
                const graphics = await page.locator('#cache-trend .cache-line').evaluateAll(lines => {
                    const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
                    return lines.map(line => { const foreground = luminance(getComputedStyle(line).stroke), background = luminance(getComputedStyle(line.closest('article')).backgroundColor); return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05); });
                });
                assert.ok(graphics.every(value => value >= 3), 'Cache lines remain distinguishable against ' + theme + ' cards.');
                await page.evaluate(() => document.activeElement?.blur());
                await page.locator('#diagnostics').screenshot({ path: join(tmpdir(), 'agent-usage-meter-diagnostics-' + theme + '-' + width + '.png') });
            }
        }
        await notify({ ...scene, events: scene.events.map((event, index) => ({ ...event, timestamp: event.timestamp - (index % 3) * 86400000 })) });
        await page.waitForTimeout(100);
        const boundaryLabels = await page.locator('#cache-trend > text').evaluateAll(nodes => nodes.slice(-2).map(node => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; }));
        assert.ok(boundaryLabels[0].bottom <= boundaryLabels[1].top, 'Multi-day boundary labels use separate lines on narrow screens.');
        await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
        assert.equal(await page.locator('#cache-trend .cache-line').first().evaluate(node => getComputedStyle(node).stroke), 'rgb(0, 0, 0)');
        assert.equal(await page.locator('#input-trend .input-dot').first().evaluate(node => getComputedStyle(node).fill), 'rgb(0, 0, 0)');
        await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'no-preference' });
        console.log('PASS: dashboard rendering, measurements, filters, narrow layout, injection/origin guards and zero external requests.');
    } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
