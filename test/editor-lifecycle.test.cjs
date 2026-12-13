// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { closeEditor } = require('./editor-lifecycle.cjs');

test('editor teardown closes the actual browser before disconnecting and stopping its launcher', async () => {
    const calls = []; let running = true;
    const browser = {
        newBrowserCDPSession: async () => ({ send: async command => { calls.push(command); running = false; } }),
        close: async () => { calls.push('disconnect'); },
    };
    await closeEditor(browser, { kill: () => calls.push('launcher') }, 'http://127.0.0.1:1', async () => {
        if (!running) { throw new Error('synthetic editor stopped'); }
        return {};
    });
    assert.deepEqual(calls, ['Browser.close', 'disconnect', 'launcher']);
});

test('teardown handles the expected connection loss while Electron closes', async () => {
    let disconnected = false; let launcherStopped = false;
    await closeEditor({
        newBrowserCDPSession: async () => ({ send: async () => { throw new Error('synthetic target closed'); } }),
        close: async () => { disconnected = true; },
    }, { kill: () => { launcherStopped = true; } }, 'http://127.0.0.1:1', async () => { throw new Error('synthetic editor stopped'); });
    assert.equal(disconnected, true); assert.equal(launcherStopped, true);
});
