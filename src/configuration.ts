// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { open, mkdir, rename, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { object } from './model';
import { openRegularFile } from './regular-file';
import { configurationValue, reconcileAddedHooks } from './configuration-reconciliation';

export interface SetupOptions {
    path: string;
    disableAnalytics: boolean;
    disableFeedback: boolean;
    files: boolean;
    fileNames?: boolean;
    domains?: boolean;
}
export interface Secrets { get(key: string): Thenable<string | undefined> | Promise<string | undefined>; store(key: string, value: string): Thenable<void> | Promise<void>; delete(key: string): Thenable<void> | Promise<void>; }
interface SavedFile { path: string; original: string | null; applied?: string | null; accepted: string[]; }
interface Backup { version: 1; configurationRevision?: number; options: SetupOptions; files: SavedFile[]; }
const fullPathConsentRevision = 3;
const configurationRevision = fullPathConsentRevision;
const key = 'agent-usage-meter.codex.configuration.v1';
const limit = 65536;
export class SetupError extends Error {}
export async function withSecretStorage<T>(operation: () => Thenable<T> | Promise<T>): Promise<T> {
    try { return await operation(); }
    catch { throw new SetupError('Cannot access VS Code secret storage. Unlock your system keyring or allow access, then retry.'); }
}
const digest = (text: string | null) => createHash('sha256').update(text === null ? 'missing' : `file:${text}`).digest('hex');
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export function validateOptions(value: unknown): SetupOptions {
    const v = value as Partial<SetupOptions> | undefined;
    if (!v || typeof v.path !== 'string' || v.path.length > 4096 || /[\0\r\n]/.test(v.path) ||
        !isAbsolute(v.path) || basename(v.path) !== 'config.toml' ||
        typeof v.disableAnalytics !== 'boolean' || typeof v.disableFeedback !== 'boolean' || typeof v.files !== 'boolean' ||
        (v.fileNames !== undefined && typeof v.fileNames !== 'boolean') || (v.domains !== undefined && typeof v.domains !== 'boolean')) {
        throw new SetupError('Choose an absolute path to a user config.toml file and valid setup options.');
    }
    return { path: resolve(v.path), disableAnalytics: v.disableAnalytics, disableFeedback: v.disableFeedback, files: v.files, fileNames: v.files && v.fileNames === true, domains: v.files && v.domains === true };
}

/** Read only regular, bounded UTF-8 files. Reject symbolic-link configuration files. */
async function read(path: string): Promise<string | null> {
    try {
        const { file, stat } = await openRegularFile(path);
        try {
            if (stat.size > limit) { throw new SetupError('Configuration must be a regular file no larger than 64 KiB.'); }
            const bytes = Buffer.alloc(limit + 1);
            let count = 0;
            while (count < bytes.length) {
                const result = await file.read(bytes, count, bytes.length - count, count);
                if (!result.bytesRead) { break; } count += result.bytesRead;
            }
            if (count > limit) { throw new SetupError('Configuration exceeds the 64 KiB limit.'); }
            return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
        } finally { await file.close(); }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return null; }
        if ((error as NodeJS.ErrnoException).code === 'ELOOP') { throw new SetupError('Symbolic-link configuration files are not modified. Choose the real user configuration file.'); }
        if (error instanceof SetupError) { throw error; }
        throw new SetupError('Cannot read configuration. Check permissions, UTF-8 encoding and whether the file is a symbolic link.');
    }
}

async function write(path: string, expected: string | null, text: string | null): Promise<void> {
    if (await read(path) !== expected) { throw new SetupError('Configuration changed while applying settings. Reopen Agent setup before retrying.'); }
    if (text === expected) { return; }
    if (text !== null && Buffer.byteLength(text) > limit) throw new SetupError('The updated configuration would exceed 64 KiB.');
    if (text === null) { await rm(path); return; }
    const temp = join(dirname(path), `.agent-usage-meter-${randomBytes(16).toString('hex')}.tmp`);
    try {
        const file = await open(temp, 'wx', 0o600);
        try { await file.writeFile(text, 'utf8'); await file.sync(); } finally { await file.close(); }
        if (await read(path) !== expected) { throw new SetupError('Configuration changed while applying settings. No replacement was made.'); }
        await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
}

/** Replace related files with conflict checks and best-effort rollback of our own writes. */
async function writeFiles(changes: { path: string; before: string | null; after: string | null }[], finish?: () => Promise<void>): Promise<void> {
    const written: typeof changes = [];
    try {
        for (const change of changes) {
            await write(change.path, change.before, change.after);
            if (change.before !== change.after) written.push(change);
        }
        await finish?.();
    } catch (error) {
        for (const change of written.reverse()) {
            try { if (await read(change.path) === change.after) await write(change.path, change.after, change.before); }
            catch { /* Never replace external edits during rollback. */ }
        }
        throw error;
    }
}

/** Codex owns approval hashes. Preserve them without interpreting or granting trust. */
async function approvalState(source: string | null): Promise<{ base: string | null; sections: { text: string; key: string[]; contentEnd: number }[] }> {
    if (source === null) return { base: null, sections: [] };
    try {
        const { parseTOML } = await import('toml-eslint-parser');
        const nodes = parseTOML(source).body[0]!.body;
        const ranges: { start: number; end: number; key: string[]; contentEnd: number }[] = [];
        for (const [i, node] of nodes.entries()) {
            if (node.type === 'TOMLTable' && node.resolvedKey[0] === 'hooks' && node.resolvedKey[1] === 'state' && node.resolvedKey.every(part => typeof part === 'string')) {
                ranges.push({ start: node.range[0], end: nodes[i + 1]?.range[0] ?? source.length, key: node.resolvedKey as string[], contentEnd: node.range[1] - node.range[0] });
            }
        }
        let base = source;
        for (const { start, end } of [...ranges].reverse()) base = base.slice(0, start) + base.slice(end);
        return { base, sections: ranges.map(({ start, end, key, contentEnd }) => ({ text: source.slice(start, end), key, contentEnd })) };
    } catch { throw new SetupError('Cannot safely update this TOML file. Check its syntax and use standard tables for telemetry settings.'); }
}
async function acceptsFile(file: SavedFile, current: string | null, config: boolean): Promise<boolean> {
    if (current === file.original || file.accepted.includes(digest(current))) return true;
    if (!config) return false;
    if (typeof file.applied === 'string' && current?.replace(/\r\n/g, '\n').trimEnd() === file.applied.replace(/\r\n/g, '\n').trimEnd()) return true;
    try {
        const state = await approvalState(current);
        if (Object.hasOwn(file, 'applied')) {
            const applied = await approvalState(file.applied ?? null);
            return state.base?.trimEnd() === applied.base?.trimEnd();
        }
        if (!state.sections.length || state.base === null) return false;
        // Older backups retain hashes only. Accept an appended approval section only
        // when removing it recovers an exact saved file, allowing trailing newlines.
        const base = state.base.trimEnd();
        return ['', '\n', '\n\n', '\r\n', '\r\n\r\n'].some(ending => file.accepted.includes(digest(base + ending)) || base + ending === file.original);
    } catch { return false; }
}
// Starting a receiver does not modify agent files. Unrelated settings may change
// while managed telemetry, privacy choices and hook registration remain intact.
async function acceptsCollection(file: SavedFile, current: string | null, options: SetupOptions): Promise<boolean> {
    if (typeof file.applied !== 'string' || current === null) return false;
    try {
        const { parseTOML, getStaticTOMLValue } = await import('toml-eslint-parser');
        const managed = (text: string) => {
            const value = getStaticTOMLValue(parseTOML(text)) as Record<string, unknown>;
            const hooks = Object.fromEntries(Object.entries(object(value.hooks) ?? {}).filter(([key]) => key !== 'state'));
            return [value.otel, options.disableAnalytics ? value.analytics : undefined,
                options.disableFeedback ? value.feedback : undefined,
                Object.keys(hooks).length ? hooks : undefined];
        };
        return isDeepStrictEqual(managed(current), managed(file.applied));
    } catch { return false; }
}
const approvalId = (id: string) => process.platform === 'win32' ? id.toLowerCase() : id;
async function preserveApprovalState(target: string | null, current: string | null, changed: ReadonlySet<string> = new Set()): Promise<string | null> {
    const previous = await approvalState(target); const latest = await approvalState(current);
    if (!previous.sections.length && !latest.sections.length) return target;
    const base = (previous.base ?? '').trimEnd();
    const sections = latest.sections.map(section => section.key.length === 3 && changed.has(approvalId(section.key[2]!)) ? section.text.slice(section.contentEnd).trim() : section.text.trimEnd()).filter(Boolean);
    const result = sections.length ? (base ? base + '\n\n' : '') + sections.join('\n\n') + '\n' : base ? base + '\n' : target === null ? null : '';
    if (result !== null && Buffer.byteLength(result) > limit) throw new SetupError('The updated configuration would exceed 64 KiB.');
    return result;
}

/** Use AST ranges so unrelated settings, ordering and comments keep their text. */
function managedPaths(options: SetupOptions): string[][] {
    return tomlTargets(options, '', '').map(target => target.path);
}
function tomlLiteral(value: unknown): string {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'number') return Number.isNaN(value) ? 'nan' : value === Infinity ? 'inf' : value === -Infinity ? '-inf' : Object.is(value, -0) ? '-0.0' : String(value);
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return '[' + value.map(tomlLiteral).join(', ') + ']';
    const record = object(value); if (!record) throw new Error('Unsupported TOML value');
    return '{ ' + Object.entries(record).map(([key, item]) => JSON.stringify(key) + ' = ' + tomlLiteral(item)).join(', ') + ' }';
}
async function rebaseFile(file: SavedFile, current: string | null, config: boolean, options: SetupOptions): Promise<SavedFile | undefined> {
    if (await acceptsFile(file, current, config)) return file;
    if (typeof file.applied !== 'string' || !file.accepted.includes(digest(file.applied)) || current === null) return;
    if (!config) {
        const original = reconcileAddedHooks(file.original, file.applied, current, ['PostToolUse']);
        return original === undefined ? undefined : { ...file, original };
    }
    try {
        const { parseTOML, getStaticTOMLValue } = await import('toml-eslint-parser');
        const expected = getStaticTOMLValue(parseTOML(file.applied));
        const latest = getStaticTOMLValue(parseTOML(current));
        const before = getStaticTOMLValue(parseTOML(file.original ?? ''));
        const paths = managedPaths(options);
        const registrations = (value: unknown) => Object.fromEntries(Object.entries(object(object(value)?.hooks) ?? {}).filter(([key]) => key !== 'state'));
        if (!isDeepStrictEqual(registrations(latest), registrations(expected))) return;
        if (paths.some(path => !isDeepStrictEqual(configurationValue(latest, path), configurationValue(expected, path)))) return;
        let original = await editToml(current, paths.map(path => {
            const value = configurationValue(before, path);
            return { path, ...(value === undefined ? {} : { value: tomlLiteral(value) }) };
        }));
        const originalTables = new Set(parseTOML(file.original ?? '').body[0]!.body.filter(node => node.type === 'TOMLTable').map(node => JSON.stringify(node.resolvedKey)));
        const emptyTables = parseTOML(original).body[0]!.body.filter(node => node.type === 'TOMLTable' && !node.body.length &&
            !originalTables.has(JSON.stringify(node.resolvedKey)) && paths.some(path => node.resolvedKey.every((part, index) => path[index] === part)));
        for (const node of emptyTables.reverse()) {
            if (node.type !== 'TOMLTable') continue;
            const close = original.indexOf(']', node.key.range[1]);
            original = original.slice(0, node.range[0]) + original.slice(close + 1);
        }
        return { ...file, original };
    } catch { return; }
}
function tomlTargets(options: SetupOptions, endpoint: string, token: string): { path: string[]; value?: string }[] {
    const targets: { path: string[]; value?: string }[] = [
        { path: ['otel', 'exporter'], value: `{ otlp-http = { endpoint = ${JSON.stringify(`${endpoint}/v1/logs`)}, protocol = "json", headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} } } }` },
        { path: ['otel', 'trace_exporter'], value: '"none"' },
        { path: ['otel', 'metrics_exporter'], value: `{ otlp-http = { endpoint = ${JSON.stringify(`${endpoint}/v1/metrics`)}, protocol = "json", headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} } } }` },
        { path: ['otel', 'log_user_prompt'], value: 'false' },
        { path: ['otel', 'log_agent_responses'], value: 'false' },
        { path: ['otel', 'log_guardian_assessments'], value: 'false' },
        { path: ['otel', 'tool_result', 'max_bytes'], value: '0' },
        { path: ['otel', 'headers_helper'] },
        { path: ['otel', 'headers_helper_refresh_interval_ms'] },
    ];
    if (options.disableAnalytics) { targets.push({ path: ['analytics', 'enabled'], value: 'false' }); }
    if (options.disableFeedback) { targets.push({ path: ['feedback', 'enabled'], value: 'false' }); }
    return targets;
}
export async function configureToml(source: string, options: SetupOptions, endpoint: string, token: string): Promise<string> {
    return editToml(source, tomlTargets(options, endpoint, token));
}
async function editToml(source: string, targets: { path: string[]; value?: string }[]): Promise<string> {
    const { parseTOML } = await import('toml-eslint-parser');
    const prefix = (a: string[], b: string[]) => b.length <= a.length && b.every((part, i) => a[i] === part);
    try {
        const ast = parseTOML(source);
        const edits: { start: number; end: number; text: string }[] = [];
        const sections = new Map<string, number>();
        const newline = source.includes('\r\n') ? '\r\n' : '\n';
        const remove = (range: [number, number]) => {
            let [start, end] = range;
            const lineStart = source.lastIndexOf('\n', start - 1) + 1;
            const lineEnd = source.indexOf('\n', end);
            if (/^[ \t]*$/.test(source.slice(lineStart, start)) && /^[ \t\r]*$/.test(source.slice(end, lineEnd < 0 ? source.length : lineEnd))) {
                start = lineStart; end = lineEnd < 0 ? source.length : lineEnd + 1;
            }
            edits.push({ start, end, text: '' });
        };
        const visit = (node: (typeof ast.body)[0]['body'][number], parent: string[] = []) => {
            if (node.type === 'TOMLTable') {
                const path = node.resolvedKey;
                if (path.some(part => typeof part !== 'string')) {
                    if (!targets.some(target => target.path[0] === path[0])) { return; }
                    throw new SetupError('Array-table configuration is not supported for managed settings.');
                }
                const names = path as string[];
                const owned = targets.some(target => prefix(names, target.path));
                if (owned) {
                    const close = source.indexOf(']', node.key.range[1]);
                    if (close < 0) { throw new Error(); }
                    remove([node.range[0], close + 1]);
                    for (const child of node.body) { remove(child.range); }
                } else {
                    const lineEnd = source.indexOf('\n', node.key.range[1]);
                    sections.set(JSON.stringify(names), lineEnd < 0 ? source.length : lineEnd + 1);
                    for (const child of node.body) { visit(child, names); }
                }
            } else {
                const path = [...parent, ...node.key.keys.map(part => part.type === 'TOMLBare' ? part.name : part.value)];
                if (targets.some(target => prefix(path, target.path))) { remove(node.range); }
                else if (targets.some(target => prefix(target.path, path))) {
                    throw new SetupError('Managed settings use an inline parent table. Expand it to standard TOML tables before automatic setup.');
                }
            }
        };
        for (const node of ast.body[0]!.body) { visit(node); }
        const additions = new Map<string, string[]>();
        for (const target of targets) {
            if (target.value === undefined) { continue; }
            const parent = target.path.slice(0, -1).join('.');
            const lines = additions.get(parent) ?? [];
            lines.push(`${target.path.at(-1)} = ${target.value}`); additions.set(parent, lines);
        }
        const append: string[] = [];
        for (const [section, lines] of additions) {
            const position = sections.get(JSON.stringify(section.split('.')));
            if (position === undefined) { append.push(`[${section}]`, ...lines, ''); }
            else { edits.push({ start: position, end: position, text: `${position === source.length && !source.endsWith('\n') ? newline : ''}${lines.join(newline)}${newline}` }); }
        }
        let result = source;
        for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) { result = result.slice(0, edit.start) + edit.text + result.slice(edit.end); }
        if (append.length) { result += `${result.endsWith('\n') || !result ? '' : newline}${newline}${append.join(newline)}`; }
        parseTOML(result);
        if (Buffer.byteLength(result) > limit) { throw new SetupError('The updated configuration would exceed 64 KiB.'); }
        return result;
    } catch (error) {
        if (error instanceof SetupError) { throw error; }
        throw new SetupError('Cannot safely update this TOML file. Check its syntax and use standard tables for telemetry settings.');
    }
}

export function configureHooks(source: string | null, command: string): string {
    try {
        const { root, hooks, list } = hookDocument(source);
        if (source === null) { root.description = 'Agent Usage Meter: classify explicit tool targets for the local activity dashboard.'; }
        root.hooks = hooks;
        hooks.PostToolUse = hasHook(list, command) ? list : [...list, { hooks: [{ type: 'command', command, timeout: 2, statusMessage: 'Agent Usage Meter: classifying explicit tool targets locally' }] }];
        const result = JSON.stringify(root, null, 2) + '\n';
        if (Buffer.byteLength(result) > limit) { throw new Error(); }
        return result;
    } catch { throw new SetupError('Cannot update hooks.json. It must be a JSON object no larger than 64 KiB. Existing hooks were not replaced.'); }
}

/** Share bounded parsing between installation, inspection and removal. */
function hookDocument(source: string | null): { root: Record<string, unknown>; hooks: Record<string, unknown>; list: unknown[] } {
    try {
        if (source !== null && Buffer.byteLength(source) > limit) throw new Error();
        const root = source === null ? {} : object(JSON.parse(source));
        if (!root) throw new Error();
        const hooks = root.hooks === undefined ? {} : object(root.hooks);
        if (!hooks) throw new Error();
        const list = hooks.PostToolUse ?? [];
        if (!Array.isArray(list)) throw new Error();
        return { root, hooks, list };
    } catch { throw new SetupError('Cannot inspect hooks.json. Check its JSON syntax and the 64 KiB limit before managing hooks.'); }
}
/** Match only the exact command belonging to this installation, never its display label. */
const ownsHook = (hook: unknown, command: string) => object(hook)?.type === 'command' && object(hook)?.command === command;
const hasHook = (list: unknown[], command: string) => list.some(item => {
    const hooks = object(item)?.hooks;
    return Array.isArray(hooks) && hooks.some(hook => ownsHook(hook, command));
});

/** Revoke changed positional identities; never copy approval to a shifted hook. */
function changedHookApprovals(path: string, before: string | null, after: string | null): Set<string> {
    const slots = (source: string | null) => {
        const result = new Map<string, string>();
        for (const [groupIndex, value] of hookDocument(source).list.entries()) {
            const group = object(value);
            if (!group || !Array.isArray(group.hooks)) continue;
            for (const [hookIndex, hook] of group.hooks.entries()) {
                result.set(approvalId(`${path}:post_tool_use:${groupIndex}:${hookIndex}`), JSON.stringify({ ...group, hooks: undefined, hook }));
            }
        }
        return result;
    };
    const previous = slots(before); const next = slots(after);
    return new Set([...previous.keys(), ...next.keys()].filter(id => previous.get(id) !== next.get(id)));
}

/** Retain unrelated hook groups and byte-for-byte content when no matching command exists. */
function removeHook(source: string | null, command: string): string | null {
    const { root, hooks, list } = hookDocument(source);
    if (!hasHook(list, command)) return source;
    hooks.PostToolUse = list.flatMap(item => {
        const group = object(item);
        if (!group || !Array.isArray(group.hooks)) return [item];
        const remaining = group.hooks.filter(hook => !ownsHook(hook, command));
        return remaining.length === group.hooks.length ? [item] : remaining.length ? [{ ...group, hooks: remaining }] : [];
    });
    root.hooks = hooks;
    const after = JSON.stringify(root, null, 2) + '\n';
    if (Buffer.byteLength(after) > limit) throw new SetupError('The updated hook configuration would exceed 64 KiB.');
    return after;
}

export class CodexConfiguration {
    constructor(private readonly secrets: Secrets, private readonly coordinationDirectory: string) {}
    private async backup(): Promise<Backup | undefined> {
        const text = await withSecretStorage(() => this.secrets.get(key));
        if (!text) { return; }
        try {
            const value = JSON.parse(text) as Backup;
            validateOptions(value.options);
            if (value.version !== 1 || value.configurationRevision !== undefined && (!Number.isSafeInteger(value.configurationRevision) || value.configurationRevision < 1) || !Array.isArray(value.files) || (value.files.length < 1 || value.files.length > 2) ||
                value.files.some((file, i) => file.path !== (i ? join(dirname(value.options.path), 'hooks.json') : value.options.path) ||
                    (file.original !== null && (typeof file.original !== 'string' || Buffer.byteLength(file.original) > limit)) ||
                    (file.applied !== undefined && file.applied !== null && (typeof file.applied !== 'string' || Buffer.byteLength(file.applied) > limit)) ||
                    !Array.isArray(file.accepted) || file.accepted.length > 2 || !file.accepted.every(hash => /^[a-f0-9]{64}$/.test(hash)))) { throw new Error(); }
            return value;
        } catch { throw new SetupError('The encrypted configuration backup is invalid. No file was changed.'); }
    }
    async observationOptions(): Promise<{ fileNames: boolean; domains: boolean; relativeNamesOnly?: boolean }> {
        const saved = await this.backup();
        const fileNames = saved?.options.files === true && saved.options.fileNames === true;
        return { fileNames, domains: saved?.options.files === true && saved.options.domains === true,
            ...(fileNames ? { relativeNamesOnly: (saved?.configurationRevision ?? 1) < fullPathConsentRevision } : {}) };
    }
    async status(path?: string, command?: string): Promise<{ options?: SetupOptions; managed: boolean; conflict: boolean; collectionConflict?: boolean; needsUpdate?: boolean; hook: 'installed' | 'missing' | 'disabled' | 'changed' }> {
        const saved = await this.backup();
        if (!saved) {
            let found = false;
            if (path && command) {
                const options = validateOptions({ path, files: false, disableAnalytics: false, disableFeedback: false });
                found = hasHook(hookDocument(await read(join(dirname(options.path), 'hooks.json'))).list, command);
            }
            return { managed: false, conflict: false, hook: found ? 'installed' : 'disabled' };
        }
        let conflict = false; let collectionConflict = false; let hook: 'installed' | 'missing' | 'disabled' | 'changed' = saved.options.files ? 'missing' : 'disabled';
        for (const [i, file] of saved.files.entries()) {
            const current = await read(file.path);
            if (!await rebaseFile(file, current, i === 0, saved.options)) {
                conflict = true;
                if (i !== 0 || !await acceptsCollection(file, current, saved.options)) collectionConflict = true;
            }
            if (file.path.endsWith('hooks.json') && saved.options.files) {
                hook = command && hasHook(hookDocument(current).list, command) ? 'installed' : current === null || current === file.original ? 'missing' : file.accepted.includes(digest(current)) ? 'installed' : 'changed';
            }
        }
        if (command && !saved.options.files) {
            const current = await read(join(dirname(saved.options.path), 'hooks.json'));
            if (hasHook(hookDocument(current).list, command)) hook = 'installed';
        }
        // Keep the earlier collection contract until the expanded path option is explicitly applied.
        const options = (saved.configurationRevision ?? 1) < fullPathConsentRevision ? { ...saved.options, fileNames: false } : saved.options;
        return { options, managed: true, conflict, collectionConflict, hook, needsUpdate: (saved.configurationRevision ?? 1) < configurationRevision };
    }
    private async lock<T>(run: () => Promise<T>): Promise<T> {
        return withConfigurationLock(this.coordinationDirectory, run);
    }
    async apply(options: SetupOptions, endpoint: string, token: string, hookCommand: string): Promise<void> {
        options = validateOptions(options);
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !/^[a-f0-9]{64}$/.test(token)) { throw new SetupError('A running local receiver is required.'); }
        await this.lock(async () => {
            const previous = await this.backup();
            if (previous && !samePath(previous.options.path, options.path)) { throw new SetupError('Restore the previous Codex configuration before choosing a different file.'); }
            const paths = [options.path];
            const configBefore = await read(options.path);
            const hookPath = join(dirname(options.path), 'hooks.json');
            const existingHook = !options.files && previous?.files.length !== 2 && hasHook(hookDocument(await read(hookPath)).list, hookCommand);
            if (options.files || previous?.files.length === 2 || existingHook) { paths.push(hookPath); }
            const before = [configBefore, ...(paths.length === 2 ? [await read(hookPath)] : [])];
            let files = paths.map((path, i): SavedFile => previous?.files[i] ?? { path, original: before[i]!, accepted: [] });
            const rebased = await Promise.all(files.map((file, i) => rebaseFile(file, before[i]!, i === 0, previous?.options ?? options)));
            if (rebased.some(file => !file)) throw new SetupError('Configuration changed outside Agent Usage Meter. No settings were overwritten. Reconcile those changes before updating or restoring.');
            files = rebased as SavedFile[];
            const after: (string | null)[] = [await configureToml(files[0]!.original ?? '', options, endpoint, token)];
            if (files[1]) { after.push(options.files ? configureHooks(files[1].original, hookCommand) : removeHook(files[1].original, hookCommand)); }
            after[0] = await preserveApprovalState(after[0]!, before[0]!, files[1] ? changedHookApprovals(hookPath, before[1]!, after[1]!) : undefined);
            const next: Backup = { version: 1, configurationRevision, options, files: files.map((file, i) => ({ ...file, applied: after[i]!, accepted: [...new Set([digest(before[i]!), digest(after[i]!)])] })) };
            await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
            // Save recovery information before replacing either file.
            await withSecretStorage(() => this.secrets.store(key, JSON.stringify(next)));
            await writeFiles(paths.map((path, i) => ({ path, before: before[i]!, after: after[i]! })), async () => {
                if (!options.files && next.files.length === 2) {
                    await withSecretStorage(() => this.secrets.store(key, JSON.stringify({ ...next, files: next.files.slice(0, 1) })));
                }
            });
        });
    }
    /** Remove our matching hook and changed-slot approvals without changing other agent settings. */
    async removeUnmanagedHook(path: string, command: string): Promise<void> {
        const options = validateOptions({ path, files: false, disableAnalytics: false, disableFeedback: false });
        await this.lock(async () => {
            if (await this.backup()) throw new SetupError('Configuration is managed. Reopen Agent setup before changing this hook.');
            const hookPath = join(dirname(options.path), 'hooks.json');
            const before = await read(hookPath); const after = removeHook(before, command);
            if (after === before) throw new SetupError('No matching Agent Usage Meter hook was found. Check the selected configuration file.');
            const configBefore = await read(options.path);
            const configAfter = await preserveApprovalState(configBefore, configBefore, changedHookApprovals(hookPath, before, after));
            await writeFiles([{ path: options.path, before: configBefore, after: configAfter }, { path: hookPath, before, after }]);
        });
    }
    async restore(): Promise<void> {
        const initial = await this.backup();
        if (!initial) { return; }
        await this.lock(async () => {
            const saved = await this.backup();
            if (!saved) { return; }
            const before = await Promise.all(saved.files.map(file => read(file.path)));
            const rebased = await Promise.all(saved.files.map((file, i) => rebaseFile(file, before[i]!, i === 0, saved.options)));
            if (rebased.some(file => !file)) throw new SetupError('Configuration changed outside Agent Usage Meter. Restore was cancelled to preserve your edits.');
            const after = (rebased as SavedFile[]).map(file => file.original);
            after[0] = await preserveApprovalState(after[0]!, before[0]!, saved.files[1] ? changedHookApprovals(saved.files[1].path, before[1]!, after[1]!) : undefined);
            await writeFiles(saved.files.map((file, i) => ({ path: file.path, before: before[i]!, after: after[i]! })),
                () => withSecretStorage(() => this.secrets.delete(key)));
        });
    }
}

export { read as readConfiguration, write as writeConfiguration, writeFiles as writeConfigurationFiles };
export async function withConfigurationLock<T>(directory: string, run: () => Promise<T>): Promise<T> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const lockPath = join(directory, '.agent-usage-meter-config.lock');
    let file;
    try { file = await open(lockPath, 'wx', 0o600); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new SetupError('Another setup operation may be running. Close it before retrying. A lock left after a crash can be removed after checking no setup is active.');
        }
        throw new SetupError('Cannot create the configuration lock. Check extension storage permissions and available disk space.');
    }
    try { return await run(); } finally { await file.close(); await rm(lockPath, { force: true }); }
}
