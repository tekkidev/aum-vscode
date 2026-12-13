// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readSystemHourCycle } = require('../out/clock');

test('desktop clock preference takes precedence over a conflicting JavaScript locale', async () => {
    for (const [setting, cycle] of [["'24h'", 'h23'], ["'12h'", 'h12']]) {
        const calls = [];
        assert.equal(await readSystemHourCycle('linux', async (command, args) => {
            calls.push([command, args]); return setting;
        }), cycle);
        assert.deepEqual(calls, [['gsettings', ['get', 'org.gnome.desktop.interface', 'clock-format']]]);
    }
});

test('Linux without GNOME uses LC_TIME, with native Intl when no system setting is available', async () => {
    for (const [pattern, cycle] of [['%H:%M:%S', 'h23'], ['%r', 'h12'], ['%I:%M:%S %p', 'h12']]) {
        assert.equal(await readSystemHourCycle('linux', async command => command === 'locale' ? `t_fmt="${pattern}"` : ''), cycle);
    }
    const native = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
    const expected = ['h11', 'h12'].includes(native) ? 'h12' : 'h23';
    assert.equal(await readSystemHourCycle('linux', async () => ''), expected);
    assert.equal(await readSystemHourCycle('win32', async () => { assert.fail('No Linux commands on Windows'); }), expected);
    assert.equal(await readSystemHourCycle('darwin', async () => { assert.fail('No Linux commands on macOS'); }), expected);
});
