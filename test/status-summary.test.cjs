// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { statusSummary, statusCommands } = require('../out/status-summary');
const now = 1800000000000;
const translate = (source, ...args) => source.replace(/\{(\d+)\}/g, (_, i) => args[i]);
const model = (id, adapter, inputTokens, outputTokens, extra = {}) => ({ id, adapter, timestamp: now, outcome: 'success', kind: 'model', inputTokens, outputTokens, ...extra });

test('status bar keeps missing measurements distinct from measured zero', () => {
    const tool = { adapter: 'codex', timestamp: now, outcome: 'success', kind: 'tool', id: '1', durationMs: 20 };
    const missing = model('2', 'codex', 100, undefined);
    const summary = statusSummary([tool, missing], true, translate, 'en');
    assert.match(summary.text, /1 calls/); assert.match(summary.description, /Measured tokens: —/); assert.match(summary.description, /Mean tool latency: 20 ms/);
    const zero = statusSummary([tool, missing, model('3', 'codex', 0, 0)], false, translate, 'en');
    assert.match(zero.text, /0 tokens/); assert.match(zero.description, /Measured responses: 1/); assert.match(zero.description, /stopped/);
    assert.ok(!zero.svg.includes('NaN')); assert.ok(!zero.svg.includes('Infinity'));
});

test('status card keeps readable weighted durations and accessible exact values', () => {
    const events = [{ id: 't1', adapter: 'codex', kind: 'tool', timestamp: 1, outcome: 'success', durationMs: 100 }, { id: 't2', adapter: 'codex', kind: 'tool', timestamp: 2, outcome: 'success', durationMs: 5100 }, model('m1', 'codex', 100, 20)];
    const status = statusSummary(events, true, translate, 'en');
    assert.match(status.text, /^\$\(telescope\) AUM/); assert.match(status.text, /120 tokens/); assert.match(status.description, /Mean tool latency: 2\.6 s/);
    assert.match(status.description, /Measured tokens: 120/); assert.ok(status.description.endsWith('Activity across all sources'));
    assert.match(status.tooltip, /data:image\/svg\+xml;base64,/); assert.equal((status.tooltip.match(/\]\(command:/g) || []).length, 3);
    for (const command of Object.values(statusCommands)) assert.ok(status.tooltip.includes('](command:' + command + ')'));
});

test('outcome bar matches dashboard counts, including HTTP outcomes and other observations', () => {
    const event = (kind, extra = {}) => ({ id: 'synthetic', adapter: 'codex', timestamp: now, outcome: 'unknown', kind, ...extra });
    const events = [event('api', { httpStatus: 503, outcome: 'success' }), event('tool', { outcome: 'error' }), event('api', { httpStatus: 200 }),
        event('model'), event('file'), event('web'), event('session'), event('decision', { decision: 'denied' }), event('compaction', { compactionCount: 0 })];
    const status = statusSummary(events, true, translate, 'en');
    for (const label of ['All activity: 9', 'Successful: 1', 'Failed: 2', 'Unknown: 1', 'Other: 5']) assert.ok(status.description.includes(label));
    const widths = [...status.svg.matchAll(/data-outcome="([^"]+)"[^>]*width="([\d.]+)"/g)].map(match => [match[1], Number(match[2])]);
    assert.deepEqual(widths.map(([key]) => key), ['success', 'error', 'unknown', 'other']);
    const total = widths.reduce((sum, [, width]) => sum + width, 0);
    for (const [index, count] of [1, 2, 1, 5].entries()) assert.ok(Math.abs(widths[index][1] / total - count / 9) < 1e-10);
});

test('outcome bars keep rare failures visible without changing counts or filling empty categories', () => {
    const events = Array.from({ length: 1000 }, (_, index) => model(String(index), 'codex', 0, 0, { outcome: index ? 'success' : 'error' }));
    const status = statusSummary(events, true, translate, 'en');
    const widths = [...status.svg.matchAll(/data-outcome="([^"]+)"[^>]*width="([\d.]+)"/g)].map(match => [match[1], Number(match[2])]);
    assert.deepEqual(widths.map(([key]) => key), ['success', 'error']);
    assert.ok(Math.abs(widths[1][1] / (widths[0][1] + widths[1][1]) - .01) < 1e-10);
    assert.match(status.description, /All activity: 1,000\. Successful: 999\. Failed: 1\. Unknown: 0\. Other: 0/);
    const empty = statusSummary([], false, translate, 'en'); assert.ok(!empty.svg.includes('data-outcome=')); assert.match(empty.description, /All activity: 0/);
});

test('cost mode includes only provider-reported model estimates and discloses coverage', () => {
    const events = [model('a', 'codex', 100, 10), model('b', 'claude', 100, 20, { costUsdMicros: 1234 }),
        { id: 'other', kind: 'tool', adapter: 'claude', timestamp: now, outcome: 'success', costUsdMicros: 9000000 }];
    const status = statusSummary(events, true, translate, 'en', { display: 'cost' });
    assert.match(status.text, /≈ \$0\.001234/); assert.match(status.description, /Codex\. Tool calls: 0\. Estimated cost: —/);
    assert.match(status.description, /Responses with cost: 0 \/ 1/); assert.match(status.description, /Responses with cost: 1 \/ 1/);
    const missing = statusSummary([events[0]], true, translate, 'en', { display: 'cost' }); assert.match(missing.text, /Cost unavailable/);
    const zero = statusSummary([model('c', 'claude', 0, 0, { costUsdMicros: 0 })], true, translate, 'en', { display: 'cost' });
    assert.match(zero.text, /\$0\.00/); assert.ok(!zero.text.includes('unavailable')); assert.ok(!zero.svg.includes('NaN'));
});

test('unsafe totals stay unknown and unsupported provider costs are excluded', () => {
    const events = [model('a', 'claude', 0, 0, { costUsdMicros: Number.MAX_SAFE_INTEGER }), model('b', 'claude', 0, 0, { costUsdMicros: Number.MAX_SAFE_INTEGER }), model('c', 'unsupported', 0, 0, { costUsdMicros: 5 })];
    const status = statusSummary(events, true, translate, 'en', { display: 'cost' }); assert.match(status.text, /Cost unavailable/);
    assert.ok(!status.svg.includes('NaN')); assert.ok(!status.svg.includes('Infinity')); assert.ok(!status.description.includes('unsupported'));
});

test('SVG and Markdown escaping prevent translated labels from injecting markup or command links', () => {
    const label = '[open](command:unsafe)|$(zap)<img onerror="bad">&';
    const status = statusSummary([model('a', 'codex', 100, 20)], true, source => ['Tool calls', 'Counts of tool calls, requests and other observations.'].includes(source) ? label : source, 'en');
    assert.ok(!status.svg.includes('<img')); assert.ok(!status.svg.includes('<script')); assert.ok(status.svg.includes('&lt;img'));
    assert.equal((status.tooltip.match(/\]\(command:/g) || []).length, 3);
    assert.ok(!status.tooltip.includes('](command:unsafe)'));
});

test('all supported theme kinds use local images and preserve measurement text', () => {
    const events = [model('a', 'codex', 100, 20)]; const cards = new Set();
    for (const theme of ['light', 'dark', 'highContrast', 'highContrastLight']) {
        const status = statusSummary(events, true, translate, 'en', { theme }); cards.add(status.svg);
        assert.match(status.description, /Measured tokens: 120/); assert.ok(!status.svg.includes('href='));
        assert.ok(!status.tooltip.includes('https:')); assert.ok(!status.tooltip.includes('http:'));
    }
    assert.equal(cards.size, 4);
});

test('popup retains its activity explanation and response coverage without optional info notes', () => {
    const events = [model('a', 'claude', 100, 20, { costUsdMicros: 1234 }), model('b', 'claude', undefined, undefined)];
    const status = statusSummary(events, true, translate, 'en', { display: 'cost' });
    assert.ok(!status.svg.includes('1% visual minimum')); assert.ok(!status.svg.includes('not subscription charges'));
    assert.match(status.description, /Responses with cost: 1 \/ 2/); assert.ok(!status.tooltip.includes('statusDetails'));
    assert.ok(!status.svg.includes('summary-info'));
    assert.ok(status.description.includes('Counts of tool calls, requests and other observations.'));
    assert.ok(!status.description.includes('1% visual minimum'));
    assert.ok(!status.description.includes('not subscription charges'));
    assert.ok(status.svg.includes('Activity across all sources</text>'));
    const mainImage = status.tooltip.split('\n\n')[0];
    assert.ok(!mainImage.includes('not subscription charges'));
    assert.equal((status.tooltip.match(/data:image\/svg\+xml;base64,/g) || []).length, 4);
    assert.equal((status.tooltip.match(/\]\(command:/g) || []).length, 3);
    const tokens = statusSummary(events, true, translate, 'en'); assert.match(tokens.description, /Measured responses: 1 \/ 2/);
    assert.ok(!status.description.includes('Estimated cost: 1 of 2 responses'));
});

test('source cards show live local receivers, file collection and active sources without retained events', () => {
    const events = [model('old', 'cursor', 1, 2)];
    const sources = { codex: { running: true, endpoint: 'http://127.0.0.1:4819' }, copilot: { running: true }, claude: { running: true, endpoint: 'http://127.0.0.1:4821' }, cursor: { running: false } };
    const status = statusSummary(events, true, translate, 'en', { sources });
    for (const text of ['127.0.0.1:4819: Collecting', '127.0.0.1:4821: Collecting', 'Local file export: Collecting', 'Stopped: Stopped']) assert.ok(status.description.includes(text));
    assert.ok(status.description.indexOf('Mean tool latency:') < status.description.indexOf('127.0.0.1:4819'), 'Host follows the four measurement rows.');
    assert.match(status.description, /Codex/); assert.match(status.description, /Copilot/); assert.match(status.description, /Claude Code/);
    for (const endpoint of ['https://remote.example.test:4819', 'http://secret@127.0.0.1:4819', 'http://127.0.0.1:4819/?secret=value']) {
        const safe = statusSummary([], true, translate, 'en', { sources: { codex: { running: true, endpoint } } });
        assert.ok(!safe.tooltip.includes('secret')); assert.ok(!safe.description.includes('remote.example.test'));
    }
});

test('selected display text has readable contrast in every supported theme', () => {
    const luminance = hex => {
        const channels = hex.slice(1).match(/../g).map(value => parseInt(value, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
        return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
    };
    for (const theme of ['light', 'dark', 'highContrast', 'highContrastLight']) {
        for (const display of ['tokens', 'cost']) {
            const status = statusSummary([], false, translate, 'en', { theme, display });
            const images = [...status.tooltip.matchAll(/data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/g)].map(match => Buffer.from(match[1], 'base64').toString());
            const button = images[display === 'tokens' ? images.length - 2 : images.length - 1];
            const background = luminance(button.match(/<rect[^>]*fill="(#[a-f0-9]+)"/)[1]);
            const foreground = luminance(button.match(/<text[^>]*fill="(#[a-f0-9]+)"/)[1]);
            const ratio = (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05);
            assert.ok(ratio >= 4.5, theme + ': normal text contrast must be at least 4.5:1');
        }
    }
});

test('compact status text retains token or cost cards and offers a shorter neutral choice', () => {
    const events = [model('a', 'claude', 100, 20, { costUsdMicros: 1234 })];
    for (const metric of ['tokens', 'cost']) for (const theme of ['dark', 'light', 'highContrast', 'highContrastLight']) {
        const status = statusSummary(events, true, translate, 'en', { display: 'none', metric, theme });
        assert.equal(status.text, '$(telescope) AUM');
        assert.match(status.description, metric === 'cost' ? /Estimated cost: \$0\.001234/ : /Measured tokens: 120/);
        const images = [...status.tooltip.matchAll(/data:image\/svg\+xml;base64,([^)]*)/g)].map(match => Buffer.from(match[1], 'base64').toString());
        const widths = images.slice(1).map(svg => Number(svg.match(/width="([^" ]+)"/)[1]));
        assert.ok(widths[0] < widths[1] && widths[0] < widths[2]);
        assert.ok(Math.abs(widths.reduce((sum, value) => sum + value, 0) - 380) < .1);
        assert.ok(!images[1].includes('#1d5f8e') && !images[1].includes('#1b5a87'), 'None uses a neutral selected background.');
        assert.ok(status.tooltip.includes('Hide measurements in status bar'));
    }
});
