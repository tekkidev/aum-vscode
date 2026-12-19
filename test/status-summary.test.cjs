// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { statusSummary } = require('../out/status-summary');
const now = 1800000000000;
const translate = (source, ...args) => source.replace(/\{(\d+)\}/g, (_, i) => args[i]);

test('status bar uses retained coverage and measured zero without allocating tokens to tools', () => {
    const base = { adapter: 'codex', timestamp: now, outcome: 'success' };
    const tool = { ...base, kind: 'tool', id: '1', durationMs: 20 };
    const missing = { ...base, kind: 'model', id: '2', inputTokens: 100 };
    const summary = statusSummary([tool, missing], true, translate, 'en');
    assert.match(summary.text, /1 calls/); assert.match(summary.tooltip, /\| Measured tokens \| \*\*—\*\* \|/); assert.match(summary.tooltip, /\| Mean tool latency \| \*\*20 ms\*\* \|/);
    const zero = statusSummary([tool, missing, { ...missing, id: '3', inputTokens: 0, outputTokens: 0 }], false, translate, 'en');
    assert.match(zero.text, /0 tokens/); assert.match(zero.tooltip, /\| Measured responses \| \*\*1\*\* \|/); assert.match(zero.tooltip, /stopped/);
});

test('status hover keeps readable durations and a plain scope note at the bottom', () => {
    const events = [{ id: 't1', adapter: 'codex', kind: 'tool', timestamp: 1, outcome: 'success', durationMs: 100 }, { id: 't2', adapter: 'codex', kind: 'tool', timestamp: 2, outcome: 'success', durationMs: 5100 }, { id: 'm1', adapter: 'codex', kind: 'model', timestamp: 3, outcome: 'success', inputTokens: 100, outputTokens: 20 }];
    const status = statusSummary(events, true, translate, 'en');
    assert.match(status.text, /120 tokens/); assert.ok(status.tooltip.includes('**2\\.6 s**'));
    assert.ok(!status.tooltip.includes('command:'));
    assert.ok(status.tooltip.endsWith('\n\nActivity across all sources'));
    assert.ok(!status.tooltip.includes('_Activity across all sources_'));
    assert.ok(!status.tooltip.includes('---\n')); assert.ok(!status.tooltip.includes('$(info)'));
});

test('status hover separates sources and keeps translated labels as plain text', () => {
    const events = ['codex', 'claude'].map((adapter, i) => ({ id: String(i), adapter, timestamp: now, kind: 'tool', outcome: 'success' }));
    const label = '[open](command:unsafe)|$(zap)<img>';
    const status = statusSummary(events, true, source => source === 'Tool calls' ? label : source, 'en');
    assert.match(status.tooltip, /\| Codex \| \|/); assert.match(status.tooltip, /\| Claude Code \| \|/);
    assert.ok(!status.tooltip.includes(label)); assert.ok(!status.tooltip.includes('$(zap)')); assert.ok(!status.tooltip.includes('<img>'));
});
