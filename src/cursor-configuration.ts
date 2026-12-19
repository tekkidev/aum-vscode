// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { reconcileAddedHooks } from './configuration-reconciliation';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { object } from './model';
import { cursorHookEvents, CursorObservation } from './adapters/cursor';
import { readConfiguration, Secrets, SetupError, withConfigurationLock, withSecretStorage, writeConfiguration, writeConfigurationFiles } from './configuration';

export interface CursorOptions { path: string; files: boolean; fileNames: boolean; domains: boolean; }
interface Backup { version: 1; applied?: string; options: CursorOptions; original: string | null; accepted: string[]; }
const key = 'agent-usage-meter.cursor.configuration.v1';
const digest = (text: string | null) => createHash('sha256').update(text === null ? 'missing' : `file:${text}`).digest('hex');
export function validateCursorOptions(value: unknown): CursorOptions {
    const v = object(value);
    if (!v || typeof v.path !== 'string' || v.path.length > 4096 || /[\0\r\n]/.test(v.path) || !isAbsolute(v.path) || basename(v.path) !== 'hooks.json' ||
        !['files', 'fileNames', 'domains'].every(key => typeof v[key] === 'boolean')) throw new SetupError('Choose an absolute path to your user Cursor hooks.json file and valid target options.');
    return { path: resolve(v.path), files: v.files as boolean, fileNames: v.files === true && v.fileNames === true, domains: v.files === true && v.domains === true };
}
export function configureCursor(source: string | null, command: string): string {
    if (!command || command.length > 12288 || /[\0\r\n]/.test(command)) throw new SetupError('The helper needs a shell-safe installation path.');
    let settings;
    try { settings = source === null ? { version: 1 } : object(JSON.parse(source)); } catch { /* No configuration contents in errors. */ }
    const hooks = object(settings?.hooks);
    if (!settings || settings.version !== 1 || settings.hooks !== undefined && !hooks ||
        Object.values(hooks ?? {}).some(value => !Array.isArray(value))) throw new SetupError('Cursor hooks must be a JSON object with version 1 and hook arrays.');
    for (const entries of Object.values(hooks ?? {})) {
        if ((entries as unknown[]).some(entry => typeof object(entry)?.command === 'string' && /(?:^|[\\/])cursor-hook\.cjs(?:[\s'"]|$)/.test(String(object(entry)?.command)))) {
            throw new SetupError('A Cursor monitoring hook is already configured. Restore it in the Agent Usage Meter instance that installed it before applying another.');
        }
    }
    const added = Object.fromEntries(cursorHookEvents.map(event => [event, [...(hooks?.[event] as unknown[] ?? []), { command, timeout: 2 }]]));
    const text = JSON.stringify({ ...settings, hooks: { ...hooks, ...added } }, null, 2) + '\n';
    if (Buffer.byteLength(text) > 65536) throw new SetupError('The updated configuration would exceed 64 KiB.');
    return text;
}

/** Owns only explicitly applied user hooks, with encrypted backups and conflict-aware restoration. */
export class CursorConfiguration {
    constructor(private readonly secrets: Secrets, private readonly coordinationDirectory: string) {}
    private async backup(): Promise<Backup | undefined> {
        const text = await withSecretStorage(() => this.secrets.get(key));
        if (!text) return;
        try {
            if (text.length > 1024 * 1024) throw new Error();
            const v = object(JSON.parse(text));
            if (!v || v.version !== 1 || !Array.isArray(v.accepted) || !v.accepted.length || v.accepted.length > 2 ||
                !v.accepted.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) ||
                v.original !== null && (typeof v.original !== 'string' || Buffer.byteLength(v.original) > 65536)) throw new Error();
            if (v.applied !== undefined && (typeof v.applied !== 'string' || Buffer.byteLength(v.applied) > 65536 || !v.accepted.includes(digest(v.applied)))) throw new Error();
            return { version: 1, ...(typeof v.applied === 'string' ? { applied: v.applied } : {}), options: validateCursorOptions(v.options), original: v.original as string | null, accepted: v.accepted as string[] };
        } catch { throw new SetupError('The encrypted configuration backup is invalid. No file was changed.'); }
    }
    private baseline(saved: Backup, current: string | null, command?: string): string | null | undefined {
        if (current === saved.original || saved.accepted.includes(digest(current))) return saved.original;
        try {
            let applied = saved.applied;
            if (!applied && current !== null) {
                const hooks = object(object(JSON.parse(current))?.hooks);
                const candidates = new Set([command, ...cursorHookEvents.flatMap(event => Array.isArray(hooks?.[event])
                    ? (hooks[event] as unknown[]).map(entry => object(entry)?.command).filter((value): value is string => typeof value === 'string' && /(?:^|[\\/])cursor-hook\.cjs(?:[\s'"]|$)/.test(value)) : [])]);
                // A legacy backup's saved hash must authenticate the reconstructed installation.
                for (const candidateCommand of [...candidates].slice(0, 16)) {
                    if (!candidateCommand) continue;
                    const candidate = configureCursor(saved.original, candidateCommand);
                    if (saved.accepted.includes(digest(candidate))) { applied = candidate; break; }
                }
            }
            return applied ? reconcileAddedHooks(saved.original, applied, current, cursorHookEvents) : undefined;
        } catch { return; }
    }
    async status(command?: string): Promise<{ options?: CursorOptions; managed: boolean; configured: boolean; conflict: boolean }> {
        const saved = await this.backup();
        if (!saved) return { managed: false, configured: false, conflict: false };
        const current = await readConfiguration(saved.options.path);
        let matches = command === undefined;
        if (command !== undefined && current !== null) {
            try { const hooks = object(object(JSON.parse(current))?.hooks); matches = cursorHookEvents.every(event => Array.isArray(hooks?.[event]) && (hooks[event] as unknown[]).some(entry => object(entry)?.command === command)); } catch { /* An edited file is a configuration conflict. */ }
        }
        const baseline = this.baseline(saved, current, command);
        return { options: saved.options, managed: true, configured: matches && current !== saved.original && baseline !== undefined,
            conflict: baseline === undefined };
    }
    async observationOptions(): Promise<CursorObservation | undefined> {
        const options = (await this.backup())?.options;
        return options && { files: options.files, fileNames: options.fileNames, domains: options.domains };
    }
    async apply(value: unknown, command: string): Promise<void> {
        const options = validateCursorOptions(value);
        await withConfigurationLock(this.coordinationDirectory, async () => {
            const previous = await this.backup();
            const same = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
            if (previous && same(previous.options.path) !== same(options.path)) throw new SetupError('Restore the previous Cursor hooks before choosing a different file.');
            const before = await readConfiguration(options.path);
            const baseline = previous ? this.baseline(previous, before, command) : before;
            if (baseline === undefined) throw new SetupError('Configuration changed outside Agent Usage Meter. No settings were overwritten. Reconcile those changes before updating or restoring.');
            const original = baseline;
            const after = configureCursor(original, command);
            await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
            await withSecretStorage(() => this.secrets.store(key, JSON.stringify({ version: 1, options, original, applied: after, accepted: [...new Set([digest(before), digest(after)])] })));
            await writeConfiguration(options.path, before, after);
        });
    }
    async restore(): Promise<void> {
        if (!await this.backup()) return;
        await withConfigurationLock(this.coordinationDirectory, async () => {
            const saved = await this.backup(); if (!saved) return;
            const before = await readConfiguration(saved.options.path);
            const original = this.baseline(saved, before);
            if (original === undefined) throw new SetupError('Configuration changed outside Agent Usage Meter. Restore was cancelled to preserve your edits.');
            await writeConfigurationFiles([{ path: saved.options.path, before, after: original }],
                () => withSecretStorage(() => this.secrets.delete(key)));
        });
    }
}
