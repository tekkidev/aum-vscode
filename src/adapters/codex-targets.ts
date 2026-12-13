// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { posix, win32 } from 'node:path';
import { isIP } from 'node:net';
import { ActivityEvent, Identity, label, object } from '../model';

export interface ObservationOptions { fileNames?: boolean; domains?: boolean; }
export const sensitivePath = (value: string): boolean => /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.kube|\.git|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|credentials(?:\.[^\\/]*)?|[^\\/]*\.(?:pem|key|p12))(?=[\\/]|$)/i.test(value);

/** Only normalized relative targets, never absolute paths or traversal. */
export function relativeTarget(value: unknown): string | undefined {
    if (typeof value !== 'string' || !value.length || value.length > 512 || /[\x00-\x1f\x7f<>\u202a-\u202e\u2066-\u2069]/.test(value) ||
        value.includes('\\') || value.includes(':') || posix.isAbsolute(value) || win32.isAbsolute(value) || sensitivePath(value)) { return; }
    if (value !== '.' && value.split('/').some(part => !part || part === '.' || part === '..')) { return; }
    return value;
}
function localTarget(value: string, cwd: unknown): string | undefined {
    if (typeof cwd !== 'string' || !cwd.length || cwd.length > 4096 || /[\x00-\x1f]/.test(cwd) || sensitivePath(value)) { return; }
    const path = /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd) ? win32 : posix;
    if (!path.isAbsolute(cwd) || (path === posix && (/^[a-z]:/i.test(value) || value.includes('\\')))) { return; }
    const relative = path.relative(cwd, path.resolve(cwd, value)).replace(/\\/g, '/');
    return relativeTarget(relative || '.');
}
export function domainName(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 253 || value !== value.toLowerCase() || isIP(value)) { return; }
    const parts = value.split('.');
    return parts.length > 1 && parts.every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ? value : undefined;
}
function urlDomain(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 4096) { return; }
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { return; }
        return domainName(url.hostname.replace(/\.$/, ''));
    } catch { return; }
}

/** Observe explicit supported inputs; never execute tools, parse shell commands or read targets. */
export function observeTargets(payload: unknown, identify: Identity, now = Date.now(), options: ObservationOptions = {}): ActivityEvent[] {
    const raw = object(payload);
    if (raw?.hook_event_name !== 'PostToolUse') { return []; }
    const tool = label(raw.tool_name);
    if (!tool || tool === 'Bash' || /(?:^|_)(?:exec|shell|terminal)(?:_|$)/i.test(tool)) { return []; }
    const input = object(raw.tool_input);
    const paths: { value: string; directory: boolean }[] = [];
    for (const key of ['file_path', 'path', 'filePath', 'directory', 'dir_path']) {
        const value = input?.[key];
        if (typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('://')) {
            paths.push({ value, directory: ['directory', 'dir_path'].includes(key) || /directory|list_dir|read_dir/i.test(tool) });
        }
    }
    if (Array.isArray(input?.paths) && input.paths.length <= 100) {
        for (const value of input.paths) {
            if (typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('://')) { paths.push({ value, directory: false }); }
        }
    }
    if (tool === 'apply_patch' && typeof input?.command === 'string' && input.command.length <= 262144) {
        for (const match of input.command.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.{1,4096})$|^\*\*\* Move to: (.{1,4096})$/gm)) {
            if (paths.length < 100) { paths.push({ value: (match[1] ?? match[2])!, directory: false }); }
        }
    }
    const session = typeof raw.session_id === 'string' ? identify(raw.session_id.slice(0, 256)) : undefined;
    const event = (kind: 'file' | 'web', target: string): ActivityEvent => ({
        id: identify(JSON.stringify([raw.session_id, raw.tool_use_id, tool, now, kind, target])),
        adapter: 'codex', kind, timestamp: now, session, tool, outcome: 'unknown',
    });
    const operation = /read|view|open|list|directory/i.test(tool) ? 'read' : /write|edit|patch|delete|create/i.test(tool) ? 'write' : 'unknown';
    const result: ActivityEvent[] = [];
    const seen = new Set<string>();
    for (const path of paths.slice(0, 100)) {
        if (seen.has(path.value)) { continue; } seen.add(path.value);
        const item = event('file', path.value);
        item.operation = operation;
        item.fileCategory = sensitivePath(path.value) || (typeof raw.cwd === 'string' && sensitivePath(raw.cwd)) ? 'sensitive-pattern' : 'other';
        item.targetType = path.directory ? 'directory' : 'file';
        item.fileType = path.directory ? undefined : /\.(?:md|markdown|rst|txt|adoc|pdf)$/i.test(path.value) ? 'documentation' :
            /\.(?:py|ts|tsx|js|jsx|java|kt|php|rs|go|c|h|cpp|cs|rb|sh|swift)$/i.test(path.value) ? 'source' : 'other';
        if (options.fileNames === true && item.fileCategory !== 'sensitive-pattern') { item.filePath = localTarget(path.value, raw.cwd); }
        result.push(item);
    }
    if (options.domains === true) {
        const urls: unknown[] = [input?.url, input?.uri];
        if (Array.isArray(input?.urls) && input.urls.length <= 20) { urls.push(...input.urls); }
        const domains = new Set(urls.map(urlDomain).filter((value): value is string => value !== undefined));
        for (const domain of domains) { result.push({ ...event('web', domain), domain }); }
    }
    return result.slice(0, 100);
}
