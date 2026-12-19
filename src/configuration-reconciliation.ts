// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { isDeepStrictEqual } from 'node:util';
import { object } from './model';

export function configurationValue(value: unknown, path: readonly string[]): unknown {
    for (const key of path) {
        const record = object(value);
        if (!record || !Object.hasOwn(record, key)) return undefined;
        value = record[key];
    }
    return value;
}
function document(text: string | null): Record<string, unknown> {
    const value = text === null ? {} : object(JSON.parse(text));
    if (!value) throw new Error('Invalid configuration');
    return value;
}
/** Restore only owned fields. Never adopt a changed exporter, credential or privacy control. */
export function reconcileJsonFields(original: string | null, applied: string, current: string | null, paths: readonly (readonly string[])[]): string | null | undefined {
    try {
        if (current === null) return undefined;
        const before = document(original), expected = document(applied), latest = document(current);
        if (isDeepStrictEqual(latest, expected)) return original;
        if (paths.some(path => !isDeepStrictEqual(configurationValue(latest, path), configurationValue(expected, path)))) return undefined;
        for (const path of paths) {
            let target = latest;
            for (const key of path.slice(0, -1)) {
                const next = object(target[key]); if (!next) throw new Error('Invalid configuration');
                target = next;
            }
            const key = path.at(-1)!; const value = configurationValue(before, path);
            if (value === undefined) delete target[key]; else target[key] = value;
        }
        if (before.env === undefined && object(latest.env) && !Object.keys(object(latest.env)!).length) delete latest.env;
        return original === null && !Object.keys(latest).length ? null : JSON.stringify(latest, null, 2) + '\n';
    } catch { return undefined; }
}
/** Rebase append-only hook installation onto user changes, removing only the exact additions. */
export function reconcileAddedHooks(original: string | null, applied: string, current: string | null, events: readonly string[]): string | null | undefined {
    try {
        if (current === null) return undefined;
        const before = document(original), expected = document(applied), latest = document(current);
        if (isDeepStrictEqual(latest, expected)) return original;
        if (!isDeepStrictEqual(latest.version, expected.version)) return undefined;
        const prior = object(before.hooks) ?? {}, installed = object(expected.hooks), hooks = object(latest.hooks);
        if (!installed || !hooks) return undefined;
        for (const event of events) {
            const initial = prior[event] ?? [], appliedEntries = installed[event], entries = hooks[event];
            if (!Array.isArray(initial) || !Array.isArray(appliedEntries) || !Array.isArray(entries) ||
                !isDeepStrictEqual(appliedEntries.slice(0, initial.length), initial)) return undefined;
            for (const added of appliedEntries.slice(initial.length)) {
                let index = entries.length - 1;
                while (index >= 0 && !isDeepStrictEqual(entries[index], added)) index--;
                if (index < 0) return undefined;
                entries.splice(index, 1);
            }
            if (prior[event] === undefined && !entries.length) delete hooks[event];
        }
        if (before.hooks === undefined && !Object.keys(hooks).length) delete latest.hooks;
        if (before.description === undefined && latest.description === expected.description) delete latest.description;
        return original === null && !Object.keys(latest).length ? null : JSON.stringify(latest, null, 2) + '\n';
    } catch { return undefined; }
}
