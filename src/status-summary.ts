// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { usageSummary } from './activity';
import { ActivityEvent } from './model';
import { providerIds, providerName } from './providers';
type Translate = (source: string, ...args: (string | number)[]) => string;
// Dynamic labels and locale output must stay text inside native Markdown tables.
const cell = (value: string) => value.replace(/[\\`*_{}[\]()<>#+.!|$-]/g, '\\$&').replace(/[\r\n]/g, ' ');
/** The editor status is independent of transient dashboard filters. */
export function statusSummary(events: readonly ActivityEvent[], running: boolean, t: Translate, locale: string) {
    const summary = usageSummary(events);
    const number = (value: number) => value.toLocaleString(locale);
    const compact = (value: number) => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
    const latency = (value: number | undefined) => value === undefined ? '—' : value >= 1000 ? (value / 1000).toLocaleString(locale, { maximumFractionDigits: 2 }) + ' s' : value.toLocaleString(locale, { maximumFractionDigits: 2 }) + ' ms';
    const reading = summary.tokens === undefined ? t('{0} calls', compact(summary.calls)) : t('{0} tokens', compact(summary.tokens));
    const text = '$(hubot) AUM' + (events.length ? ' · ' + reading : '');
    const lines = ['**$(hubot) Agent Usage Meter**', '', cell(t(running ? 'Local monitoring running' : 'Local monitoring stopped'))];
    for (const provider of providerIds) {
        const selected = events.filter(event => event.adapter === provider); if (!selected.length) continue;
        const usage = usageSummary(selected);
        const rows = [
            [t('Tool calls'), number(usage.calls)],
            [t('Measured tokens'), usage.tokens === undefined ? '—' : number(usage.tokens)],
            [t('Measured responses'), number(usage.responses)],
            [t('Mean tool latency'), latency(usage.latency)],
        ];
        lines.push('', '| ' + cell(providerName(provider)) + ' | |', '| :--- | ---: |', ...rows.map(row => '| ' + cell(row[0]!) + ' | **' + cell(row[1]!) + '** |'));
    }
    lines.push('', cell(t('Activity across all sources')));
    return { text, tooltip: lines.join('\n') };
}
