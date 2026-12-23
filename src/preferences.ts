// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { object } from './model';
import { tableRowLimit, tableRowLimits } from './table-limits';
import { isProvider, Source } from './providers';
import { SetupError } from './configuration';
export const languages = ['system', 'en', 'it', 'el', 'cs', 'hu', 'es', 'fr', 'de', 'pt-BR', 'pl', 'sv', 'nb', 'da', 'ja', 'ko', 'zh-CN', 'th', 'ms', 'id'] as const;
export interface Preferences {
    theme: 'system' | 'dark' | 'light'; timeFormat: 'system' | '12h' | '24h'; language: string; retentionDays: number; maxEvents: number; tableRowLimit: number;
    latencyWarningMs: number; chartMinutes: number; defaultSource: Source; port: number; claudePort: number; cursorPort: number; exportFormat: 'json' | 'csv' | 'sqlite'; showStatusBarOnStartup: boolean;
}
export const defaults: Preferences = { theme: 'system', timeFormat: 'system', language: 'system', retentionDays: 0, maxEvents: 5000, tableRowLimit: tableRowLimits.default, latencyWarningMs: 5000, chartMinutes: 15, defaultSource: 'all', port: 4819, claudePort: 4821, cursorPort: 4822, exportFormat: 'json', showStatusBarOnStartup: false };
export const preferenceKeys = Object.keys(defaults) as (keyof Preferences)[];
export function validatePreferences(value: unknown): Preferences {
    const v = object(value);
    if (!v || typeof v.showStatusBarOnStartup !== 'boolean' || tableRowLimit(v.tableRowLimit) !== v.tableRowLimit || !['system', '12h', '24h'].includes(String(v.timeFormat)) || !['json', 'csv', 'sqlite'].includes(String(v.exportFormat)) || !['system', 'dark', 'light'].includes(String(v.theme)) || !languages.includes(v.language as typeof languages[number]) ||
        ![0, 1, 7, 30].includes(Number(v.retentionDays)) || ![15, 30, 60].includes(Number(v.chartMinutes)) || (v.defaultSource !== 'all' && !isProvider(v.defaultSource)) ||
        !['retentionDays', 'maxEvents', 'latencyWarningMs', 'chartMinutes', 'port', 'claudePort', 'cursorPort'].every(key => typeof v[key] === 'number' && Number.isInteger(v[key])) ||
        Number(v.maxEvents) < 1000 || Number(v.maxEvents) > 20000 || Number(v.latencyWarningMs) < 0 || Number(v.latencyWarningMs) > 86400000 || Number(v.port) < 1024 || Number(v.port) > 65535 || Number(v.claudePort) < 1024 || Number(v.claudePort) > 65535 || Number(v.cursorPort) < 1024 || Number(v.cursorPort) > 65535) {
        throw new SetupError('Choose valid extension settings before applying.');
    }
    return Object.fromEntries(preferenceKeys.map(key => [key, v[key]])) as unknown as Preferences;
}
export function readPreferences(read: (key: string, fallback: unknown) => unknown): Preferences {
    const values = { ...defaults };
    for (const key of preferenceKeys) {
        const value = read(key, defaults[key]);
        try { validatePreferences({ ...defaults, [key]: value }); (values as unknown as Record<string, unknown>)[key] = value; } catch { /* An invalid external setting uses its documented default. */ }
    }
    return values;
}
