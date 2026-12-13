// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
function log(name, values = {}, now = Date.now()) {
    return { eventName: 'event codex_otel::events:1', timeUnixNano: String(BigInt(now) * 1000000n), attributes: Object.entries({ 'event.name': name, ...values }).map(([key, value]) => ({ key,
        value: typeof value === 'boolean' ? { boolValue: value } : typeof value === 'number' ? { doubleValue: value } : { stringValue: value } })) };
}
const envelope = records => ({ resourceLogs: [{ scopeLogs: [{ logRecords: records }] }] });
module.exports = { log, envelope };
