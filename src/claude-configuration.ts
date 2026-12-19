// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { reconcileJsonFields } from './configuration-reconciliation';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { object } from './model';
import { readConfiguration, Secrets, SetupError, withConfigurationLock, withSecretStorage, writeConfiguration, writeConfigurationFiles } from './configuration';

export interface ClaudeOptions { path: string; }
interface Backup { version: 1; applied?: string; path: string; original: string | null; accepted: string[]; }
const key = 'agent-usage-meter.claude.configuration.v1';
const digest = (text: string | null) => createHash('sha256').update(text === null ? 'missing' : `file:${text}`).digest('hex');
export function validateClaudeOptions(value: unknown): ClaudeOptions {
    const path = object(value)?.path;
    if (typeof path !== 'string' || path.length > 4096 || /[\0\r\n]/.test(path) || !isAbsolute(path) || basename(path) !== 'settings.json') {
        throw new SetupError('Choose an absolute path to your user Claude Code settings.json file.');
    }
    return { path: resolve(path) };
}
function claudeEnvironment(endpoint: string, token: string): Record<string, string> {
    return {
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'none',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint + '/v1/logs',
        OTEL_EXPORTER_OTLP_HEADERS: '', OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=Bearer ' + token,
        OTEL_EXPORTER_OTLP_METRICS_HEADERS: '', OTEL_EXPORTER_OTLP_TRACES_HEADERS: '',
        OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_ASSISTANT_RESPONSES: '0', OTEL_LOG_TOOL_DETAILS: '0',
        OTEL_LOG_TOOL_CONTENT: '0', OTEL_LOG_MANAGED_SETTINGS: '0', OTEL_LOG_RAW_API_BODIES: '',
        OTEL_RESOURCE_INCLUDE_HOST: '0', CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '0', ENABLE_ENHANCED_TELEMETRY_BETA: '0',
        BETA_TRACING_ENDPOINT: '', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1', DISABLE_FEEDBACK_COMMAND: '1',
    };
}
export function configureClaude(source: string | null, endpoint: string, token: string): string {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !/^[a-f0-9]{64}$/.test(token)) throw new SetupError('A running local receiver is required.');
    let settings;
    try { settings = source === null ? {} : object(JSON.parse(source)); } catch { /* Report only a safe configuration error. */ }
    if (!settings || (settings.env !== undefined && !object(settings.env))) throw new SetupError('Claude Code settings must be a JSON object with a valid env object.');
    const env = { ...object(settings.env), ...claudeEnvironment(endpoint, token) };
    const { otelHeadersHelper: _helper, ...remaining } = settings;
    const text = JSON.stringify({ ...remaining, env }, null, 2) + '\n';
    if (Buffer.byteLength(text) > 65536) throw new SetupError('The updated configuration would exceed 64 KiB.');
    return text;
}
/** Reversible user settings with the same bounded, symlink-safe file operations as other adapters. */
export class ClaudeConfiguration {
    constructor(private readonly secrets: Secrets, private readonly coordinationDirectory: string) {}
    private async backup(): Promise<Backup | undefined> {
        const text = await withSecretStorage(() => this.secrets.get(key));
        if (!text) return;
        try {
            if (text.length > 1024 * 1024) throw new Error();
            const value = object(JSON.parse(text));
            if (!value || value.version !== 1 || !Array.isArray(value.accepted) || !value.accepted.length || value.accepted.length > 2 ||
                !value.accepted.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) ||
                (value.original !== null && (typeof value.original !== 'string' || Buffer.byteLength(value.original) > 65536))) throw new Error();
            if (value.applied !== undefined && (typeof value.applied !== 'string' || Buffer.byteLength(value.applied) > 65536 || !value.accepted.includes(digest(value.applied)))) throw new Error();
            const options = validateClaudeOptions(value);
            return { version: 1, ...options, ...(typeof value.applied === 'string' ? { applied: value.applied } : {}), original: value.original as string | null, accepted: value.accepted as string[] };
        } catch { throw new SetupError('The encrypted configuration backup is invalid. No file was changed.'); }
    }
    private baseline(saved: Backup, current: string | null): string | null | undefined {
        if (current === saved.original || saved.accepted.includes(digest(current))) return saved.original;
        try {
            let applied = saved.applied;
            if (applied === undefined && current !== null) {
                const env = object(object(JSON.parse(current))?.env);
                const endpoint = env?.OTEL_EXPORTER_OTLP_ENDPOINT;
                const token = typeof env?.OTEL_EXPORTER_OTLP_LOGS_HEADERS === 'string' ? env.OTEL_EXPORTER_OTLP_LOGS_HEADERS.match(/^Authorization=Bearer ([a-f0-9]{64})$/)?.[1] : undefined;
                if (typeof endpoint !== 'string' || !token) return;
                // Legacy backups have hashes only. Reconstruct the installed text and verify its saved hash.
                const candidate = configureClaude(saved.original, endpoint, token);
                if (!saved.accepted.includes(digest(candidate))) return;
                applied = candidate;
            }
            if (!applied) return;
            const env = object(object(JSON.parse(applied))?.env);
            if (!env) return;
            const owned = Object.keys(claudeEnvironment('', ''));
            return reconcileJsonFields(saved.original, applied, current, [...owned.map(key => ['env', key]), ['otelHeadersHelper']]);
        } catch { return; }
    }
    async status(): Promise<{ options?: ClaudeOptions; managed: boolean; configured: boolean; conflict: boolean }> {
        const saved = await this.backup();
        if (!saved) return { managed: false, configured: false, conflict: false };
        const current = await readConfiguration(saved.path);
        const baseline = this.baseline(saved, current);
        return { options: { path: saved.path }, managed: true, configured: current !== saved.original && baseline !== undefined, conflict: baseline === undefined };
    }
    async apply(value: unknown, endpoint: string, token: string): Promise<void> {
        const options = validateClaudeOptions(value);
        await withConfigurationLock(this.coordinationDirectory, async () => {
            const previous = await this.backup();
            const same = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
            if (previous && same(previous.path) !== same(options.path)) throw new SetupError('Restore the previous Claude Code settings before choosing a different file.');
            const before = await readConfiguration(options.path);
            const baseline = previous ? this.baseline(previous, before) : before;
            if (baseline === undefined) throw new SetupError('Configuration changed outside Agent Usage Meter. No settings were overwritten. Reconcile those changes before updating or restoring.');
            const original = baseline;
            const after = configureClaude(original, endpoint, token);
            await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
            await withSecretStorage(() => this.secrets.store(key, JSON.stringify({ version: 1, ...options, original, applied: after, accepted: [...new Set([digest(before), digest(after)])] })));
            await writeConfiguration(options.path, before, after);
        });
    }
    async restore(): Promise<void> {
        if (!await this.backup()) return;
        await withConfigurationLock(this.coordinationDirectory, async () => {
            const saved = await this.backup(); if (!saved) return;
            const before = await readConfiguration(saved.path);
            const original = this.baseline(saved, before);
            if (original === undefined) throw new SetupError('Configuration changed outside Agent Usage Meter. Restore was cancelled to preserve your edits.');
            await writeConfigurationFiles([{ path: saved.path, before, after: original }],
                () => withSecretStorage(() => this.secrets.delete(key)));
        });
    }
}
