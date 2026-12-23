// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
exports.testModelRanking = async ({ browser, html, origin }) => {
    const events = [
        { id: 'complete', adapter: 'codex', kind: 'model', model: 'example-code-model', timestamp: Date.now(), outcome: 'success', inputTokens: 100, outputTokens: 20, cachedTokens: 50, session: '1'.repeat(24) },
        { id: 'incomplete', adapter: 'codex', kind: 'model', model: 'example-code-model', timestamp: Date.now(), outcome: 'unknown', inputTokens: 30 },
        { id: 'other-provider', adapter: 'claude', kind: 'model', model: 'example-code-model', timestamp: Date.now(), outcome: 'success', inputTokens: 200, outputTokens: 50 },
        { id: 'unsafe-label', adapter: 'codex', kind: 'model', model: '<script>example</script>', timestamp: Date.now(), outcome: 'success', inputTokens: 40, outputTokens: 20 },
        { id: 'missing', adapter: 'codex', kind: 'model', model: 'missing-model', timestamp: Date.now(), inputTokens: 50 },
        { id: 'zero', adapter: 'codex', kind: 'model', model: 'zero-model', timestamp: Date.now(), inputTokens: 0, outputTokens: 0 },
    ];
    const errors = [], external = [];
    const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : (external.push(route.request().url()), route.abort()));
    await page.route(origin + '/model-ranking', route => route.fulfill({ body: html, contentType: 'text/html' }));
    await page.addInitScript(initial => {
        let saved;
        window.syntheticState = initial;
        window.acquireVsCodeApi = () => ({ getState: () => saved, setState: value => { saved = value; }, postMessage: message => {
            if (message.action === 'model-ranking') window.syntheticState.modelRanking = message.options.metric;
            if (message.type === 'ready' || message.action === 'model-ranking') window.postMessage(window.syntheticState, location.origin);
        } });
    }, { type: 'state', events, modelRanking: 'tokens', locale: 'en', preferences: require('../out/preferences').defaults });
    try {
        await page.goto(origin + '/model-ranking');
        await page.locator('#model-ranking li').first().waitFor();
        const items = page.locator('#model-ranking li');
        assert.equal(await page.locator('#ranking-detail').isVisible(), false, 'Populated ranking bars have no repeated caption.');
        await page.locator('[aria-controls=model-help]').click();
        await page.locator('#model-help').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#model-help > br').count(), 2, 'Bar guidance forms a second tooltip paragraph.');
        assert.match(await page.locator('#model-help > span').innerText(), /^Bars compare the top models matching your filters\./);
        await page.keyboard.press('Escape');
        assert.equal(await items.count(), 5, 'Provider/model pairs remain distinct.');
        assert.match(await items.first().innerText(), /Claude Code · example-code-model\s+250/);
        assert.equal(await items.first().locator('.ranking-track > span').evaluate(node => node.style.width), '100%');
        const codex = items.filter({ hasText: 'Codex · example-code-model' });
        assert.match(await codex.innerText(), /120/); assert.match(await codex.getAttribute('aria-label'), /1 of 2 responses/);
        assert.equal(await codex.locator('.ranking-track > span').evaluate(node => node.style.width), '48%', 'Cached input is not counted twice.');
        assert.match(await items.filter({ hasText: 'missing-model' }).innerText(), /—/);
        assert.match(await items.filter({ hasText: 'zero-model' }).innerText(), /\s0$/);
        assert.equal(await page.locator('#model-ranking script').count(), 0, 'Model names are rendered as text.');
        await codex.focus();
        await page.evaluate(() => window.postMessage(window.syntheticState, location.origin));
        await page.waitForFunction(() => document.activeElement.dataset.modelKey === JSON.stringify(['codex', 'example-code-model']));
        await page.locator('#ranking-metric').selectOption('responses');
        assert.match(await items.first().getAttribute('aria-label'), /Responses: 2/);
        assert.equal(await page.evaluate(() => window.syntheticState.modelRanking), 'responses');
        await page.locator('#source').selectOption('claude'); assert.equal(await items.count(), 1);
        await page.locator('#source-clear').click();
        await page.locator('#session').selectOption({ index: 1 }); assert.equal(await items.count(), 1);
        await page.locator('#session-clear').click();
        await page.locator('#query').fill('zero-model'); assert.equal(await items.count(), 1);
        await page.locator('#query-clear').click();
        await page.locator('[data-outcome=error]').click(); assert.equal(await items.count(), 0);
        assert.equal(await page.locator('#ranking-detail').innerText(), 'No measured responses');
        await page.locator('[data-outcome=all]').click();
        await page.evaluate(() => { window.syntheticState.events = Array.from({ length: 15 }, (_, i) => ({ id: 'synthetic-' + i, kind: 'model', adapter: 'codex', model: 'model-' + i, timestamp: Date.now(), inputTokens: i, outputTokens: i })); window.postMessage(window.syntheticState, location.origin); });
        await page.waitForFunction(() => document.querySelectorAll('#model-ranking li').length === 10);
        await page.locator('#ranking-metric').selectOption('tokens');
        assert.match(await items.first().innerText(), /model-14\s+28/);
        for (const locale of ['en', 'it', 'el', 'cs', 'hu', 'es', 'fr', 'de', 'pt-br', 'pl', 'sv', 'nb', 'da', 'ja', 'ko', 'zh-cn']) {
            const messages = locale === 'en' ? {} : JSON.parse(await readFile(join(__dirname, '../media/locales/bundle.l10n.' + locale + '.json')));
            for (const theme of ['dark', 'light']) {
                await page.evaluate(({ messages, locale, theme }) => { window.syntheticState = { ...window.syntheticState, messages, locale, preferences: { ...window.syntheticState.preferences, theme } }; window.postMessage(window.syntheticState, location.origin); }, { messages, locale, theme });
                for (const width of [390, 1200]) {
                    await page.setViewportSize({ width, height: 1000 });
                    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), locale + '/' + theme + ' fits at ' + width);
                }
            }
        }
        for (const theme of ['dark', 'light']) {
            await page.evaluate(theme => { window.syntheticState = { ...window.syntheticState, messages: {}, locale: 'en', preferences: { ...window.syntheticState.preferences, theme } }; window.postMessage(window.syntheticState, location.origin); }, theme);
            await page.setViewportSize({ width: 1200, height: 1000 });
            await page.locator('[aria-controls=model-help]').click();
            await page.locator('#model-help').waitFor({ state: 'visible' });
            await page.locator('#model-help').screenshot({ path: join(tmpdir(), 'aum-next-model-help-' + theme + '.png') });
            await page.keyboard.press('Escape');
        }
        assert.deepEqual(errors, []); assert.deepEqual(external, []);
    } finally { await page.close(); }
};
