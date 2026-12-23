// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { resolve } = require('node:path');
const { defaults, validatePreferences, readPreferences } = require('../out/preferences');
const { localeFor, loadTranslations, translate } = require('../out/localization');

test('settings validate types, supported choices and safe bounds; invalid external values use defaults', () => {
    assert.deepEqual(validatePreferences(defaults), defaults);
    for (const maxEvents of [1000, 1500, 20000]) assert.equal(validatePreferences({ ...defaults, maxEvents }).maxEvents, maxEvents);
    for (const maxEvents of [999, 20001, 1500.5, '', null]) {
        assert.throws(() => validatePreferences({ ...defaults, maxEvents }));
        assert.equal(readPreferences((key, fallback) => key === 'maxEvents' ? maxEvents : fallback).maxEvents, defaults.maxEvents);
    }
    for (const timeFormat of ['system', '12h', '24h']) assert.equal(validatePreferences({ ...defaults, timeFormat }).timeFormat, timeFormat);
    assert.equal(readPreferences((_key, fallback) => fallback).timeFormat, 'system');
    for (const changes of [{ retentionDays: '7' }, { retentionDays: 8 }, { maxEvents: 30000 }, { port: 80 }, { claudePort: 80 }, { claudePort: 65536 }, { latencyWarningMs: -1 }, { theme: '<script>' }, { language: '../private' }, { chartMinutes: 1440 }, { defaultSource: 'remote' }, { exportFormat: 'html' }, { timeFormat: '13h' }, { timeFormat: true }]) assert.throws(() => validatePreferences({ ...defaults, ...changes }));
    assert.deepEqual(readPreferences((key, fallback) => key === 'port' ? 'invalid' : fallback), defaults);
    assert.equal(readPreferences((key, fallback) => key === 'port' ? 4821 : fallback).port, 4821, 'Adding a receiver does not reset an existing port choice.');
});
test('table display limits are bounded, persisted and default safely for existing users', () => {
    assert.equal(defaults.tableRowLimit, 100);
    for (const tableRowLimit of [10, 25, 100, 125, 1000]) {
        assert.equal(validatePreferences({ ...defaults, tableRowLimit }).tableRowLimit, tableRowLimit);
        assert.equal(readPreferences((key, fallback) => key === 'tableRowLimit' ? tableRowLimit : fallback).tableRowLimit, tableRowLimit);
    }
    for (const tableRowLimit of [undefined, null, '100', 0, 9, 1001, 20000, 25.5, NaN, Infinity, -Infinity]) {
        assert.throws(() => validatePreferences({ ...defaults, tableRowLimit }));
        assert.equal(readPreferences((key, fallback) => key === 'tableRowLimit' ? tableRowLimit : fallback).tableRowLimit, 100);
    }
    const manifest = require('../package.json').contributes.configuration.properties['agent-usage-meter.tableRowLimit'];
    const { tableRowLimits } = require('../out/table-limits');
    assert.deepEqual([manifest.minimum, manifest.maximum, manifest.default], [tableRowLimits.min, tableRowLimits.max, tableRowLimits.default]);
});
test('all requested languages have complete matching catalogues, placeholders and native manifest strings', async () => {
    const files = fs.readdirSync(resolve(__dirname, '../media/locales')).filter(name => /^bundle\.l10n\..+\.json$/.test(name));
    assert.equal(files.length, 18); const base = JSON.parse(fs.readFileSync(resolve(__dirname, '../media/locales/bundle.l10n.json')));
    for (const [source, value] of Object.entries(base)) assert.equal(value, source, 'English source catalogues retain the original message.');
    for (const file of files) {
        const data = JSON.parse(fs.readFileSync(resolve(__dirname, '../media/locales', file))); assert.deepEqual(Object.keys(data).sort(), Object.keys(base).sort());
        for (const [source, target] of Object.entries(data)) { assert.equal(typeof target, 'string'); assert.ok(target.trim()); assert.deepEqual((target.match(/\{\d+\}/g) || []).sort(), (source.match(/\{\d+\}/g) || []).sort(), 'Placeholders for ' + source); }
        const locale = file.slice('bundle.l10n.'.length, -'.json'.length); const native = JSON.parse(fs.readFileSync(resolve(__dirname, '../package.nls.' + locale + '.json')));
        assert.deepEqual(Object.keys(native).sort(), Object.keys(require('../package.nls.json')).sort());
        assert.equal(native['command.start'], 'Agent Usage Meter: ' + data['Start collection'], 'The command and dashboard describe the same collection action.');
        const loaded = await loadTranslations(resolve(__dirname, '..'), locale); assert.equal(translate(loaded, 'Settings'), data.Settings);
    }
    for (const locale of ['th-TH', 'ms-MY', 'id-ID']) assert.equal(localeFor('system', locale), locale.slice(0, 2));
    assert.equal(localeFor('system', 'pt-PT'), 'pt-br'); assert.equal(localeFor('system', 'zh-TW'), 'en'); assert.equal(localeFor('system', 'nb-NO'), 'nb'); assert.equal(localeFor('system', 'no-NO'), 'nb'); assert.equal(localeFor('system', 'fr-FR'), 'fr');
    assert.deepEqual(await loadTranslations(resolve(__dirname, '..'), '../../private'), {});
});

test('existing profiles retain their other settings when defaults are added', () => {
    const old = { theme: 'light', port: 4937, maxEvents: 2000 };
    const restored = readPreferences((key, fallback) => Object.hasOwn(old, key) ? old[key] : fallback);
    assert.equal(restored.theme, 'light'); assert.equal(restored.port, 4937); assert.equal(restored.maxEvents, 2000);
});


test('startup visibility is opt-in, typed and compatible with existing settings', () => {
    assert.equal(defaults.showStatusBarOnStartup, false);
    assert.equal(readPreferences((_key, fallback) => fallback).showStatusBarOnStartup, false);
    for (const value of [true, false]) assert.equal(validatePreferences({ ...defaults, showStatusBarOnStartup: value }).showStatusBarOnStartup, value);
    for (const value of ['true', 1, null, undefined]) {
        assert.throws(() => validatePreferences({ ...defaults, showStatusBarOnStartup: value }));
        assert.equal(readPreferences((key, fallback) => key === 'showStatusBarOnStartup' ? value : fallback).showStatusBarOnStartup, false);
    }
    const manifest = require('../package.json');
    assert.ok(manifest.activationEvents.includes('onStartupFinished'));
    assert.equal(manifest.contributes.configuration.properties['agent-usage-meter.showStatusBarOnStartup'].default, false);
});
