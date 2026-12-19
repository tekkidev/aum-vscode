// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
function demoEvents(now = Date.now()) {
    const result = [];
    for (let i = 0; i < 72; i++) {
        const tool = ['read_file', 'apply_patch', 'run_tests'][i % 3];
        result.push({ id: `demo-${i}`, adapter: 'codex', kind: 'tool', tool, session: 'demo-session',
            timestamp: now - (72 - i) * 18000, outcome: i % 13 === 0 ? 'error' : 'success', durationMs: 15 + i * 7 });
        if (i % 6 === 0) { result.push({ id: `model-${i}`, adapter: 'codex', kind: 'model', model: 'example-model', session: 'demo-session',
            timestamp: now - (72 - i) * 18000, outcome: 'success', inputTokens: 1100 + i * 9, outputTokens: 150 + i }); }
    }
    result.push({ id: 'demo-warning', adapter: 'codex', kind: 'file', tool: 'read_file', session: 'demo-session', timestamp: now - 20000,
        outcome: 'unknown', fileCategory: 'sensitive-pattern', operation: 'read' });
    result.push({ id: 'target-doc', adapter: 'codex', kind: 'file', timestamp: now - 10000, session: 'demo-session',
        tool: 'read_file', outcome: 'unknown', fileCategory: 'other', fileType: 'documentation', targetType: 'file', filePath: '/work/example/docs/guide.md', operation: 'read' });
    result.push({ id: 'target-domain', adapter: 'codex', kind: 'web', timestamp: now - 9000, session: 'demo-session', tool: 'fetch_document', outcome: 'unknown', domain: 'docs.example.test' });
    result.push({ id: 'api-error', adapter: 'codex', kind: 'api', timestamp: now - 8000, outcome: 'unknown', httpStatus: 429, attempt: 2 });
    for (const [i, decision] of ['approved', 'denied', 'unknown'].entries()) {
        result.push({ id: 'approval-' + i, adapter: 'codex', kind: 'decision', timestamp: now - 7000 + i, tool: 'read_file', outcome: 'unknown', decision });
    }
    return result;
}

/** Deterministic, fictional activity for screenshots. Never reads agent files. */
function screenshotEvents(now = Date.now()) {
    const result = []; const providers = ['codex', 'copilot', 'claude'];
    const tools = ['read_file', 'apply_patch', 'run_tests', 'search_workspace', 'list_files'];
    let seed = 37831;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const contexts = [26000, 9000, 120000];
    const growth = [7200, 2800, 7800];
    let preCompactionTokens;
    for (let minute = 14; minute >= 0; minute--) {
        const calls = random() < .14 ? 0 : 6 + Math.floor(random() ** 1.4 * 43);
        for (let i = 0; i < calls; i++) {
            const adapter = providers[Math.floor(random() * providers.length)];
            const timestamp = now - minute * 60000 - 59000 + Math.floor(random() * 56000);
            result.push({ id: 'screenshot-tool-' + minute + '-' + i, adapter, kind: 'tool', tool: tools[Math.floor(random() * tools.length)],
                session: 'example-' + adapter, timestamp, toolInputBytes: adapter === 'claude' ? 120 + Math.floor(random() * 900) : undefined, toolOutputBytes: adapter === 'claude' ? 800 + Math.floor(random() ** 2 * 38000) : undefined, durationMs: 70 + Math.floor(random() ** 2 * 2400), outcome: random() < .012 ? 'error' : 'success' });
        }
        for (const [i, adapter] of providers.entries()) {
            if (minute === 4 && adapter === 'claude') { preCompactionTokens = contexts[i]; contexts[i] = 20000; }
            const responses = calls ? (random() < .28 ? 0 : 1 + Number(random() > .76)) : 0;
            for (let response = 0; response < responses; response++) {
                contexts[i] += growth[i] + Math.floor(random() * 3500);
                const input = random() < .13 ? 500 + Math.floor(random() * 2600) : contexts[i] + Math.floor(random() * 700);
                const cached = Math.floor(input * (minute === 4 && adapter === 'claude' ? .25 : .58 + random() * .35));
                const output = 70 + Math.floor(random() ** 2 * 2200);
                result.push({ id: 'screenshot-model-' + minute + '-' + i + '-' + response, adapter, kind: 'model', model: ['example-code-model', 'example-assistant-model', 'example-reasoning-model'][i], session: 'example-' + adapter,
                    timestamp: now - minute * 60000 - 55000 + Math.floor(random() * 52000), durationMs: adapter === 'copilot' ? 250 + Math.floor(random() * 1600) : undefined, outcome: 'success', inputTokens: input, cachedTokens: cached, cacheWriteTokens: adapter === 'codex' ? undefined : Math.floor(input * .05), costUsdMicros: adapter === 'claude' ? Math.round((input - cached * .9) * 2.5 + output * 8) : undefined, outputTokens: output, reasoningTokens: adapter === 'copilot' && random() > .15 ? Math.floor(output * (.2 + random() * .5)) : undefined, firstTokenMs: adapter === 'copilot' && random() > .15 ? 80 + Math.floor(random() ** 2 * 150) : undefined });
            }
        }
    }
    // Keep a measured response in the current minute for the recent token readouts.
    result.findLast(event => event.kind === 'model').timestamp = now - 1000;
    result.push({ id: 'screenshot-target', adapter: 'codex', kind: 'file', session: 'example-codex', timestamp: now - 8000, tool: 'read_file', outcome: 'unknown', fileCategory: 'other', fileType: 'documentation', targetType: 'file', filePath: '/work/example/docs/guide.md', operation: 'read' });
    result.push({ id: 'screenshot-warning', adapter: 'codex', kind: 'file', session: 'example-codex', timestamp: now - 7000, tool: 'read_file', outcome: 'unknown', fileCategory: 'sensitive-pattern', filePath: '/work/example/.env', operation: 'read' });
    result.push({ id: 'screenshot-domain', adapter: 'codex', kind: 'web', session: 'example-codex', timestamp: now - 6000, tool: 'fetch_document', outcome: 'unknown', domain: 'docs.example.test' });
    for (let i = 0; i < 18; i++) result.push({ id: 'screenshot-api-' + i, adapter: i % 2 ? 'codex' : 'claude', kind: 'api', timestamp: now - i * 40000 - 3000, durationMs: 250 + i * 113 % 1500, outcome: i === 7 ? 'error' : 'success', httpStatus: i === 7 ? 429 : 200, attempt: 1 });
    for (let i = 0; i < 8; i++) result.push({ id: 'screenshot-decision-' + i, adapter: 'codex', kind: 'decision', timestamp: now - i * 80000 - 1000, tool: i % 2 ? 'apply_patch' : 'read_file', outcome: 'unknown', decision: i === 3 ? 'denied' : 'approved' });
    result.push({ id: 'screenshot-compaction', adapter: 'claude', kind: 'compaction', session: 'example-claude', timestamp: now - 300000, outcome: 'success', compactionCount: 1, compactionType: 'auto', preTokens: preCompactionTokens, postTokens: 20000, durationMs: 3200 });
    result.push({ id: 'screenshot-counter', adapter: 'codex', kind: 'compaction', timestamp: now - 180000, outcome: 'unknown', compactionCount: 2, compactionType: 'remote' });
    result.push({ id: 'screenshot-failed-compaction', adapter: 'copilot', kind: 'compaction', timestamp: now - 120000, outcome: 'error', compactionCount: 1 });
    return result.sort((a, b) => a.timestamp - b.timestamp);
}
module.exports = { demoEvents, screenshotEvents };
