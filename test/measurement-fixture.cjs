// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
/** Independent synthetic measurements shared by calculation and rendered-dashboard checks. */
module.exports = now => {
    const session = provider => ({ codex: 'a', claude: 'b', cursor: 'c', copilot: 'd' }[provider]).repeat(24);
    const values = [
        { adapter: 'codex', kind: 'tool', tool: 'tool_command', outcome: 'success', durationMs: 100 },
        { adapter: 'codex', kind: 'tool', tool: 'tool_command', outcome: 'error', durationMs: 5100 },
        { adapter: 'claude', kind: 'tool', tool: 'Read', outcome: 'unknown', durationMs: 0, toolInputBytes: 40, toolOutputBytes: 100 },
        { adapter: 'cursor', kind: 'tool', tool: 'Read', outcome: 'success', durationMs: 600 },
        { adapter: 'copilot', kind: 'tool', tool: 'Edit', outcome: 'success', durationMs: 300 },
        { adapter: 'codex', kind: 'model', model: 'audit-model', inputTokens: 395811, outputTokens: 89, cachedTokens: 200000 },
        { adapter: 'claude', kind: 'model', model: 'audit-model', inputTokens: 10000, outputTokens: 500, cachedTokens: 2000, cacheWriteTokens: 1000, costUsdMicros: 3000 },
        { adapter: 'copilot', kind: 'model', model: 'audit-model', inputTokens: 200, outputTokens: 50, cachedTokens: 100, reasoningTokens: 10, firstTokenMs: 20, durationMs: 1000 },
        { adapter: 'codex', kind: 'model', model: 'audit-model', outputTokens: 10 },
        { adapter: 'codex', kind: 'api', outcome: 'success', httpStatus: 200, durationMs: 50 },
        { adapter: 'claude', kind: 'api', outcome: 'error', httpStatus: 500, durationMs: 150 },
        { adapter: 'codex', kind: 'decision', tool: 'tool_command', decision: 'approved' },
        { adapter: 'claude', kind: 'decision', tool: 'Read', decision: 'denied' },
        { adapter: 'codex', kind: 'decision', tool: 'tool_command', decision: 'unknown' },
        { adapter: 'codex', kind: 'file', tool: 'Read', filePath: '/synthetic/.env', fileCategory: 'sensitive-pattern', fileType: 'other', targetType: 'file', operation: 'read' },
        { adapter: 'cursor', kind: 'file', tool: 'Read', filePath: '/synthetic/docs/readme.md', fileCategory: 'other', fileType: 'documentation', targetType: 'file', operation: 'read' },
        { adapter: 'codex', kind: 'web', domain: 'docs.example.test' },
        { adapter: 'codex', kind: 'web', domain: 'docs.example.test' },
        { adapter: 'codex', kind: 'compaction', outcome: 'success', compactionCount: 1, compactionType: 'local' },
        { adapter: 'cursor', kind: 'compaction', compactionCount: 1, compactionType: 'auto' },
    ];
    return values.map((value, index) => ({ outcome: 'unknown', ...value, id: (index + 1).toString(16).padStart(24, '0'), timestamp: now - 2000 + index * 50, session: session(value.adapter) }));
};
