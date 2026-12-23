// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { createRequire } = require('node:module');
const { resolve, join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { setImmediate: tick } = require('node:timers/promises');

function fixture(overrides = {}) {
    let panels = 0; const status = { shown: 0, show() { this.shown++; }, dispose() {} }; const themeListeners = new Set(); const activeColorTheme = { kind: overrides.theme || 2 };
    const commands = new Map(); const executed = []; const copied = []; const states = []; const notices = []; const dialogs = []; const receivers = [];
    const secret = 'a'.repeat(64); const vault = overrides.vault || new Map([['agent-usage-meter.receiver.token', secret]]);
    const files = new Map(overrides.exportExisting ? [[overrides.exportPath, 'old export']] : []); const workspaceState = overrides.workspaceState || new Map(); const readers = []; let stored = 0; let receive; let response = overrides.response; const settings = new Map(Object.entries(overrides.preferences || {}));
    let postError; let cleanupError = overrides.cleanupError;
    const panel = { visible: true, reveal() {}, dispose() {}, onDidDispose() {}, onDidChangeViewState: () => ({ dispose() {} }), webview: {
        cspSource: 'synthetic:', asWebviewUri: uri => ({ toString: () => 'synthetic:' + uri.fsPath }),
        onDidReceiveMessage: callback => { receive = callback; return { dispose() {} }; }, postMessage(state) {
            if (postError === 'throw') throw new Error('synthetic disposed view');
            if (postError === 'reject') return Promise.reject(new Error('synthetic disposed view'));
            states.push(state); return Promise.resolve(true);
        },
    } };
    class Receiver {
        constructor(_adapter, _store, _token, _changed, failed) { this.store = _store; this.adapter = _adapter; this.token = _token; this.failed = failed; this.stopped = 0; receivers.push(this); }
        async start(port) { if (overrides.listenError || (this.adapter.id === 'claude' && overrides.claudeListenError) || (this.adapter.id === 'cursor' && overrides.cursorListenError)) throw overrides.listenError || overrides.claudeListenError || overrides.cursorListenError; this.endpoint = 'http://127.0.0.1:' + port; }
        async stop() { this.stopped++; this.endpoint = undefined; }
    }
    class Reader {
        constructor(_path, consume, failed) { this.consume = consume; this.failed = failed; readers.push(this); this.running = false; }
        async start() { this.running = true; }
        async stop() { this.running = false; }
    }
    class AssistantSettings {
        managed = overrides.assistantManaged !== false;
        async status() { return { managed: this.managed, conflict: overrides.assistantConflict === true, mode: 'editor', supported: ['editor'] }; }
        async capturePath() { return '/synthetic/assistant.jsonl'; }
        async apply() { if (overrides.assistantApplyError) throw overrides.assistantApplyError; this.managed = true; }
        async restore() {}
    }
    const vscode = {
        MarkdownString: class { constructor(value, supportThemeIcons) { this.value = value; this.supportThemeIcons = supportThemeIcons; } },
        env: { language: 'en', clipboard: { writeText: async value => { if (overrides.clipboardError) throw overrides.clipboardError; copied.push(value); } } },
        Uri: { joinPath: (uri, ...parts) => ({ fsPath: join(uri.fsPath, ...parts) }), file: fsPath => ({ fsPath }) },
        ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 }, ConfigurationTarget: { Global: 1 }, ViewColumn: { One: 1 }, StatusBarAlignment: { Right: 2 },
        workspace: { isTrusted: overrides.trusted !== false, textDocuments: [], onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => { const snapshot = new Map(settings); return ({ inspect: key => ({ globalValue: snapshot.get(key) }), update: async (key, value) => { if (overrides.settingsError) throw failure('EPERM'); if (value === undefined) settings.delete(key); else settings.set(key, value); }, get: (key, fallback) => snapshot.has(key) ? snapshot.get(key) : key === 'port' ? 4819 : key === 'latencyWarningMs' && overrides.latencyWarningMs !== undefined ? overrides.latencyWarningMs : fallback }); } },
        commands: { executeCommand: async (...args) => { executed.push(args); if (overrides.revealError) throw overrides.revealError; }, registerCommand: (name, callback) => { commands.set(name, callback); return { dispose() {} }; } },
        window: {
            activeColorTheme, onDidChangeActiveColorTheme: callback => { themeListeners.add(callback); return { dispose() { themeListeners.delete(callback); } }; },
            createWebviewPanel: () => { panels++; return panel; }, createStatusBarItem: () => status,
            showOpenDialog: async () => undefined, showWarningMessage: async (text, ...choices) => { notices.push(text); dialogs.push({ text, choices }); return response; },
            showInformationMessage: async (text, options) => { dialogs.push({ text, options }); return undefined; },
            showSaveDialog: async () => overrides.exportPath ? { scheme: overrides.exportScheme || 'file', fsPath: overrides.exportPath } : undefined,
        },
    };
    const file = resolve(__dirname, '../out/extension.js'); const realRequire = createRequire(file); const loaded = { exports: {} };
    let exportModule;
    const loadExport = () => {
        if (!exportModule) {
            exportModule = { exports: {} };
            runInNewContext('(function(require,module,exports){' + readFileSync(resolve(__dirname, '../out/export-file.js'), 'utf8') + '\n})')(localRequire, exportModule, exportModule.exports);
        }
        return exportModule.exports;
    };
    const localRequire = name => name === './cursor-configuration' && overrides.cursor ? { ...realRequire(name), CursorConfiguration: class { constructor() { return overrides.cursor; } } } : name === './export-file' ? overrides.realExport ? realRequire(name) : loadExport() : name === './clock' ? { readSystemHourCycle: async () => 'h23' } : name === './claude-configuration' && overrides.claude ? { ...realRequire(name), ClaudeConfiguration: class { constructor() { return overrides.claude; } } } : name === './configuration' && overrides.coding ? { ...realRequire(name), CodexConfiguration: class { constructor() { return overrides.coding; } } } : name === './history' && overrides.history ? { LocalHistory: class { constructor() { return overrides.history; } } } : name === './assistant-reader' && overrides.assistant ? { AssistantReader: Reader } : name === './assistant-configuration' && overrides.assistant ? { AssistantConfiguration: AssistantSettings } : name === 'vscode' ? vscode : name === './receiver' ? { LocalReceiver: Receiver } :
        name === 'node:fs/promises' ? {
            readFile: async () => overrides.helperText || '// synthetic helper',
            lstat: async path => { if (!files.has(path)) throw failure('ENOENT'); return { isFile: () => true, dev: 1, ino: 1, size: files.get(path).length, mtimeMs: 0, ctimeMs: 0 }; },
            open: async (path, flag, mode) => {
                assert.equal(flag, 'wx'); assert.equal(mode, 0o600); if (files.has(path)) throw failure('EEXIST'); files.set(path, '');
                return { writeFile: async text => { files.set(path, text); }, sync: async () => {}, close: async () => {} };
            },
            mkdir: async () => { if (overrides.storageError) throw overrides.storageError; },
            writeFile: async (path, text, options) => { if (path === overrides.exportPath) { assert.equal(options.flag, 'wx'); assert.equal(options.mode, 0o600); if (overrides.exportError) throw overrides.exportError; if (files.has(path)) throw failure('EEXIST'); } files.set(path, text); }, rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
            rm: async path => { if (cleanupError) throw cleanupError; files.delete(path); },
        } : realRequire(name);
    const wrapper = runInNewContext('(function(require,module,exports){' + readFileSync(file, 'utf8') + '\n})', { setTimeout: overrides.clock?.setTimeout || setTimeout, clearTimeout: overrides.clock?.clearTimeout || clearTimeout, Date: overrides.clock?.Date || Date, setInterval, clearInterval, process: { ...process, env: { ...process.env, CODEX_HOME: '/synthetic/codex' } }, console });
    wrapper(localRequire, loaded, loaded.exports);
    loaded.exports.activate({
        extensionUri: { fsPath: overrides.extensionPath || '/synthetic/extension' }, globalStorageUri: { fsPath: '/synthetic/storage' },
        workspaceState: { get: (key, fallback) => workspaceState.get(key) ?? fallback, update: async (key, value) => workspaceState.set(key, value) },
        extension: { packageJSON: { version: '0.1.0' } }, subscriptions: [],
        secrets: {
            get: async key => { if (overrides.secretError) throw overrides.secretError; return vault.get(key); },
            store: async (key, value) => { if (overrides.secretError) throw overrides.secretError; vault.set(key, value); stored++; },
            delete: async key => { vault.delete(key); },
        },
    });
    return { status, panelCount: () => panels, changeTheme: kind => { activeColorTheme.kind = kind; for (const listener of themeListeners) listener(activeColorTheme); }, settings, dialogs, executed, repost: () => receive({ type: 'ready' }), draft: (panel, dirty) => receive({ type: 'draft', panel, dirty }), respond: value => { response = value; }, workspaceState, readers, copied, act: async (action, options) => {
        receive({ type: 'action', action, options });
        const deadline = Date.now() + 3000;
        do { await tick(); if (!states.at(-1)?.busy) return; } while (Date.now() < deadline);
        assert.fail('Synthetic dashboard action remained busy');
    }, run: action => commands.get('agent-usage-meter.' + action)(), close: loaded.exports.deactivate, receivers, states, notices, files, vault, stores: () => stored,
        last: () => states.at(-1), denyCleanup: error => { cleanupError = error; }, postFailure: value => { postError = value; } };
}
const failure = code => Object.assign(new Error('SYNTHETIC_PRIVATE_DATA /synthetic/private.env'), { code });

test('denied secret storage is acknowledged without listening, leaking details or leaving controls busy', async () => {
    const app = fixture({ secretError: failure('EACCES') });
    try {
        await app.run('start');
        assert.match(app.last().error, /secret storage.*keyring/);
        assert.equal(app.last().running, false); assert.equal(app.last().busy, false);
        assert.equal(app.receivers.length, 0);
        assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
        await app.run('setup'); assert.match(app.last().error, /secret storage/);
    } finally { await app.close(); }
});

test('workspace trust, local port conflicts and denied listeners produce actionable UI errors', async () => {
    for (const [options, message] of [
        [{ trusted: false }, /trusted workspace/], [{ listenError: failure('EADDRINUSE') }, /port is in use/],
        [{ listenError: failure('EPERM') }, /Access was denied/],
    ]) {
        const app = fixture(options);
        try {
            await app.run('start'); assert.match(app.last().error, message);
            assert.equal(app.last().running, false); assert.equal(app.last().busy, false);
            assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
        } finally { await app.close(); }
    }
});

test('failed receiver credential-file creation closes the listener and acknowledges storage failures', async () => {
    for (const [code, message] of [['EACCES', /Access was denied/], ['EROFS', /read-only/], ['ENOSPC', /Storage is full/]]) {
        const app = fixture({ storageError: failure(code) });
        try {
            await app.run('start'); assert.match(app.last().error, message);
            assert.equal(app.last().running, false); assert.equal(app.last().busy, false);
            assert.equal(app.receivers[0].stopped, 1);
        } finally { await app.close(); }
    }
});

test('runtime receiver failures stop collection and remain visible without exposing raw error details', async () => {
    const app = fixture();
    try {
        await app.run('start'); assert.equal(app.last().running, true);
        app.receivers[0].failed(failure('EPERM')); await tick();
        assert.match(app.last().error, /Access was denied/);
        assert.equal(app.last().running, false); assert.equal(app.receivers[0].stopped, 1);
        assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
    } finally { await app.close(); }
});

test('a closed webview does not produce unhandled rejections and the next update recovers', async () => {
    for (const mode of ['throw', 'reject']) {
        const app = fixture();
        try {
            app.postFailure(mode); await app.run('start'); await tick();
            app.postFailure(undefined); await app.run('clear');
            assert.equal(app.last().running, true); assert.equal(app.last().busy, false);
        } finally { await app.close(); }
    }
});

test('receiver shutdown survives denied credential-file cleanup and acknowledges it', async () => {
    const app = fixture();
    try {
        await app.run('start'); assert.equal(app.last().running, true);
        app.denyCleanup(failure('EACCES'));
        await app.run('stop'); assert.equal(app.last().running, false);
        assert.match(app.last().error, /Access was denied/);
        assert.equal(app.receivers[0].stopped, 1);
    } finally { await app.close(); }
});

test('extension upgrades preserve the receiver credential and refresh a helper at the same stable path', async () => {
    let vault; const stable = '/synthetic/storage/codex-hook.cjs';
    for (const version of ['0.1.0', '0.2.0']) {
        const helper = '// synthetic helper ' + version;
        const app = fixture({ vault, helperText: helper, extensionPath: '/synthetic/extensions/agent-usage-meter-' + version });
        try {
            await app.run('start'); assert.equal(app.last().running, true);
            assert.equal(app.stores(), 0, 'An upgrade must not silently rotate an existing credential.');
            assert.equal(app.files.get(stable), helper);
            assert.equal(JSON.parse(app.files.get('/synthetic/storage/receiver-4819.json')).token, 'a'.repeat(64));
            vault = app.vault;
        } finally { await app.close(); }
    }
});

test('providers collect together; tab changes, per-provider controls and restoration preserve the other collector', async () => {
    const app = fixture({ assistant: true });
    try {
        await app.run('start'); await app.act('provider-toggle', { provider: 'copilot' });
        assert.equal(app.last().receiverRunning, true); assert.equal(app.last().assistantRunning, true);
        await app.run('setup'); await app.act('setup-tab', { provider: 'copilot' });
        assert.equal(app.last().setupTab, 'copilot'); assert.equal(app.last().receiverRunning, true);
        await app.act('provider-toggle', { provider: 'codex' });
        assert.equal(app.last().receiverRunning, false); assert.equal(app.last().assistantRunning, true);
        assert.deepEqual(Array.from(app.last().enabledProviders), ['codex', 'copilot'], 'Pausing keeps configured integrations selected.');
        await app.act('toggle', { source: 'copilot' }); assert.equal(app.last().running, false);
        await app.act('toggle', { source: 'copilot' });
        assert.equal(app.last().receiverRunning, true); assert.equal(app.last().assistantRunning, true);
        await app.act('setup-restore'); assert.equal(app.last().receiverRunning, false); assert.equal(app.last().assistantRunning, true);
        app.respond('Start without applying'); await app.act('provider-toggle', { provider: 'codex' }); await app.act('assistant-restore');
        assert.equal(app.last().receiverRunning, true); assert.equal(app.last().assistantRunning, false);
    } finally { await app.close(); }
});

test('a receiver failure leaves the independent assistant reader running', async () => {
    const app = fixture({ assistant: true });
    try {
        await app.run('start'); await app.act('provider-toggle', { provider: 'copilot' });
        app.receivers[0].failed(failure('EPERM')); await tick();
        assert.equal(app.last().receiverRunning, false); assert.equal(app.last().assistantRunning, true); assert.equal(app.last().running, true);
        assert.match(app.last().error, /Access was denied/);
    } finally { await app.close(); }
});

test('resuming after an extension restart selects only explicitly enabled providers', async () => {
    const workspaceState = new Map([['agent-usage-meter.collection.providers', ['copilot']]]);
    const app = fixture({ assistant: true, workspaceState });
    try {
        await app.run('open'); await app.act('toggle', { source: 'all' });
        assert.equal(app.receivers.length, 0); assert.equal(app.last().assistantRunning, true);
        assert.deepEqual(Array.from(workspaceState.get('agent-usage-meter.collection.providers')), ['copilot']);
    } finally { await app.close(); }
});

test('global Start resumes enabled providers without enrolling the open setup tab or applying its draft', async () => {
    for (const selected of ['codex', 'copilot', 'claude']) {
        const workspaceState = new Map([['agent-usage-meter.collection.providers', ['codex']]]);
        const claude = claudeSettings(); let applications = 0;
        claude.apply = async () => { applications++; };
        const app = fixture({ workspaceState, assistant: true, assistantManaged: false, claude });
        try {
            await app.run('setup'); await app.act('setup-tab', { provider: selected });
            app.draft(selected, true); app.respond('Apply and start');
            await app.act('toggle');
            assert.equal(app.last().receiverRunning, true);
            assert.equal(app.last().assistantRunning, false);
            assert.equal(app.last().claudeRunning, false);
            assert.equal(app.last().setupTab, selected);
            assert.equal(app.dialogs.length, 0);
            assert.equal(applications, 0);
            assert.deepEqual([...app.last().enabledProviders], ['codex']);
            assert.deepEqual([...workspaceState.get('agent-usage-meter.collection.providers')], ['codex']);
            await app.act('toggle'); assert.equal(app.last().running, false);
            await app.act('toggle'); assert.equal(app.last().receiverRunning, true);
            assert.equal(app.last().claudeRunning, false);
        } finally { await app.close(); }
    }
});

test('global Start with no enabled integrations preserves the selected setup and starts nothing', async () => {
    const app = fixture({ claude: claudeSettings() });
    try {
        await app.run('setup'); await app.act('setup-tab', { provider: 'claude' });
        app.draft('claude', true); app.respond('Apply and start');
        await app.act('toggle');
        assert.equal(app.last().setupTab, 'claude');
        assert.equal(app.last().running, false);
        assert.equal(app.receivers.length, 0);
        assert.equal(app.dialogs.length, 0);
        assert.deepEqual([...app.last().enabledProviders], []);
    } finally { await app.close(); }
});

test('global Start discovers saved Codex setup in a workspace without remembered providers', async () => {
    const coding = { async observationOptions() { return {}; },
        async status() { return { managed: true, conflict: false, hook: 'disabled' }; } };
    const app = fixture({ coding, claude: claudeSettings() });
    try {
        await app.run('setup'); await app.act('setup-tab', { provider: 'claude' });
        await app.act('toggle');
        assert.equal(app.last().receiverRunning, true);
        assert.equal(app.last().claudeRunning, false);
        assert.deepEqual([...app.last().enabledProviders], ['codex']);
        assert.equal(app.dialogs.length, 0);
    } finally { await app.close(); }
});

test('saved provider discovery isolates unavailable integration settings', async () => {
    const coding = { async observationOptions() { return {}; }, async status() { return { managed: true, conflict: false, hook: 'disabled' }; } };
    const claude = { async status() { throw failure('EACCES'); } };
    const app = fixture({ coding, claude });
    try {
        await app.run('open'); await app.act('toggle');
        assert.equal(app.last().receiverRunning, true);
        assert.equal(app.last().claudeRunning, false);
        assert.match(app.last().error, /Claude Code:/);
        assert.ok(!app.last().error.includes('SYNTHETIC_PRIVATE_DATA'));
    } finally { await app.close(); }
});

test('Claude cannot bypass unapplied settings and stale saved selection does not start its receiver', async () => {
    for (const managed of [false, true]) {
        const claude = { ...claudeSettings(), async status() { return { managed, configured: false, conflict: false }; } };
        const app = fixture({ claude });
        try {
            await app.run('setup'); await app.act('setup-tab', { provider: 'claude' });
            app.respond('Start without applying'); await app.act('provider-toggle', { provider: 'claude' });
            assert.equal(app.last().claudeRunning, false);
            assert.equal(app.receivers.length, 0);
            assert.ok(!app.dialogs.at(-1).choices.includes('Start without applying'));
            assert.deepEqual([...app.last().enabledProviders], []);
        } finally { await app.close(); }
        const workspaceState = new Map([['agent-usage-meter.collection.providers', ['claude', 'codex']]]);
        const resumed = fixture({ workspaceState, claude });
        try {
            await resumed.run('start');
            assert.equal(resumed.last().claudeRunning, false);
            assert.equal(resumed.last().receiverRunning, true);
            assert.equal(resumed.receivers.filter(receiver => receiver.adapter.id === 'claude').length, 0);
            assert.equal(resumed.last().error, undefined);
            assert.deepEqual([...resumed.last().enabledProviders], ['codex']);
        } finally { await resumed.close(); }
    }
});


test('global resume prunes unapplied saved integrations and preserves that choice after restart', async () => {
    for (const selected of ['copilot', 'claude']) {
        const workspaceState = new Map([['agent-usage-meter.collection.providers', [selected, 'codex']]]);
        const claude = { ...claudeSettings(), async status() { return { managed: true, configured: false, conflict: false }; } };
        for (let restart = 0; restart < 2; restart++) {
            const app = fixture({ workspaceState, assistantManaged: false, claude });
            try {
                await app.run('start');
                assert.equal(app.last().receiverRunning, true);
                assert.equal(app.last().assistantRunning, false);
                assert.equal(app.last().claudeRunning, false);
                assert.equal(app.last().error, undefined);
                assert.deepEqual([...app.last().enabledProviders], ['codex']);
                assert.deepEqual([...workspaceState.get('agent-usage-meter.collection.providers')], ['codex']);
                assert.equal(app.dialogs.length, 0);
            } finally { await app.close(); }
        }
    }
});

test('global resume clears an unapplied selection without starting another integration', async () => {
    const workspaceState = new Map([['agent-usage-meter.collection.providers', ['claude']]]);
    const claude = { ...claudeSettings(), async status() { return { managed: false, configured: false, conflict: false }; } };
    const app = fixture({ workspaceState, claude });
    try {
        await app.run('open'); await app.act('toggle');
        assert.equal(app.last().running, false);
        assert.equal(app.last().error, undefined);
        assert.equal(app.last().setupTab, 'codex');
        assert.deepEqual([...app.last().enabledProviders], []);
        assert.equal(app.dialogs.length, 0);
    } finally { await app.close(); }
});

test('resume preserves configuration conflicts rather than treating them as unapplied setup', async () => {
    const workspaceState = new Map([['agent-usage-meter.collection.providers', ['claude', 'codex']]]);
    const claude = { ...claudeSettings(), async status() { return { managed: true, configured: false, conflict: true }; } };
    const app = fixture({ workspaceState, claude });
    try {
        await app.run('start');
        assert.equal(app.last().receiverRunning, true);
        assert.equal(app.last().claudeRunning, false);
        assert.match(app.last().error, /Claude Code: Resolve external configuration/);
        assert.deepEqual([...app.last().enabledProviders], ['claude', 'codex']);
    } finally { await app.close(); }
});

test('latency warning thresholds are bounded and hook installation requires applied settings', async () => {
    for (const [configured, expected] of [[undefined, 5000], [0, 0], [250, 250], [-1, 5000], [NaN, 5000], [86400001, 5000]]) {
        const app = fixture({ latencyWarningMs: configured });
        try {
            await app.run('open'); await app.act('setup-close'); assert.equal(app.last().latencyWarningMs, expected);
            await app.act('hook-toggle'); assert.match(app.last().error, /Apply configuration/);
            assert.equal(app.receivers.length, 0); assert.equal(app.last().busy, false);
        } finally { await app.close(); }
    }
});

test('clear history requires explicit confirmation, and cancellation preserves activity', async () => {
    const app = fixture();
    try {
        await app.run('start'); const event = { id: 'a'.repeat(24), adapter: 'codex', kind: 'tool', timestamp: Date.now(), outcome: 'success' };
        app.receivers[0].store.add([event]); await app.act('clear'); assert.equal(app.last().events.length, 1);
        app.respond('Clear history'); await app.act('clear'); assert.equal(app.last().events.length, 0); assert.equal(app.last().notice, 'History cleared.');
        assert.ok(app.notices.some(text => text.includes('source files are kept')));
    } finally { await app.close(); }
});
test('settings apply safely and close on success; failed changes preserve the open panel and previous values', async () => {
    const { defaults } = require('../out/preferences');
    const app = fixture();
    try {
        await app.run('settings'); assert.equal(app.last().settingsOpen, true);
        await app.act('settings-apply', { ...defaults, theme: 'light', maxEvents: 1000, tableRowLimit: 25 });
        assert.equal(app.settings.get('tableRowLimit'), 25); assert.equal(app.last().preferences.tableRowLimit, 25);
        assert.equal(app.last().error, undefined); assert.equal(app.last().settingsOpen, false); assert.equal(app.last().preferences.theme, 'light');
        await app.run('settings'); await app.act('settings-apply', { ...defaults, retentionDays: 7 });
        assert.match(app.last().error, /workspace folder/); assert.equal(app.last().settingsOpen, true);
        assert.equal(app.settings.get('theme'), 'light'); assert.equal(app.settings.get('retentionDays'), 0);
    } finally { await app.close(); }
});

 test('persisted optional names are not loaded when saved consent cannot be read', async () => {
    const calls = []; const history = { enabled: false, async configure(days) { calls.push(days); this.enabled = !!days; return days ? { events: [{ id: 'a'.repeat(24), adapter: 'codex', kind: 'file', outcome: 'unknown', timestamp: Date.now(), filePath: 'docs/SYNTHETIC_RETAINED_NAME.md' }], spans: [] } : undefined; }, async close() {}, async save() {} };
    const app = fixture({ preferences: { retentionDays: 7 }, history, secretError: failure('EACCES') });
    try {
        await app.run('open'); await app.act('settings');
        assert.match(app.last().error, /secret storage/); assert.deepEqual(calls, []);
        assert.equal(app.last().events.length, 0); assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_RETAINED_NAME'));
    } finally { await app.close(); }
});

test('history export requires consent and writes only sanitized metadata to a new private local file', async () => {
    const path = '/synthetic/export.json'; const app = fixture({ exportPath: path });
    try {
        await app.run('start'); app.receivers[0].store.add([{ id: 'a'.repeat(24), adapter: 'codex', kind: 'tool', outcome: 'success', timestamp: Date.now(), tool: 'read_file', arguments: 'SYNTHETIC_RAW_CONTENT' }]);
        await app.act('export', { format: 'json' }); assert.equal(app.files.has(path), false);
        app.respond('Choose file'); await app.act('export', { format: 'json' });
        assert.equal(app.last().notice, 'History exported.'); assert.equal(app.last().noticeExportName, 'export.json'); assert.equal(JSON.parse(app.files.get(path)).events.length, 1);
        assert.ok(!app.files.get(path).includes('SYNTHETIC_RAW_CONTENT')); assert.equal(app.last().events.length, 1);
    } finally { await app.close(); }
});
test('export replaces a file returned by the confirmed native Save dialog', async () => {
    const path = '/synthetic/history.json'; const app = fixture({ exportPath: path, exportExisting: true, response: 'Choose file' });
    try {
        await app.run('open'); await app.act('export', { format: 'json' });
        assert.equal(app.last().error, undefined); assert.equal(app.last().notice, 'History exported.');
        assert.ok(Array.isArray(JSON.parse(app.files.get(path)).events));
        assert.equal([...app.files.keys()].filter(name => name.endsWith('.tmp')).length, 0);
    } finally { await app.close(); }
});
test('confirmed Save destination reaches the real filesystem writer and replaces an existing export', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aum-export-entry-')); const path = join(directory, 'history.json');
    const app = fixture({ exportPath: path, response: 'Choose file', realExport: true });
    try {
        await writeFile(path, 'old export'); await app.run('open'); await app.act('export', { format: 'json' });
        assert.equal(app.last().error, undefined); assert.equal(app.last().notice, 'History exported.');
        assert.ok(Array.isArray(JSON.parse(await readFile(path, 'utf8')).events));
    } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
test('export reveal uses only the current host-owned URI and preserves the notice deadline and setup draft', async () => {
    const path = '/synthetic/export #1.json'; const app = fixture({ exportPath: path, response: 'Choose file' });
    try {
        await app.run('settings'); app.draft('settings', true);
        await app.act('export', { format: 'json' });
        const first = app.last(); assert.equal(first.noticeExportName, 'export #1.json');
        assert.ok(!JSON.stringify(first).includes('/synthetic/'));
        await app.act('export-reveal', { id: first.noticeId - 1, path: '/synthetic/other.json' });
        assert.equal(app.executed.length, 0);
        await app.act('export-reveal', { id: first.noticeId, path: '/synthetic/other.json' });
        assert.equal(app.executed.length, 1); assert.equal(app.executed[0][0], 'revealFileInOS');
        assert.equal(app.executed[0][1].fsPath, path);
        assert.equal(app.last().noticeExpiresAt, first.noticeExpiresAt); assert.equal(app.last().settingsOpen, true);
        assert.ok(!app.dialogs.some(dialog => dialog.text === 'Discard unsaved changes?'));
        await app.act('notice-dismiss', { id: first.noticeId });
        assert.equal(app.last().noticeExportName, undefined);
        await app.act('export-reveal', { id: first.noticeId }); assert.equal(app.executed.length, 1);
        await app.act('export', { format: 'json' }); const newer = app.last();
        await app.act('export-reveal', { id: first.noticeId }); assert.equal(app.executed.length, 1);
        await app.act('about'); assert.equal(app.last().noticeExportName, undefined);
        await app.act('export-reveal', { id: newer.noticeId }); assert.equal(app.executed.length, 1);
    } finally { await app.close(); }
});
test('expired export reveal is rejected and reveal failures never expose the path', async () => {
    let now = Date.now(); const clock = { Date: class extends Date { static now() { return now; } } };
    for (const expired of [true, false]) {
        const app = fixture({ clock, exportPath: '/synthetic/private-export.json', response: 'Choose file', revealError: failure('EACCES') });
        try {
            await app.run('open'); await app.act('export', { format: 'json' }); const first = app.last();
            if (expired) now += 15001;
            await app.act('export-reveal', { id: first.noticeId });
            assert.equal(app.executed.length, expired ? 0 : 1);
            if (!expired) assert.match(app.last().error, /Access was denied/);
            assert.ok(!JSON.stringify(app.states).includes('/synthetic/private-export.json'));
            assert.equal(app.last().busy, false);
        } finally { await app.close(); }
    }
});
test('non-local export locations, concurrent creation and denied writes are acknowledged without leaking paths', async () => {
    for (const options of [{ exportScheme: 'vscode-remote' }, { exportError: failure('EEXIST') }, { exportError: failure('EACCES') }]) {
        const app = fixture({ exportPath: '/synthetic/private-export.json', response: 'Choose file', ...options });
        try {
            await app.run('open'); await app.act('export', { format: 'csv' });
            assert.ok(app.last().error); assert.equal(app.files.has('/synthetic/private-export.json'), false);
            assert.equal(app.last().busy, false); assert.ok(!JSON.stringify(app.states).includes('/synthetic/private-export.json'));
        } finally { await app.close(); }
    }
});
test('denied editor settings updates leave Settings open and keep the previous preferences', async () => {
    const { defaults } = require('../out/preferences'); const app = fixture({ settingsError: true });
    try {
        await app.run('settings'); await app.act('settings-apply', { ...defaults, theme: 'light' });
        assert.equal(app.last().settingsOpen, true); assert.equal(app.last().preferences.theme, 'system');
        assert.match(app.last().error, /Access was denied/); assert.equal(app.last().busy, false);
        assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
    } finally { await app.close(); }
});

test('navigation replaces panels and cancelled discard prompts preserve unsaved settings', async () => {
    const app = fixture({ assistant: true });
    try {
        await app.run('settings'); app.draft('settings', true); await app.act('about');
        assert.equal(app.last().settingsOpen, true); assert.equal(app.last().aboutOpen, false);
        app.respond('Discard changes'); await app.act('about');
        assert.equal(app.last().settingsOpen, false); assert.equal(app.last().aboutOpen, true); assert.equal(app.last().setupTab, undefined);
        await app.run('setup'); assert.equal(app.last().aboutOpen, false);
        app.draft('codex', true); app.respond(undefined); await app.act('setup-tab', { provider: 'copilot' }); assert.equal(app.last().setupTab, 'codex');
        app.respond('Discard changes'); await app.act('setup-tab', { provider: 'copilot' }); assert.equal(app.last().setupTab, 'copilot');
        await app.run('settings'); assert.equal(app.last().setupTab, undefined); assert.equal(app.last().settingsOpen, true);
    } finally { await app.close(); }
});
test('starting an unconfigured receiver asks before applying or using manual settings', async () => {
    const app = fixture();
    try {
        await app.run('setup'); await app.act('provider-toggle', { provider: 'codex' });
        assert.equal(app.receivers.length, 0); assert.equal(app.last().setupTab, 'codex');
        assert.ok(app.dialogs.at(-1).choices.includes('Apply and start'));
        app.respond('Start without applying'); await app.act('provider-toggle', { provider: 'codex' });
        assert.equal(app.last().receiverRunning, true); assert.match(app.last().notice, /without applying/);
    } finally { await app.close(); }
});
test('Apply and start uses the reviewed form, closes setup and provides concrete restart instructions', async () => {
    let options; const coding = { async observationOptions() { return {}; }, async status() { return { managed: !!options, conflict: false, hook: 'disabled', options }; }, async apply(value) { options = value; } };
    const app = fixture({ coding });
    try {
        await app.run('setup'); app.respond('Apply and start');
        await app.act('provider-toggle', { provider: 'codex', setup: { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false } });
        assert.equal(options.path, '/synthetic/config.toml'); assert.equal(options.disableAnalytics, true);
        assert.equal(app.last().receiverRunning, true); assert.equal(app.last().setupTab, undefined);
        assert.match(app.last().notice, /Ctrl\+Shift\+P|Cmd\+Shift\+P/); assert.match(app.last().notice, /Developer: Reload Window/); assert.ok(!app.last().notice.includes('{0}'));
    } finally { await app.close(); }
});
test('updates and hook changes keep setup open and preserve paused collection', async () => {
    let options;
    const coding = { async observationOptions() { return {}; }, async status() { return { managed: !!options, conflict: false, hook: options?.files ? 'installed' : 'disabled', options }; }, async apply(value) { options = value; } };
    const app = fixture({ coding });
    const base = { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false };
    try {
        await app.run('setup'); await app.act('setup-apply', base);
        assert.equal(app.last().setupTab, undefined); assert.equal(app.last().receiverRunning, true);
        await app.run('setup'); app.draft('codex', true);
        await app.act('setup-apply', { ...base, disableFeedback: false });
        assert.equal(options.disableFeedback, false); assert.equal(app.last().setupTab, 'codex'); assert.equal(app.last().receiverRunning, true);
        await app.act('setup-close'); assert.equal(app.last().setupTab, undefined, 'A successful update clears the saved draft.');
        await app.run('stop'); await app.run('setup');
        await app.act('hook-toggle'); assert.equal(options.files, true); assert.equal(app.last().setupTab, 'codex'); assert.equal(app.last().receiverRunning, false);
        await app.act('check-hook'); assert.equal(app.last().setup.hook, 'installed');
        const result = app.dialogs.at(-1);
        assert.equal(result.text, 'Hook files: Configured.'); assert.equal(result.options.modal, true);
        assert.match(result.options.detail, /If target observations are missing/); assert.ok(result.options.detail.includes('/hooks'));
        assert.ok(!result.options.detail.includes(';')); assert.equal(app.last().notice, undefined);
        await app.act('hook-toggle'); assert.equal(options.files, false); assert.equal(app.last().setupTab, 'codex'); assert.equal(app.last().receiverRunning, false);
        assert.equal(app.last().error, undefined);
    } finally { await app.close(); }
});

test('hook installation applies the current setup draft without discarding it or changing collection state', async () => {
    for (const running of [false, true]) {
        let options;
        const coding = { async observationOptions() { return {}; }, async status() { return { managed: !!options, conflict: false, hook: options?.files ? 'installed' : 'disabled', options }; }, async apply(value) { options = value; } };
        const app = fixture({ coding });
        const base = { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false };
        try {
            await app.run('setup'); await app.act('setup-apply', base);
            if (!running) await app.run('stop');
            await app.run('setup'); app.draft('codex', true);
            const count = app.dialogs.length;
            await app.act('hook-toggle', { ...base, files: true, fileNames: true, domains: true, disableFeedback: false });
            assert.equal(app.dialogs.length, count, 'Install applies its draft instead of asking to discard it.');
            assert.equal(options.files, true); assert.equal(options.fileNames, true); assert.equal(options.domains, true);
            assert.equal(options.disableFeedback, false); assert.equal(app.last().receiverRunning, running);
            await app.act('setup-close'); assert.equal(app.dialogs.length, count, 'Successful installation clears the saved draft.');
        } finally { await app.close(); }
    }
});

test('provider setup notices share the 15-second notification lifetime', async () => {
    for (const selected of ['codex', 'copilot', 'claude']) {
        let now = Date.UTC(2026, 0, 1); const timers = new Map(); let options;
        const clock = { Date: class extends Date { static now() { return now; } },
            setTimeout(callback, ms) { if (ms !== 15000) return setTimeout(callback, ms); const handle = { unref() {} }; timers.set(handle, callback); return handle; },
            clearTimeout(handle) { if (!timers.delete(handle)) clearTimeout(handle); } };
        const coding = { async observationOptions() { return {}; }, async status() { return { managed: !!options, conflict: false, hook: 'disabled', options }; }, async apply(value) { options = value; } };
        const app = fixture({ coding, assistant: true, claude: claudeSettings(), clock });
        try {
            await app.run('setup'); await app.act('setup-tab', { provider: selected });
            await app.act(selected === 'codex' ? 'setup-apply' : selected === 'copilot' ? 'assistant-apply' : 'claude-apply',
                selected === 'codex' ? { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false } : selected === 'copilot' ? { mode: 'editor' } : { path: '/synthetic/user/settings.json' });
            assert.equal(app.last().noticeProvider, selected); assert.match(app.last().notice, /Configuration applied/);
            now += 15000; for (const callback of [...timers.values()]) callback();
            assert.equal(app.last().notice, undefined); assert.equal(app.last().noticeProvider, undefined);
            assert.equal(app.last().setup?.message, undefined); assert.equal(app.last().assistantSetup?.message, undefined);
        } finally { await app.close(); }
    }
});
test('first application closes setup, including a manually started Codex receiver', async () => {
    for (const selected of ['codex', 'claude']) {
        let options; const coding = { async observationOptions() { return {}; }, async status() { return { managed: !!options, conflict: false, hook: 'disabled', options }; }, async apply(value) { options = value; } };
        const app = fixture({ coding, claude: claudeSettings() });
        try {
            await app.run('setup'); await app.act('setup-tab', { provider: selected }); app.respond('Start without applying');
            await app.act('provider-toggle', { provider: selected });
            assert.equal(app.last().setupTab, selected); assert.equal(app.last()[selected === 'codex' ? 'receiverRunning' : 'claudeRunning'], selected === 'codex');
            await app.act(selected === 'codex' ? 'setup-apply' : 'claude-apply', selected === 'codex' ? { path: '/synthetic/config.toml', files: false, disableAnalytics: true, disableFeedback: true } : { path: '/synthetic/user/settings.json' });
            assert.equal(app.last().setupTab, undefined); assert.equal(app.last().error, undefined);
        } finally { await app.close(); }
    }
});
test('updating running Copilot and Claude settings keeps their setup tabs open', async () => {
    const app = fixture({ assistant: true, assistantManaged: false, claude: claudeSettings() });
    try {
        await app.run('assistant-setup'); await app.act('assistant-apply', { mode: 'editor' }); assert.equal(app.last().setupTab, undefined);
        await app.run('assistant-setup'); await app.act('assistant-apply', { mode: 'editor' }); assert.equal(app.last().setupTab, 'copilot'); assert.equal(app.last().assistantRunning, true);
        await app.act('setup-tab', { provider: 'claude' }); await app.act('claude-apply', { path: '/synthetic/user/settings.json' }); assert.equal(app.last().setupTab, undefined);
        await app.run('setup'); await app.act('setup-tab', { provider: 'claude' }); await app.act('claude-apply', { path: '/synthetic/user/settings.json' });
        assert.equal(app.last().setupTab, 'claude'); assert.equal(app.last().claudeRunning, true); assert.equal(app.last().assistantRunning, true);
    } finally { await app.close(); }
});
test('an unconfigured editor assistant can apply and start, but cannot bypass exporter setup', async () => {
    const app = fixture({ assistant: true, assistantManaged: false });
    try {
        await app.run('assistant-setup'); await app.act('provider-toggle', { provider: 'copilot', mode: 'editor' });
        assert.equal(app.readers.length, 0); assert.ok(!app.dialogs.at(-1).choices.includes('Start without applying'));
        app.respond('Apply and start'); await app.act('provider-toggle', { provider: 'copilot', mode: 'editor' });
        assert.equal(app.last().assistantRunning, true); assert.equal(app.last().setupTab, undefined);
    } finally { await app.close(); }
});

test('failed configuration application closes only the receiver started for that action', async () => {
    for (const alreadyRunning of [false, true]) {
        const coding = { async observationOptions() { return {}; }, async status() { return { managed: false, conflict: false, hook: 'disabled' }; }, async apply() { throw failure('EACCES'); } };
        const app = fixture({ coding });
        try {
            if (alreadyRunning) await app.run('start');
            await app.run('setup'); await app.act('setup-apply', { path: '/synthetic/config.toml', disableAnalytics: true, disableFeedback: true, files: false });
            assert.equal(app.last().receiverRunning, alreadyRunning); assert.equal(app.last().setupTab, 'codex');
            assert.match(app.last().error, /Access was denied/); assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
        } finally { await app.close(); }
    }
});

test('manual-start failure reports the error without claiming collection started', async () => {
    const app = fixture({ listenError: failure('EADDRINUSE'), response: 'Start without applying' });
    try {
        await app.run('setup'); await app.act('provider-toggle', { provider: 'codex' });
        assert.equal(app.last().running, false); assert.equal(app.last().notice, undefined); assert.match(app.last().error, /port is in use/);
    } finally { await app.close(); }
});

 test('notices keep their deadline on repost, dismiss by identity and expire after 15 seconds', async () => {
    const { defaults } = require('../out/preferences');
    let now = Date.UTC(2026, 0, 1); const timers = new Map();
    const clock = {
        Date: class extends Date { static now() { return now; } },
        setTimeout(callback, ms) {
            if (ms !== 15000) return setTimeout(callback, ms);
            const handle = { unref() {} }; timers.set(handle, callback); return handle;
        },
        clearTimeout(handle) { if (!timers.delete(handle)) clearTimeout(handle); },
    };
    const app = fixture({ clock });
    try {
        await app.run('settings'); await app.act('settings-apply', defaults);
        const first = app.last(); assert.equal(first.notice, 'Settings applied.');
        assert.equal(first.noticeExpiresAt, now + 15000); assert.equal(timers.size, 1);
        now += 5000; app.repost(); await tick();
        assert.equal(app.last().noticeId, first.noticeId); assert.equal(app.last().noticeExpiresAt, first.noticeExpiresAt);
        await app.act('notice-dismiss', { id: first.noticeId - 1 }); assert.equal(app.last().notice, first.notice);
        await app.act('notice-dismiss', { id: first.noticeId }); assert.equal(app.last().notice, undefined); assert.equal(timers.size, 0);
        app.repost(); await tick(); assert.equal(app.last().notice, undefined);
        await app.act('settings-apply', defaults);
        assert.equal(app.last().notice, first.notice); assert.ok(app.last().noticeId > first.noticeId);
        assert.equal(app.last().noticeExpiresAt, now + 15000);
        await app.act('notice-dismiss', { id: first.noticeId }); assert.equal(app.last().notice, first.notice);
        now += 15000; for (const callback of [...timers.values()]) callback();
        assert.equal(app.last().notice, undefined); assert.equal(timers.size, 0); assert.equal(app.last().busy, false);
        await app.act('settings-apply', defaults); assert.equal(timers.size, 1);
    } finally { await app.close(); }
    assert.equal(timers.size, 0, 'Disposal clears the pending notification timer.');
});

function claudeSettings(failed) {
    let options; let managed = false;
    return { async status() { return { options, managed, configured: managed, conflict: false }; },
        async apply(value) { if (failed) throw failed; options = value; managed = true; },
        async restore() { options = undefined; managed = false; } };
}
test('Claude setup has separate credentials and state; all three providers resume and restore independently', async () => {
    const app = fixture({ assistant: true, claude: claudeSettings() });
    try {
        await app.run('start'); await app.run('assistant-setup'); await app.act('assistant-apply', { mode: 'editor' });
        await app.run('setup'); await app.act('setup-tab', { provider: 'claude' });
        assert.equal(app.last().setupTab, 'claude'); assert.ok(app.last().claudeSetup.options.path.endsWith('settings.json'));
        app.draft('claude', true); await app.act('claude-apply', { path: '/synthetic/user/settings.json' });
        assert.equal(app.last().claudeRunning, true); assert.equal(app.last().running, true); assert.equal(app.last().setupTab, undefined);
        assert.equal(app.last().receiverRunning, true); assert.equal(app.last().assistantRunning, true);
        const coding = app.receivers.find(r => r.adapter.id === 'codex'), claude = app.receivers.find(r => r.adapter.id === 'claude');
        assert.notEqual(coding.token, claude.token); assert.notEqual(coding.endpoint, claude.endpoint);
        assert.deepEqual([...app.last().enabledProviders].sort(), ['claude', 'codex', 'copilot']);
        await app.act('provider-toggle', { provider: 'claude' }); assert.equal(app.last().claudeRunning, false); assert.equal(app.last().receiverRunning, true);
        await app.act('toggle'); assert.equal(app.last().running, false);
        await app.act('toggle'); assert.equal(app.last().claudeRunning, true); assert.equal(app.last().receiverRunning, true); assert.equal(app.last().assistantRunning, true);
        await app.run('setup'); await app.act('setup-tab', { provider: 'claude' }); await app.act('claude-restore');
        assert.equal(app.last().claudeRunning, false); assert.equal(app.last().receiverRunning, true); assert.equal(app.last().assistantRunning, true);
        assert.equal(app.last().setupTab, undefined); assert.ok(!app.last().enabledProviders.includes('claude'));
        assert.match(app.last().notice, /Claude Code.*restored/);
    } finally { await app.close(); }
});
test('denied Claude configuration closes only its newly created receiver and preserves other collection', async () => {
    const app = fixture({ claude: claudeSettings(failure('EPERM')) });
    try {
        await app.run('start'); await app.run('setup'); await app.act('setup-tab', { provider: 'claude' });
        await app.act('claude-apply', { path: '/synthetic/user/settings.json' });
        assert.equal(app.last().claudeRunning, false); assert.equal(app.last().receiverRunning, true); assert.equal(app.last().setupTab, 'claude');
        assert.match(app.last().error, /denied/); assert.equal(app.last().busy, false);
        assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
    } finally { await app.close(); }
});
test('Claude-only collection keeps Live active and a failed port bind never claims it started', async () => {
    for (const failed of [false, true]) {
        const app = fixture({ claude: claudeSettings(), claudeListenError: failed ? failure('EADDRINUSE') : undefined });
        try {
            await app.run('setup'); await app.act('setup-tab', { provider: 'claude' }); await app.act('claude-apply', { path: '/synthetic/user/settings.json' });
            assert.equal(app.last().running, !failed); assert.equal(app.last().claudeRunning, !failed); assert.equal(app.last().receiverRunning, false);
            if (failed) assert.match(app.last().error, /port is in use/);
            else { assert.ok(app.last().activeSince > 0); await app.act('stop'); assert.equal(app.last().running, false); await app.run('start'); assert.equal(app.last().claudeRunning, true); assert.equal(app.last().receiverRunning, false); }
        } finally { await app.close(); }
    }
});


test('an existing hook can be removed without integration settings or starting a receiver', async () => {
    let installed = true; let removed = 0;
    const coding = { async observationOptions() { return {}; },
        async status(path, command) { if (path) { assert.ok(path.endsWith('config.toml')); assert.match(command, /codex-hook\.cjs/); } return { managed: false, conflict: false, hook: installed ? 'installed' : 'disabled' }; },
        async removeUnmanagedHook(path, command) { assert.ok(path.endsWith('config.toml')); assert.match(command, /receiver-4819\.json/); installed = false; removed++; },
        async apply() { assert.fail('Removing an orphan must not apply agent configuration.'); }
    };
    const app = fixture({ coding });
    try {
        await app.run('setup'); assert.equal(app.last().setup.managed, false); assert.equal(app.last().setup.hook, 'installed');
        await app.act('check-hook'); assert.match(app.dialogs.at(-1).text, /Configured/); assert.equal(app.dialogs.at(-1).options.modal, true);
        const draft = { ...app.last().setup.options, files: true, fileNames: true, domains: true };
        app.draft('codex', true); const dialogs = app.dialogs.length;
        await app.act('hook-toggle', draft); assert.equal(removed, 1); assert.equal(app.receivers.length, 0);
        assert.equal(app.dialogs.length, dialogs, 'Removing an existing hook does not discard the form.');
        assert.equal(app.last().setup.options.fileNames, true); assert.equal(app.last().setup.options.domains, true);
        assert.equal(app.last().setup.hook, 'disabled'); assert.equal(app.last().setup.managed, false);
        assert.equal(app.last().notice, 'Target observation hook removed.'); assert.equal(app.last().setupTab, 'codex');
        await app.act('setup-close'); assert.equal(app.last().setupTab, 'codex', 'The unapplied setup draft remains dirty.');
    } finally { await app.close(); }
});

test('error notifications preserve deadlines, dismiss by identity and release timers on disposal', async () => {
    let now = Date.UTC(2026, 0, 1); const timers = new Map();
    const clock = { Date: class extends Date { static now() { return now; } },
        setTimeout(callback, ms) { if (ms !== 15000) return setTimeout(callback, ms); const handle = { unref() {} }; timers.set(handle, callback); return handle; },
        clearTimeout(handle) { if (!timers.delete(handle)) clearTimeout(handle); } };
    const app = fixture({ clock, listenError: failure('EADDRINUSE') });
    try {
        await app.run('start'); const first = app.last(); assert.match(first.error, /port is in use/); assert.equal(first.errorExpiresAt, now + 15000);
        now += 5000; app.repost(); await tick(); assert.equal(app.last().errorExpiresAt, first.errorExpiresAt);
        await app.act('error-dismiss', { id: first.errorId - 1 }); assert.equal(app.last().error, first.error);
        await app.act('error-dismiss', { id: first.errorId }); assert.equal(app.last().error, undefined); assert.equal(timers.size, 0);
        await app.run('start'); assert.ok(app.last().errorId > first.errorId); assert.equal(app.last().notice, undefined);
        await app.act('error-dismiss', { id: first.errorId }); assert.ok(app.last().error);
        now += 15000; for (const callback of [...timers.values()]) callback(); assert.equal(app.last().error, undefined); assert.equal(timers.size, 0);
        await app.run('start'); assert.equal(timers.size, 1);
    } finally { await app.close(); }
    assert.equal(timers.size, 0);
});


test('restore and reopen reset target consent; a hook is either removed or remains explicitly removable', async () => {
    for (const preExisting of [false, true]) {
        let options; let configured = preExisting; let removed = 0;
        const coding = { async observationOptions() { return {}; },
            async status() { return { managed: !!options, conflict: false, hook: configured ? 'installed' : 'disabled', options }; },
            async apply(value) { options = value; configured = value.files; },
            async restore() { options = undefined; configured = preExisting; },
            async removeUnmanagedHook() { configured = false; removed++; }
        };
        const app = fixture({ coding }); const path = '/synthetic/custom/config.toml';
        try {
            await app.run('setup'); await app.act('setup-apply', { path, files: true, fileNames: true, domains: true, disableAnalytics: true, disableFeedback: true });
            await app.run('setup'); assert.equal(app.last().setup.hook, 'installed');
            await app.act('setup-restore'); assert.equal(app.last().setupTab, undefined); assert.equal(app.last().receiverRunning, false);
            await app.run('setup'); const restored = app.last().setup;
            assert.equal(restored.options.path, path); assert.equal(restored.options.files, false);
            assert.equal(restored.options.fileNames, false); assert.equal(restored.options.domains, false); assert.equal(restored.managed, false);
            assert.equal(restored.hook, preExisting ? 'installed' : 'disabled');
            if (preExisting) { await app.act('hook-toggle'); assert.equal(removed, 1); assert.equal(app.last().setup.hook, 'disabled'); }
            await app.act('setup-apply', restored.options); assert.equal(options.files, false); assert.equal(configured, false);
            assert.equal(app.last().error, undefined);
        } finally { await app.close(); }
    }
});

test('hook checks distinguish missing files and external edits without claiming approval', async () => {
    for (const [status, expected] of [
        [{ managed: false, conflict: false, hook: 'disabled' }, /No matching hook/],
        [{ managed: true, conflict: true, hook: 'changed' }, /Reconcile external configuration edits/],
    ]) {
        const coding = { async observationOptions() { return {}; }, async status() { return status; } };
        const app = fixture({ coding });
        try {
            await app.run('setup'); await app.act('check-hook');
            const result = app.dialogs.at(-1);
            assert.equal(result.options.modal, true); assert.match(result.options.detail, expected);
            assert.equal(app.last().notice, undefined); assert.equal(app.receivers.length, 0);
            assert.equal(app.last().setupTab, 'codex');
        } finally { await app.close(); }
    }
});

test('failed Copilot settings application preserves its running reader and other providers', async () => {
    const app = fixture({ assistant: true, assistantApplyError: failure('EPERM') });
    try {
        await app.run('start'); await app.act('provider-toggle', { provider: 'copilot' });
        assert.equal(app.last().assistantRunning, true);
        await app.act('assistant-apply', { mode: 'editor' });
        assert.equal(app.last().assistantRunning, true);
        assert.equal(app.last().receiverRunning, true);
        assert.match(app.last().error, /Access was denied/);
    } finally { await app.close(); }
});

test('remembered providers all reject configuration conflicts without stopping healthy peers', async () => {
    for (const blocked of ['codex', 'copilot', 'claude']) {
        const coding = { async observationOptions() { return {}; }, async status() { return { managed: true, conflict: blocked === 'codex', hook: 'disabled' }; } };
        const claude = { ...claudeSettings(), async status() { return { managed: true, configured: true, conflict: blocked === 'claude' }; } };
        const workspaceState = new Map([['agent-usage-meter.collection.providers', ['codex', 'copilot', 'claude']]]);
        const app = fixture({ coding, claude, assistant: true, assistantConflict: blocked === 'copilot', workspaceState });
        try {
            await app.run('start');
            assert.equal(app.last().receiverRunning, blocked !== 'codex');
            assert.equal(app.last().assistantRunning, blocked !== 'copilot');
            assert.equal(app.last().claudeRunning, blocked !== 'claude');
            assert.match(app.last().error, /Resolve external configuration/);
            assert.equal(app.last().running, true);
            await app.run('stop'); assert.equal(app.last().running, false);
        } finally { await app.close(); }
    }
});

test('shutdown attempts every provider even when one cleanup fails', async () => {
    const app = fixture({ assistant: true, claude: claudeSettings() });
    try {
        await app.run('start'); await app.act('provider-toggle', { provider: 'copilot' });
        await app.act('claude-apply', { path: '/synthetic/user/settings.json' });
        app.denyCleanup(failure('EPERM')); await app.run('stop');
        assert.equal(app.last().running, false);
        assert.ok(app.receivers.every(receiver => receiver.stopped === 1));
        assert.ok(app.readers.every(reader => !reader.running));
        assert.match(app.last().error, /Access was denied/);
    } finally { await app.close(); }
});


test('path actions resolve retained IDs, preserve drafts and reject supplied paths or removed records', async () => {
    const app = fixture();
    try {
        await app.run('start');
        const event = { id: 'b'.repeat(24), adapter: 'codex', kind: 'file', timestamp: Date.now(), outcome: 'unknown', filePath: '/synthetic/project/src/file #1.ts', targetType: 'file', fileCategory: 'other' };
        app.receivers[0].store.add([event]); await app.run('settings'); app.draft('settings', true);
        for (const action of ['target-copy', 'target-reveal']) {
            await app.act(action, { id: 'missing', path: '/synthetic/injected' });
            await app.act(action, { path: event.filePath });
        }
        assert.equal(app.copied.length, 0); assert.equal(app.executed.length, 0);
        await app.act('target-copy', { id: event.id, path: '/synthetic/injected' });
        assert.deepEqual(app.copied, [event.filePath]); assert.equal(app.last().copiedTarget.id, event.id);
        assert.ok(app.last().copiedTarget.expiresAt > Date.now());
        assert.equal(app.last().settingsOpen, true); assert.equal(app.last().draftRevision, 0);
        assert.equal(app.last().events[0].pathDetails.folder, '/synthetic/project/src');
        await app.act('target-reveal', { id: event.id, path: '/synthetic/injected' });
        assert.equal(app.executed.length, process.platform === 'win32' ? 0 : 1);
        if (app.executed.length) { assert.equal(app.executed[0][0], 'revealFileInOS'); assert.equal(app.executed[0][1].fsPath, event.filePath); }
        assert.ok(!app.dialogs.some(dialog => dialog.text === 'Discard unsaved changes?'));
        app.receivers[0].store.redactTargets({});
        await app.act('target-copy', { id: event.id }); await app.act('target-reveal', { id: event.id });
        assert.equal(app.copied.length, 1); assert.equal(app.last().busy, false);
        app.receivers[0].store.clear();
        await app.act('target-copy', { id: event.id }); assert.equal(app.copied.length, 1);
    } finally { await app.close(); }
});
test('path action failures are sanitized and cannot start collection in an untrusted workspace', async () => {
    for (const action of ['target-copy', 'target-reveal']) {
        const app = fixture({ clipboardError: failure('EACCES'), revealError: failure('ENOENT') });
        try {
            await app.run('start'); const event = { id: 'c'.repeat(24), adapter: 'codex', kind: 'file', timestamp: Date.now(), outcome: 'unknown', filePath: process.platform === 'win32' ? 'C:/synthetic/private.env' : '/synthetic/private.env' };
            app.receivers[0].store.add([event]); await app.act(action, { id: event.id });
            assert.equal(app.last().copiedTarget, undefined);
            assert.match(app.last().error, /Could not/); assert.ok(!app.last().error.includes('private.env')); assert.equal(app.last().busy, false);
        } finally { await app.close(); }
        const untrusted = fixture({ trusted: false });
        try { await untrusted.run('open'); await untrusted.act(action, { id: 'c'.repeat(24) }); assert.equal(untrusted.receivers.length, 0); assert.equal(untrusted.executed.length, 0); assert.equal(untrusted.copied.length, 0); }
        finally { await untrusted.close(); }
    }
});


test('collection resumes after unrelated Codex changes while telemetry conflicts still block it', async () => {
    for (const collectionConflict of [false, true]) {
        const coding = { async observationOptions() { return {}; }, async status() { return { managed: true, conflict: true, collectionConflict, hook: 'disabled' }; } };
        const workspaceState = new Map([['agent-usage-meter.collection.providers', ['codex']]]);
        const app = fixture({ workspaceState, coding });
        try {
            await app.run('start');
            assert.equal(app.last().receiverRunning, !collectionConflict);
            if (collectionConflict) assert.match(app.last().error, /Resolve external configuration/);
            else assert.equal(app.last().error, undefined);
        } finally { await app.close(); }
    }
});

function cursorSettings(failed) {
    let options; let managed = false;
    return { async status() { return { options, managed, configured: managed, conflict: false }; },
        async observationOptions() { return options; },
        async apply(value) { if (failed) throw failed; options = value; managed = true; },
        async restore() { options = undefined; managed = false; } };
}
const cursorOptions = { path: '/synthetic/cursor/hooks.json', files: true, fileNames: true, domains: true };

test('Cursor setup and restoration leave other collectors and their target consent intact', async () => {
    const app = fixture({ cursor: cursorSettings(), assistant: true, claude: claudeSettings() });
    try {
        await app.run('start'); await app.run('setup'); await app.act('setup-tab', { provider: 'cursor' });
        assert.equal(app.last().cursorSetup.options.files, false);
        await app.act('cursor-apply', cursorOptions);
        assert.equal(app.last().cursorRunning, true); assert.equal(app.last().receiverRunning, true);
        const cursor = app.receivers.find(r => r.adapter.id === 'cursor'), codex = app.receivers.find(r => r.adapter.id === 'codex');
        assert.notEqual(cursor.token, codex.token); assert.notEqual(cursor.endpoint, codex.endpoint);
        const targets = [{ id: '1'.repeat(24), adapter: 'codex', kind: 'file', filePath: '/synthetic/codex/file.ts', fileCategory: 'other', operation: 'read', timestamp: Date.now(), outcome: 'unknown' },
            { id: '2'.repeat(24), adapter: 'cursor', kind: 'file', filePath: '/synthetic/cursor/file.ts', fileCategory: 'other', operation: 'read', timestamp: Date.now(), outcome: 'unknown' }];
        cursor.store.add(targets); await app.act('cursor-restore');
        assert.equal(app.last().cursorRunning, false); assert.equal(app.last().receiverRunning, true);
        assert.equal(cursor.store.snapshot().find(e => e.adapter === 'codex').filePath, targets[0].filePath);
        assert.equal(cursor.store.snapshot().find(e => e.adapter === 'cursor').filePath, undefined);
        assert.equal(app.files.has('/synthetic/storage/cursor-receiver-4822.json'), false);
    } finally { await app.close(); }
});

test('Cursor setup failures close its receiver and keep the existing Codex collector running', async () => {
    for (const overrides of [{ cursor: cursorSettings(failure('EPERM')) }, { cursor: cursorSettings(), cursorListenError: failure('EADDRINUSE') }]) {
        const app = fixture(overrides);
        try {
            await app.run('start'); await app.run('setup'); await app.act('setup-tab', { provider: 'cursor' }); await app.act('cursor-apply', cursorOptions);
            assert.equal(app.last().cursorRunning, false); assert.equal(app.last().receiverRunning, true);
            assert.ok(app.last().error); assert.ok(!JSON.stringify(app.states).includes('SYNTHETIC_PRIVATE_DATA'));
            assert.ok(!app.last().enabledProviders.includes('cursor')); assert.equal(app.files.has('/synthetic/storage/cursor-receiver-4822.json'), false);
        } finally { await app.close(); }
    }
});

test('Cursor setup requires workspace trust before creating a credential or listener', async () => {
    const app = fixture({ trusted: false, cursor: cursorSettings() });
    try {
        await app.run('setup'); await app.act('setup-tab', { provider: 'cursor' }); await app.act('cursor-apply', cursorOptions);
        assert.match(app.last().error, /trusted workspace/); assert.equal(app.receivers.length, 0); assert.equal(app.vault.has('agent-usage-meter.cursor.receiver.token'), false);
    } finally { await app.close(); }
});


test('activity window selection survives dashboard and extension recreation without changing settings', async () => {
    const workspaceState = new Map();
    const first = fixture({ workspaceState, preferences: { chartMinutes: 30 } });
    try {
        await first.run('open'); await first.act('chart-window', { minutes: 60 });
        assert.equal(first.last().chartMinutes, 60);
        assert.equal(workspaceState.get('agent-usage-meter.chartMinutes'), 60);
        assert.equal(first.settings.get('chartMinutes'), 30);
        for (const minutes of ['15', 0, 1440, 15.5, null]) await first.act('chart-window', { minutes });
        assert.equal(workspaceState.get('agent-usage-meter.chartMinutes'), 60);
    } finally { await first.close(); }
    const reopened = fixture({ workspaceState, preferences: { chartMinutes: 15 } });
    try {
        await reopened.run('open'); await reopened.act('settings');
        assert.equal(reopened.last().chartMinutes, 60);
        assert.equal(reopened.last().preferences.chartMinutes, 15);
        await reopened.act('chart-window', { minutes: 30 });
        assert.equal(reopened.last().chartMinutes, 30);
    } finally { await reopened.close(); }
});

test('invalid saved activity windows fall back to the configured default', async () => {
    for (const minutes of ['60', 0, 1440, null]) {
        const app = fixture({ workspaceState: new Map([['agent-usage-meter.chartMinutes', minutes]]), preferences: { chartMinutes: 30 } });
        try {
            await app.run('open'); await app.act('settings');
            assert.equal(app.last().chartMinutes, undefined);
            assert.equal(app.last().preferences.chartMinutes, 30);
        } finally { await app.close(); }
    }
});


test('status bar uses local SVG cards and trusts only its display choices', async () => {
    const app = fixture();
    try {
        await app.run('start'); app.receivers[0].store.add([{ id: 'a'.repeat(24), adapter: 'codex', kind: 'model', timestamp: Date.now(), outcome: 'success', inputTokens: 100, outputTokens: 20 }]);
        await app.run('open'); app.repost(); await tick();
        assert.match(app.status.text, /120 tokens/); assert.match(app.status.accessibilityInformation.label, /Measured responses: 1/);
        assert.deepEqual(Array.from(app.status.tooltip.isTrusted.enabledCommands), ['agent-usage-meter.statusTokens', 'agent-usage-meter.statusCost', 'agent-usage-meter.statusNone']);
        assert.equal(app.status.tooltip.supportHtml, false); assert.equal(app.status.tooltip.supportThemeIcons, true); assert.equal(app.status.command, 'agent-usage-meter.statusOpen');
        const previous = app.status.tooltip; app.repost(); await tick(); assert.equal(app.status.tooltip, previous, 'Unchanged data keeps the existing hover.');
        app.changeTheme(1); assert.notEqual(app.status.tooltip.value, previous.value, 'The rendered card follows the editor theme.');
    } finally { await app.close(); }
});

test('status display choices persist without starting collection or opening a dashboard', async () => {
    const workspaceState = new Map(); const app = fixture({ workspaceState });
    try {
        await app.run('statusCost'); assert.match(app.status.text, /Cost unavailable/);
        assert.equal(workspaceState.get('agent-usage-meter.statusDisplay'), 'cost');
        assert.equal(app.receivers.length, 0); assert.equal(app.states.length, 0);
        await Promise.all([app.run('statusTokens'), app.run('statusCost'), app.run('statusTokens')]);
        assert.equal(workspaceState.get('agent-usage-meter.statusDisplay'), 'tokens'); assert.ok(!app.status.text.includes('Cost unavailable'));
        await app.run('statusCost');
    } finally { await app.close(); }
    const restored = fixture({ workspaceState });
    try { await restored.run('statusCost'); assert.match(restored.status.text, /Cost unavailable/); assert.equal(restored.receivers.length, 0); }
    finally { await restored.close(); }
});

test('model ranking metric persists across recreation, rejects invalid actions and stays workspace-local', async () => {
    const workspaceState = new Map(); const first = fixture({ workspaceState });
    try {
        await first.run('open'); await first.act('model-ranking', { metric: 'responses' });
        assert.equal(first.last().modelRanking, 'responses');
        for (const value of [undefined, null, {}, { metric: 'cost' }, { metric: ['tokens'] }]) await first.act('model-ranking', value);
        assert.equal(workspaceState.get('agent-usage-meter.modelRanking'), 'responses');
        await Promise.all(['tokens', 'responses', 'tokens', 'responses'].map(metric => first.act('model-ranking', { metric })));
        assert.equal(workspaceState.get('agent-usage-meter.modelRanking'), 'responses'); assert.equal(first.receivers.length, 0);
    } finally { await first.close(); }
    const reopened = fixture({ workspaceState }); const isolated = fixture();
    try {
        await reopened.run('open'); await reopened.act('settings'); await isolated.run('open'); await isolated.act('settings');
        assert.equal(reopened.last().modelRanking, 'responses'); assert.equal(isolated.last().modelRanking, 'tokens');
    } finally { await reopened.close(); await isolated.close(); }
});


test('startup stays idle by default and commands create one dashboard instance', async () => {
    const app = fixture();
    try {
        assert.equal(app.status.shown, 0); assert.equal(app.panelCount(), 0);
        assert.equal(app.receivers.length, 0); assert.equal(app.readers.length, 0); assert.equal(app.stores(), 0);
        await app.run('open'); await app.run('open');
        assert.equal(app.status.shown, 1); assert.equal(app.panelCount(), 1);
        assert.equal(app.receivers.length, 0); assert.equal(app.readers.length, 0);
    } finally { await app.close(); }
});

test('startup opt-in shows the status without opening a panel or resuming saved collectors', async () => {
    const workspaceState = new Map([['agent-usage-meter.collection.providers', ['codex', 'claude', 'copilot', 'cursor']]]);
    const app = fixture({ preferences: { showStatusBarOnStartup: true }, workspaceState });
    try {
        assert.equal(app.status.shown, 1); assert.equal(app.panelCount(), 0);
        assert.equal(app.receivers.length, 0); assert.equal(app.readers.length, 0); assert.equal(app.stores(), 0);
        await app.run('statusTokens');
        assert.equal(app.panelCount(), 0); assert.equal(app.states.length, 0);
        assert.match(app.status.accessibilityInformation.label, /Local monitoring stopped/);
    } finally { await app.close(); }
    const restricted = fixture({ trusted: false, preferences: { showStatusBarOnStartup: true } });
    try { assert.equal(restricted.status.shown, 0); assert.equal(restricted.receivers.length, 0); }
    finally { await restricted.close(); }
});

test('startup visibility preference persists and applies on the next activation', async () => {
    const app = fixture(); let saved;
    try {
        await app.run('settings');
        await app.act('settings-apply', { ...require('../out/preferences').defaults, showStatusBarOnStartup: true });
        assert.equal(app.settings.get('showStatusBarOnStartup'), true); assert.equal(app.last().settingsOpen, false);
        assert.equal(app.receivers.length, 0); saved = Object.fromEntries(app.settings);
    } finally { await app.close(); }
    const reopened = fixture({ preferences: saved });
    try { assert.equal(reopened.status.shown, 1); assert.equal(reopened.panelCount(), 0); assert.equal(reopened.receivers.length, 0); }
    finally { await reopened.close(); }
});

async function historyWindows(check) {
    const directory = await mkdtemp(join(tmpdir(), 'aum-history-windows-'));
    const { LocalHistory } = require('../out/history');
    const worker = resolve(__dirname, '../dist/history-worker.cjs');
    const windows = [];
    const open = (options = {}) => {
        const history = new LocalHistory(worker, directory);
        const app = fixture({ history, preferences: { retentionDays: 7 },
            coding: { observationOptions: async () => ({}), status: async () => ({ managed: false, conflict: false }) },
            cursor: { observationOptions: async () => ({}) }, ...options });
        windows.push(app); return { app, history };
    };
    const other = new LocalHistory(worker, directory);
    try { await check({ open, other, directory }); }
    finally { for (const app of windows) await app.close(); await other.close(); await rm(directory, { recursive: true, force: true }); }
}
const retainedEvent = id => ({ id: id.repeat(24), adapter: 'codex', kind: 'tool', tool: 'synthetic-tool', timestamp: Date.now(), outcome: 'success' });

for (const operation of ['Codex restore', 'Cursor restore', 'unmanaged hook removal']) test('history ownership is required before ' + operation + ', including retries and mutation failures', async () => historyWindows(async ({ open, other }) => {
    const selected = operation === 'Cursor restore' ? 'cursor' : 'codex';
    const removingHook = operation === 'unmanaged hook removal';
    const action = removingHook ? 'hook-toggle' : selected === 'cursor' ? 'cursor-restore' : 'setup-restore';
    let managed = !removingHook, installed = true, calls = 0, denyChange = false;
    const options = { path: selected === 'cursor' ? '/synthetic/hooks.json' : '/synthetic/config.toml', files: true, fileNames: true, domains: true, disableAnalytics: true, disableFeedback: true };
    const change = async () => {
        calls++;
        if (denyChange) throw failure('EPERM');
        managed = false; installed = false;
    };
    const configuration = {
        status: async () => ({ managed, configured: managed, conflict: false, hook: installed ? 'installed' : 'missing', options: managed ? options : undefined }),
        observationOptions: async () => managed ? options : {}, restore: change, removeUnmanagedHook: change,
    };
    const workspaceState = new Map([['agent-usage-meter.collection.providers', [selected]]]);
    const event = { ...retainedEvent('d'), adapter: selected, ...(removingHook ? {} : { kind: 'file', filePath: '/synthetic/project/source.ts' }) };
    await other.configure(7, 5000); await other.save({ events: [event], spans: [] }); await other.close();
    const { app } = open({ workspaceState, [selected === 'cursor' ? 'cursor' : 'coding']: configuration });
    await app.run('setup');
    if (selected === 'cursor') await app.act('setup-tab', { provider: selected });
    const view = () => app.last()[selected === 'cursor' ? 'cursorSetup' : 'setup'];
    const previous = JSON.stringify(view());
    await other.configure(7, 5000);

    await app.act(action);
    assert.match(app.last().error, /another window/);
    assert.equal(calls, 0, 'A refused writer cannot restore configuration or remove a hook.');
    assert.equal(JSON.stringify(view()), previous, 'A refused action preserves the setup options and status.');
    assert.deepEqual(Array.from(app.last().enabledProviders), [selected]);
    assert.equal(app.last().events[0].filePath, event.filePath);
    assert.equal(other.enabled, true, 'The other window keeps ownership.');
    await other.close();

    denyChange = true;
    await app.act(action);
    assert.ok(app.last().error); assert.equal(calls, 1);
    assert.equal(JSON.stringify(view()), previous);
    assert.deepEqual(Array.from(app.last().enabledProviders), [selected]);
    assert.equal((await other.configure(7, 5000)).events[0].filePath, event.filePath, 'A failed configuration edit preserves history and releases the temporary writer.');
    await other.close();

    denyChange = false;
    await app.act(action);
    assert.equal(app.last().error, undefined); assert.equal(calls, 2);
    assert.equal(view().managed, false); assert.equal(view().hook, 'missing');
    assert.deepEqual(Array.from(app.last().enabledProviders), removingHook ? [selected] : []);
    assert.deepEqual(Array.from(workspaceState.get('agent-usage-meter.collection.providers')), removingHook ? [selected] : []);
    const saved = await other.configure(7, 5000);
    assert.equal(saved.events.length, 1); assert.equal(saved.events[0].id, event.id);
    assert.equal(saved.events[0].filePath, undefined, 'A successful retry persists target redaction and releases ownership.');
}));

test('Stop collection flushes history and releases its writer lock while the dashboard stays open', async () => historyWindows(async ({ open, other }) => {
    const { app } = open();
    await app.run('start'); assert.equal(app.last().running, true);
    const event = retainedEvent('1'); app.receivers[0].store.add([event]);
    await app.run('stop'); assert.equal(app.last().running, false);
    const saved = await other.configure(7, 5000);
    assert.equal(saved.events.length, 1); assert.equal(saved.events[0].id, event.id);
    assert.equal(app.panelCount(), 1);
}));

test('opening a stopped dashboard restores history without keeping the writer lock', async () => historyWindows(async ({ open, other }) => {
    const event = retainedEvent('2');
    await other.configure(7, 5000); await other.save({ events: [event], spans: [] }); await other.close();
    const { app } = open(); await app.run('settings');
    assert.equal(app.last().events[0].id, event.id); assert.equal(app.last().running, false);
    assert.equal((await other.configure(7, 5000)).events[0].id, event.id);
}));

test('resuming a stopped window reloads another window updates and does not resurrect cleared history', async () => historyWindows(async ({ open, other }) => {
    const { app, history } = open(); await app.run('start');
    app.receivers[0].store.add([retainedEvent('3')]); await app.run('stop');
    await other.configure(7, 5000); await other.save({ events: [retainedEvent('4')], spans: [] }); await other.close();
    await app.run('start'); assert.deepEqual(app.last().events.map(event => event.id), ['4'.repeat(24)]);
    await app.run('stop');
    assert.equal(history.enabled, false);
    await other.configure(7, 5000); await other.save({ events: [], spans: [] }); await other.close();
    await app.run('start'); assert.equal(app.last().events.length, 0); await app.run('stop');
    assert.equal((await other.configure(7, 5000)).events.length, 0);
}));

test('an occupied history blocks collection until its owner stops, then retry restores the latest data', async () => historyWindows(async ({ open, other }) => {
    await other.configure(7, 5000); await other.save({ events: [retainedEvent('5')], spans: [] });
    const { app } = open(); await app.run('start');
    assert.equal(app.last().running, false); assert.equal(app.receivers.length, 0); assert.match(app.last().error, /another window/);
    await other.close(); await app.run('start');
    assert.equal(app.last().running, true); assert.equal(app.last().events[0].id, '5'.repeat(24));
    assert.equal(app.last().error, undefined); await app.run('stop');
}));

test('a normal extension shutdown releases its workspace history and reopening restores it', async () => historyWindows(async ({ open, other }) => {
    const first = open(); await first.app.run('start'); first.app.receivers[0].store.add([retainedEvent('6')]);
    await first.app.close();
    const next = open(); await next.app.run('settings');
    assert.equal(next.app.last().events[0].id, '6'.repeat(24)); assert.equal(next.app.last().error, undefined);
    assert.equal((await other.configure(7, 5000)).events[0].id, '6'.repeat(24));
}));

test('clearing history in an idle window updates persisted history and releases the temporary writer', async () => historyWindows(async ({ open, other }) => {
    const { app } = open(); await app.run('settings');
    await other.configure(7, 5000); await other.save({ events: [retainedEvent('7')], spans: [] }); await other.close();
    app.respond('Clear history'); await app.run('clear');
    assert.equal(app.last().events.length, 0); assert.equal(app.last().notice, 'History cleared.');
    assert.equal((await other.configure(7, 5000)).events.length, 0);
}));

test('the last provider stop releases history while stopping only one of several providers keeps ownership', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aum-history-providers-'));
    const { LocalHistory } = require('../out/history'); const worker = resolve(__dirname, '../dist/history-worker.cjs');
    const history = new LocalHistory(worker, directory); const other = new LocalHistory(worker, directory);
    const app = fixture({ history, preferences: { retentionDays: 7 }, assistant: true,
        coding: { observationOptions: async () => ({}), status: async () => ({ managed: false, conflict: false }) }, cursor: { observationOptions: async () => ({}) } });
    try {
        await app.run('start'); await app.act('provider-toggle', { provider: 'copilot' });
        assert.equal(app.last().assistantRunning, true);
        await app.act('provider-toggle', { provider: 'codex' });
        assert.equal(app.last().receiverRunning, false); assert.equal(app.last().assistantRunning, true);
        await assert.rejects(other.configure(7, 5000), /another window/);
        await app.act('provider-toggle', { provider: 'copilot' });
        assert.equal(app.last().running, false); await other.configure(7, 5000);
    } finally { await app.close(); await other.close(); await rm(directory, { recursive: true, force: true }); }
});

test('failed stop-time saves release ownership and retry only unsaved changes over the latest snapshot', async () => historyWindows(async ({ open, other, directory }) => {
    const { app } = open(); await app.run('start');
    app.receivers[0].store.add([retainedEvent('8')]); await app.run('stop'); await app.run('start');
    app.receivers[1].store.add([retainedEvent('9')]);
    const path = join(directory, 'history.sqlite'); const bytes = await readFile(path); await rm(path); await require('node:fs/promises').mkdir(path);
    await app.run('stop'); assert.equal(app.last().running, false); assert.match(app.last().error, /Cannot read or write/);
    await assert.rejects(readFile(join(directory, '.history.lock')), { code: 'ENOENT' });
    await rm(path, { recursive: true }); await writeFile(path, bytes);
    await other.configure(7, 5000); await other.save({ events: [retainedEvent('a')], spans: [] }); await other.close();
    await app.run('start');
    assert.deepEqual(new Set(app.last().events.map(event => event.id)), new Set(['9'.repeat(24), 'a'.repeat(24)]));
    await app.run('stop');
}));

test('export from an idle dashboard uses the latest saved history and releases the temporary writer', async () => historyWindows(async ({ open, other }) => {
    const path = '/synthetic/latest-history.json';
    const { app } = open({ exportPath: path, response: 'Choose file' }); await app.run('settings');
    await other.configure(7, 5000); await other.save({ events: [retainedEvent('b')], spans: [] }); await other.close();
    await app.act('export', { format: 'json' });
    assert.equal(app.last().error, undefined);
    assert.equal(JSON.parse(app.files.get(path)).events[0].id, 'b'.repeat(24));
    assert.equal((await other.configure(7, 5000)).events[0].id, 'b'.repeat(24));
}));

test('compact status mode persists and remembers the current popup metric without collecting', async () => {
    const workspaceState = new Map(); const app = fixture({ workspaceState });
    try {
        await app.run('statusCost'); await app.run('statusNone');
        assert.equal(app.status.text, '$(telescope) AUM');
        assert.equal(workspaceState.get('agent-usage-meter.statusDisplay'), 'none');
        assert.equal(workspaceState.get('agent-usage-meter.statusMetric'), 'cost');
        assert.equal(app.panelCount(), 0); assert.equal(app.receivers.length, 0);
    } finally { await app.close(); }
    const restored = fixture({ workspaceState, preferences: { showStatusBarOnStartup: true } });
    try {
        await restored.run('statusNone');
        assert.equal(restored.status.text, '$(telescope) AUM');
        await restored.run('statusOpen');
        assert.equal(restored.panelCount(), 1);
        assert.ok(restored.executed.some(args => args[0] === 'workbench.action.showHover'));
        assert.equal(restored.receivers.length, 0);
        await restored.run('statusTokens');
        assert.equal(workspaceState.get('agent-usage-meter.statusDisplay'), 'tokens');
    } finally { await restored.close(); }
});

for (const mode of ['none', 'tokens', 'cost']) test('status ' + mode + ' survives activation with restored history and no new selection', async () => historyWindows(async ({ open }) => {
    const workspaceState = new Map(); const preferences = { retentionDays: 7, showStatusBarOnStartup: true };
    const first = open({ workspaceState, preferences }).app;
    await first.run('start');
    first.receivers[0].store.add([{ id: 'c'.repeat(24), adapter: 'codex', kind: 'model', timestamp: Date.now(), outcome: 'success', inputTokens: 100, outputTokens: 20 }]);
    if (mode !== 'cost') await first.run('statusCost');
    await first.run({ none: 'statusNone', tokens: 'statusTokens', cost: 'statusCost' }[mode]); await first.close();
    const restored = open({ workspaceState, preferences }).app;
    assert.equal(restored.panelCount(), 0); assert.equal(restored.receivers.length, 0);
    await restored.run('statusOpen');
    assert.equal(workspaceState.get('agent-usage-meter.statusDisplay'), mode);
    if (mode === 'none') assert.equal(restored.status.text, '$(telescope) AUM');
    else assert.match(restored.status.text, mode === 'tokens' ? /120 tokens$/ : /Cost unavailable$/);
    assert.match(restored.status.tooltip.value, mode === 'tokens' ? /Measured tokens/ : /Estimated cost/);
    assert.equal(restored.receivers.length, 0);
}));
