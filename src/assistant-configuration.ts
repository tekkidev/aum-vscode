// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { SetupError, withSecretStorage } from './configuration';
import { object } from './model';

export type AssistantMode = 'editor' | 'agentHost';
export interface Settings {
    inspect(key: string): { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown; policyValue?: unknown } | undefined;
    get(key: string): unknown;
    update(key: string, value: unknown): Promise<void>;
}
interface Secrets { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void> }
interface Backup { mode: AssistantMode; path: string; original: Record<string, unknown>; desired: Record<string, unknown> }
const KEY = 'agent-usage-meter.assistant.configuration.v1';
const prefix = (mode: AssistantMode) => mode === 'editor' ? 'github.copilot.chat.otel' : 'chat.agentHost.otel';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Owns only the selected user-level export settings and its private capture files. */
export class AssistantConfiguration {
    constructor(private readonly settings: Settings, private readonly secrets: Secrets,
        private readonly storage: string, private readonly environment: NodeJS.ProcessEnv = process.env) {}
    supported(): AssistantMode[] {
        return (['editor', 'agentHost'] as const).filter(mode => ['enabled', 'exporterType', 'outfile', 'captureContent']
            .every(field => this.settings.inspect(prefix(mode) + '.' + field) !== undefined));
    }
    private async backup(): Promise<Backup | undefined> {
        const text = await withSecretStorage(() => this.secrets.get(KEY));
        if (!text) return;
        try {
            if (text.length > 32768) throw new Error();
            const data = object(JSON.parse(text));
            if (!data || !['editor', 'agentHost'].includes(String(data.mode)) || typeof data.path !== 'string' ||
                !/^assistant-[a-f0-9]{24}\.jsonl$/.test(basename(data.path))) throw new Error();
            const mode = data.mode as AssistantMode; const original = object(data.original); const desired = object(data.desired);
            if (!original || !desired || data.path !== join(this.storage, 'assistant-exports', basename(data.path))) throw new Error();
            const required = this.values(mode, data.path, Object.hasOwn(desired, prefix(mode) + '.captureIdentity'));
            if (!same(Object.keys(desired).sort(), Object.keys(required).sort()) ||
                Object.entries(required).some(([key, value]) => !same(desired[key], value)) ||
                Object.keys(original).some(key => !(key in desired)) ||
                Object.values(original).some(value => value !== null && !['boolean', 'string'].includes(typeof value))) throw new Error();
            return { mode, path: data.path, original, desired };
        } catch { throw new SetupError('The assistant configuration backup is unavailable or invalid. Restore your settings manually before applying setup again.'); }
    }
    private values(mode: AssistantMode, path: string, includeIdentity = !!this.settings.inspect(prefix(mode) + '.captureIdentity')): Record<string, unknown> {
        const p = prefix(mode);
        return { [p + '.captureContent']: false, ...(includeIdentity ? { [p + '.captureIdentity']: false } : {}),
            [p + '.outfile']: path, [p + '.exporterType']: 'file', [p + '.enabled']: true };
    }
    private checkScopes(values: Record<string, unknown>): void {
        for (const [key, value] of Object.entries(values)) {
            const info = this.settings.inspect(key);
            if (!info) throw new SetupError('This editor does not support the selected assistant export settings. Update the editor and its GitHub Copilot integration, then retry.');
            if ([info.workspaceValue, info.workspaceFolderValue, info.policyValue].some(override => override !== undefined && !same(override, value))) {
                throw new SetupError('Workspace or organization settings override local assistant collection. Resolve those settings before applying setup.');
            }
        }
    }
    private checkEnvironment(): void {
        if (Object.keys(this.environment).some(key => /^(?:COPILOT_OTEL_|VSCODE_AGENT_HOST_OTEL_|OTEL_EXPORTER_|OTEL_INSTRUMENTATION_GENAI_|OTEL_TRACES_EXPORTER|OTEL_LOGS_EXPORTER|OTEL_METRICS_EXPORTER)/.test(key) && this.environment[key])) {
            throw new SetupError('Telemetry environment overrides are present. Review them and restart the editor without conflicting overrides before using automatic assistant setup.');
        }
    }
    private matches(values: Record<string, unknown>): boolean {
        return Object.entries(values).every(([key, value]) => same(this.settings.inspect(key)?.globalValue, value));
    }
    private async lock(run: () => Promise<void>): Promise<void> {
        await mkdir(this.storage, { recursive: true, mode: 0o700 });
        const path = join(this.storage, '.assistant-setup.lock');
        let file;
        try { file = await open(path, 'wx', 0o600); }
        catch (error) {
            if (object(error)?.code === 'EEXIST') throw new SetupError('Another assistant setup operation may be running. Close it before retrying. A lock left after a crash can be removed after checking no setup is active.');
            throw error;
        }
        try { await run(); } finally { await file.close(); await rm(path, { force: true }); }
    }
    async status(): Promise<{ managed: boolean; conflict: boolean; mode: AssistantMode; supported: AssistantMode[]; path?: string }> {
        const backup = await this.backup();
        return { managed: !!backup, conflict: !!backup && !this.matches(backup.desired),
            mode: backup?.mode ?? (this.supported().includes('agentHost') ? 'agentHost' : 'editor'), supported: this.supported(), path: backup?.path };
    }
    async capturePath(): Promise<string> {
        const backup = await this.backup();
        if (!backup) throw new SetupError('Apply assistant setup before starting collection from GitHub Copilot.');
        this.checkEnvironment(); this.checkScopes(backup.desired);
        if (!this.matches(backup.desired) || Object.entries(backup.desired).some(([key, value]) => !same(this.settings.get(key), value))) {
            throw new SetupError('Assistant settings changed outside Agent Usage Meter. Review assistant setup before starting collection.');
        }
        return backup.path;
    }
    async apply(mode: AssistantMode): Promise<void> { await this.lock(() => this.applyLocked(mode)); }
    private async applyLocked(mode: AssistantMode): Promise<void> {
        if (!this.supported().includes(mode)) throw new SetupError('The selected assistant export is not supported by this editor. Update the editor and its GitHub Copilot integration.');
        this.checkEnvironment();
        const previous = await this.backup();
        if (previous && (previous.mode !== mode || !this.matches(previous.desired))) {
            throw new SetupError('Restore the existing assistant configuration before changing its mode or reconciling external edits.');
        }
        const directory = join(this.storage, 'assistant-exports');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const stat = await lstat(directory); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SetupError('Assistant export storage must be a regular private directory.');
        const path = join(directory, 'assistant-' + randomBytes(12).toString('hex') + '.jsonl');
        const desired = this.values(mode, path); this.checkScopes(desired);
        const original = { ...previous?.original, ...Object.fromEntries(Object.keys(desired).flatMap(key => {
            if (previous && Object.hasOwn(previous.desired, key)) return [];
            const value = this.settings.inspect(key)?.globalValue; return value === undefined ? [] : [[key, value]];
        })) };
        const before = Object.fromEntries(Object.keys(desired).map(key => [key, this.settings.inspect(key)?.globalValue]));
        const file = await open(path, 'wx', 0o600); await file.close();
        const backup: Backup = { mode, path, original, desired };
        try { await withSecretStorage(() => this.secrets.store(KEY, JSON.stringify(backup))); }
        catch (error) { await rm(path, { force: true }); throw error; }
        const changed: string[] = [];
        try {
            for (const [key, value] of Object.entries(desired)) {
                if (!same(this.settings.inspect(key)?.globalValue, before[key])) throw new SetupError('Assistant settings changed during setup. Retry after reconciling the edits.');
                changed.push(key); await this.settings.update(key, value);
            }
            if (Object.entries(desired).some(([key, value]) => !same(this.settings.get(key), value))) throw new SetupError('Editor policy prevented the assistant configuration from taking effect.');
        } catch (error) {
            let restored = true;
            for (const key of changed.reverse()) {
                try {
                    const current = this.settings.inspect(key)?.globalValue;
                    if (same(current, before[key])) continue;
                    if (!same(current, desired[key])) { restored = false; continue; }
                    await this.settings.update(key, before[key]);
                } catch { restored = false; }
            }
            if (restored) {
                if (previous) await withSecretStorage(() => this.secrets.store(KEY, JSON.stringify(previous)));
                else await withSecretStorage(() => this.secrets.delete(KEY));
                await rm(path, { force: true });
            }
            throw error;
        }
    }
    async restore(): Promise<void> { await this.lock(() => this.restoreLocked()); }
    private async restoreLocked(): Promise<void> {
        const backup = await this.backup(); if (!backup) return;
        if (!this.matches(backup.desired)) throw new SetupError('Assistant settings changed outside Agent Usage Meter. Reconcile those edits before restoring.');
        this.checkScopes(backup.desired);
        const changed: string[] = [];
        try {
            for (const key of Object.keys(backup.desired).reverse()) {
                if (!same(this.settings.inspect(key)?.globalValue, backup.desired[key])) throw new SetupError('Assistant settings changed while restoring.');
                changed.push(key); await this.settings.update(key, backup.original[key]);
            }
            await withSecretStorage(() => this.secrets.delete(KEY));
        } catch (error) {
            for (const key of changed.reverse()) {
                if (same(this.settings.inspect(key)?.globalValue, backup.original[key])) await this.settings.update(key, backup.desired[key]);
            }
            throw error;
        }
    }
}
