// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { setTimeout: delay } = require('node:timers/promises');

/** Playwright disconnects from a CDP browser; it does not terminate Electron. */
async function closeEditor(browser, child, endpoint, probe = fetch) {
    try {
        if (browser) {
            try {
                const session = await browser.newBrowserCDPSession();
                await session.send('Browser.close');
            } catch { /* A closed target can disconnect before replying. */ }
            finally { await browser.close().catch(() => {}); }
        }
        for (let i = 0; i < 50; i++) {
            try { await probe(endpoint + '/json/version', { signal: AbortSignal.timeout(500) }); }
            catch { return; }
            await delay(100);
        }
        throw new Error('The isolated editor did not shut down. Its temporary profile was retained for diagnosis.');
    } finally { child.kill(); }
}
module.exports = { closeEditor };
