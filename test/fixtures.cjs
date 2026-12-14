// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
function log(name, values = {}, now = Date.now()) {
    return { eventName: 'event codex_otel::events:1', timeUnixNano: String(BigInt(now) * 1000000n), attributes: Object.entries({ 'event.name': name, ...values }).map(([key, value]) => ({ key,
        value: typeof value === 'boolean' ? { boolValue: value } : typeof value === 'number' ? { doubleValue: value } : { stringValue: value } })) };
}
const envelope = records => ({ resourceLogs: [{ scopeLogs: [{ logRecords: records }] }] });
function compactionMetric(value, end = Date.now(), { sdk = false, start = end - 1000, cumulative = true, attrs = {}, resource = {} } = {}) {
    const asAttrs = d => Object.entries(d).map(([key, v]) => ({ key, value: { stringValue: String(v) } }));
    const nano = n => String(BigInt(n) * 1000000n), hr = n => [Math.floor(n / 1000), n % 1000 * 1e6];
    return sdk ? { resource: { attributes: resource }, scopeMetrics: [{ scope: { name: 'copilot' }, metrics: [{ descriptor: { name: 'copilot_chat.agent.summarization.count' }, dataPointType: 3, isMonotonic: true, aggregationTemporality: cumulative ? 1 : 0, dataPoints: [{ value, startTime: hr(start), endTime: hr(end), attributes: attrs }] }] }] } :
        { resourceMetrics: [{ resource: { attributes: asAttrs(resource) }, scopeMetrics: [{ scope: { name: 'codex' }, metrics: [{ name: 'codex.task.compact', sum: { isMonotonic: true, aggregationTemporality: cumulative ? 2 : 1, dataPoints: [{ asInt: String(value), startTimeUnixNano: nano(start), timeUnixNano: nano(end), attributes: asAttrs(attrs) }] } }] }] }] };
}
module.exports = { log, envelope, compactionMetric };
