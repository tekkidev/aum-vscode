// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { object } from '../model';
export function attributes(value: unknown): Map<string, unknown> {
    const result = new Map<string, unknown>();
    if (!Array.isArray(value) || value.length > 128) { return result; }
    for (const entry of value) {
        const item = object(entry); const data = object(item?.value);
        if (typeof item?.key !== 'string' || !data) { continue; }
        result.set(item.key, data.stringValue ?? data.intValue ?? data.doubleValue ?? data.boolValue);
    }
    return result;
}
export function timestamp(value: unknown): number | undefined {
    if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) { return undefined; }
    const result = Number(BigInt(value) / 1000000n);
    return Number.isSafeInteger(result) && result > 0 ? result : undefined;
}

/** Bounded OTLP/HTTP JSON traversal shared by log adapters. */
export function* logRecords(payload: unknown): Generator<{ record: Record<string, unknown>; attrs: Map<string, unknown>; scope?: unknown }> {
    const resources = object(payload)?.resourceLogs;
    if (!Array.isArray(resources) || resources.length > 64) throw new Error('Invalid OTLP logs envelope.');
    let records = 0;
    for (const resource of resources) {
        const resourceAttributes = attributes(object(object(resource)?.resource)?.attributes);
        const scopes = object(resource)?.scopeLogs;
        if (!Array.isArray(scopes) || scopes.length > 128) throw new Error('Invalid OTLP scopes.');
        for (const scope of scopes) {
            const logs = object(scope)?.logRecords;
            if (!Array.isArray(logs) || logs.length > 1000) throw new Error('Invalid OTLP records.');
            for (const raw of logs) {
                if (++records > 1000) throw new Error('Too many OTLP records.');
                const record = object(raw);
                if (record) yield { record, attrs: new Map([...resourceAttributes, ...attributes(record.attributes)]), scope: object(object(scope)?.scope)?.name };
            }
        }
    }
}
