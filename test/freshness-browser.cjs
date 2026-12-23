// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

exports.testCollectionFreshness = async ({ browser, html, origin }) => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const errors = [], external = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : (external.push(route.request().url()), route.abort()));
    await page.route(origin + '/freshness', route => route.fulfill({ body: html, contentType: 'text/html' }));
    await page.addInitScript(() => {
        window.acquireVsCodeApi = () => ({ getState: () => undefined, setState() {}, postMessage() {} });
    });
    try {
        await page.goto(origin + '/freshness');
        for (const count of [1, 3, 4]) for (const theme of ['dark', 'light']) {
            const providers = ['codex', 'copilot', 'claude', 'cursor'].slice(0, count);
            const events = providers.flatMap((adapter, source) => Array.from({ length: 6 }, (_, i) => ({ id: adapter + i, adapter, kind: 'tool', tool: 'synthetic-tool', timestamp: Date.now() - (i + source) * 150000, outcome: 'success' })));
            await page.evaluate(state => window.postMessage(state, location.origin), { type: 'state', events, locale: 'en', receiverRunning: true, assistantRunning: count >= 3, claudeRunning: count >= 3, cursorRunning: count === 4, preferences: { ...require('../out/preferences').defaults, theme } });
            await page.waitForFunction(count => document.querySelectorAll('.freshness-row').length === count, count);
            for (const [width, columns] of [[2000, 3], [1200, 3], [800, 2], [360, 1], [320, 1]]) {
                await page.setViewportSize({ width, height: 1000 });
                const layout = await page.locator('#freshness-rows').evaluate(node => ({ columns: getComputedStyle(node).gridTemplateColumns.split(' ').length, width: node.clientWidth, rowWidth: node.firstElementChild.getBoundingClientRect().width }));
                assert.equal(layout.columns, columns, count + ' providers at ' + width + 'px');
                if (columns === 3) assert.ok(layout.rowWidth <= layout.width / 3, 'A single provider occupies no more than one of three columns.');
                const tiles = await page.locator('.freshness-heatmap rect').evaluateAll(nodes => nodes.map(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })));
                assert.equal(tiles.length, count * 24);
                assert.ok(tiles.every(tile => Math.abs(tile.width - tile.height) < 0.1 && tile.width >= 10), 'All tiles remain readable squares in ' + theme + ' at ' + width + 'px.');
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'Any overflow stays within the provider row.');
                for (const scroll of await page.locator('.freshness-scroll').all()) {
                    if (width === 320) assert.equal(await scroll.evaluate(node => node.scrollWidth > node.clientWidth), true, 'Narrow rows scroll instead of shrinking or stretching the tiles.');
                    await scroll.evaluate(node => { node.scrollLeft = node.scrollWidth; });
                    const last = await scroll.locator('rect').last().boundingBox(), box = await scroll.boundingBox();
                    assert.ok(last.x + last.width <= box.x + box.width + 1, 'The last square is reachable by scrolling.');
                    await scroll.evaluate(node => { node.scrollLeft = 0; });
                }
            }
            if (count === 1) {
                await page.setViewportSize({ width: 360, height: 900 });
                await page.locator('#collection-freshness').screenshot({ path: join(tmpdir(), 'aum-freshness-narrow-' + theme + '.png') });
            }
            if (count <= 3) {
                await page.setViewportSize({ width: 1400, height: 900 });
                await page.locator('#collection-freshness').screenshot({ path: join(tmpdir(), 'aum-freshness-' + count + '-' + theme + '.png') });
            }
        }
        assert.deepEqual(errors, []); assert.deepEqual(external, []);
    } finally { await page.close(); }
};
