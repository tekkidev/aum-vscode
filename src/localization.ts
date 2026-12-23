// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { object } from './model';
const supported = ['en', 'it', 'el', 'cs', 'hu', 'es', 'fr', 'de', 'pt-br', 'pl', 'sv', 'nb', 'da', 'ja', 'ko', 'zh-cn', 'th', 'ms', 'id'];
export function localeFor(selected: string, editor: string): string {
    const value = (selected === 'system' ? editor : selected).toLowerCase();
    if (value.startsWith('pt')) return 'pt-br';
    if (value.startsWith('zh') && !/^zh-(tw|hk|hant)/.test(value)) return 'zh-cn';
    if (value === 'no' || value.startsWith('no-') || value.startsWith('nb')) return 'nb';
    return supported.includes(value) ? value : supported.includes(value.split('-')[0]!) ? value.split('-')[0]! : 'en';
}
export async function loadTranslations(root: string, locale: string): Promise<Record<string, string>> {
    if (!supported.includes(locale) || locale === 'en') return {};
    try {
        const text = await readFile(join(root, 'media', 'locales', 'bundle.l10n.' + locale + '.json'), 'utf8');
        if (text.length > 256000) return {};
        const data = object(JSON.parse(text)); if (!data) return {};
        return Object.fromEntries(Object.entries(data).filter(([key, value]) => key.length < 1500 && typeof value === 'string' && value.length < 2000)) as Record<string, string>;
    } catch { return {}; }
}
export function translate(messages: Record<string, string>, source: string, ...args: (string | number)[]): string {
    return (Object.hasOwn(messages, source) ? messages[source]! : source).replace(/\{(\d+)\}/g, (match, index: string) => String(args[Number(index)] ?? match));
}
