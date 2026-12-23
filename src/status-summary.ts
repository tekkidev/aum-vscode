// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { outcomeCounts, outcomeSegments, usageSummary } from './activity';
import { sumCounts } from './diagnostics';
import { icon } from './icons';
import { ActivityEvent } from './model';
import { Provider, providerIds, providerName } from './providers';
type Translate = (source: string, ...args: (string | number)[]) => string;
export type StatusMetric = 'tokens' | 'cost';
export type StatusDisplay = StatusMetric | 'none';
export type StatusSources = Partial<Record<Provider, { running: boolean; endpoint?: string }>>;
export type StatusTheme = 'light' | 'dark' | 'highContrast' | 'highContrastLight';
export const statusCommands = { tokens: 'agent-usage-meter.statusTokens', cost: 'agent-usage-meter.statusCost', none: 'agent-usage-meter.statusNone' } as const;
const palettes = {
    dark: { background: '#252a30', selected: '#1d5f8e', selectedForeground: '#f5f9ff', foreground: '#e0e5eb', muted: '#b0bbc5', border: '#54738a', track: '#46505a', blue: '#459ad2', orange: '#f4a35b', purple: '#bc9ce2', green: '#83cc98' },
    light: { background: '#ffffff', selected: '#1b5a87', selectedForeground: '#ffffff', foreground: '#25313d', muted: '#596774', border: '#9db1c1', track: '#dde4e9', blue: '#236da2', orange: '#b85216', purple: '#7750a2', green: '#287a43' },
    highContrast: { background: '#000000', selected: '#005a9e', selectedForeground: '#ffffff', foreground: '#ffffff', muted: '#eeeeee', border: '#ffffff', track: '#444444', blue: '#00bfff', orange: '#ffc266', purple: '#ddbbff', green: '#90ee90' },
    highContrastLight: { background: '#ffffff', selected: '#004a87', selectedForeground: '#ffffff', foreground: '#000000', muted: '#333333', border: '#000000', track: '#dddddd', blue: '#004a87', orange: '#7a3a00', purple: '#562078', green: '#155b20' },
};
// All dynamic text stays inside escaped SVG text or Markdown image alternatives.
const xml = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
const imageText = (value: string) => xml(value).replace(/[\\`*_{}[\]()#+.!|$-]/g, character => '&#' + character.codePointAt(0) + ';');
const image = (svg: string, alternative: string) => '![' + imageText(alternative) + '](data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') + ')';
const textWidth = (value: string, size = 13) => Array.from(value).reduce((width, character) => width + (character.codePointAt(0)! > 0x2ff ? size : size * (/[ il.,;:!|]/.test(character) ? .33 : .59)), 0);
function wrap(value: string, width: number, size = 12): string[] {
    const lines: string[] = []; let line = '';
    for (const word of value.split(/\s+/)) {
        if (line && textWidth(line + ' ' + word, size) > width) { lines.push(line); line = ''; }
        for (const character of (line ? ' ' : '') + word) {
            if (line && textWidth(line + character, size) > width) { lines.push(line); line = ''; }
            line += character;
        }
    }
    if (line) lines.push(line);
    return lines;
}
/** The editor status is independent of transient dashboard filters. */
export function statusSummary(events: readonly ActivityEvent[], running: boolean, t: Translate, locale: string,
    options: { display?: StatusDisplay; metric?: StatusMetric; theme?: StatusTheme; sources?: StatusSources } = {}) {
    const display = options.display ?? 'tokens'; const metric = display === 'none' ? options.metric ?? 'tokens' : display; const palette = palettes[options.theme ?? 'dark'];
    const summary = usageSummary(events);
    const models = events.filter(event => providerIds.some(provider => provider === event.adapter) && event.kind === 'model');
    const costs = models.filter(event => event.costUsdMicros !== undefined);
    const totalCost = sumCounts(costs.map(event => event.costUsdMicros!));
    const number = (value: number) => value.toLocaleString(locale);
    const compact = (value: number) => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
    const money = (value: number | undefined) => value === undefined ? '—' : new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 }).format(value / 1000000);
    const latency = (value: number | undefined) => value === undefined ? '—' : value >= 1000 ? (value / 1000).toLocaleString(locale, { maximumFractionDigits: 2 }) + ' s' : value.toLocaleString(locale, { maximumFractionDigits: 2 }) + ' ms';
    const reading = metric === 'cost' ? totalCost === undefined ? t('Cost unavailable') : '≈ ' + money(totalCost)
        : summary.tokens === undefined ? t('{0} calls', compact(summary.calls)) : t('{0} tokens', compact(summary.tokens));
    const text = '$(telescope) AUM' + (display !== 'none' && (events.length || metric === 'cost') ? ' · ' + reading : '');
    const providers = providerIds.flatMap(provider => {
        const selected = events.filter(event => event.adapter === provider), source = options.sources?.[provider];
        if (!selected.length && !source?.running) return [];
        return [{ provider, source, responses: selected.filter(event => event.kind === 'model').length, costResponses: selected.filter(event => event.kind === 'model' && event.costUsdMicros !== undefined).length, usage: usageSummary(selected), cost: sumCounts(selected.filter(event => event.kind === 'model' && event.costUsdMicros !== undefined).map(event => event.costUsdMicros!)) }];
    });
    const width = providers.length > 1 ? 640 : 380; const columns = providers.length > 1 ? 2 : 1;
    const cardWidth = (width - 32 - (columns - 1) * 16) / columns;
    const transportHeight = options.sources ? 32 : 0;
    const cardHeight = 163 + transportHeight; const rows = Math.ceil(providers.length / columns);
    const emptyLines = wrap(t('No retained activity'), width - 32, 13);
    const outcomeY = 76 + (rows ? rows * (cardHeight + 12) : Math.max(48, emptyLines.length * 18 + 12));
    const captionLines = wrap(t('Counts of tool calls, requests and other observations.'), width - 32, 12);
    const captionY = outcomeY + 108;
    const scopeY = captionY + (captionLines.length - 1) * 18 + 28;
    const topInset = 6;
    const height = scopeY + 20 + topInset;
    const svgText = (value: string, x: number, y: number, extra = '') => `<text x="${x}" y="${y}" ${extra}>${xml(value)}</text>`;
    const svgIcon = (name: Parameters<typeof icon>[0], x: number, y: number, color: string) => `<g transform="translate(${x} ${y})" color="${color}">${icon(name)}</g>`;
    const description = ['Agent Usage Meter', t(running ? 'Local monitoring running' : 'Local monitoring stopped')];
    const pieces = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
        `<rect x="1" y="${1 + topInset}" width="${width - 2}" height="${height - topInset - 2}" rx="12" fill="${palette.background}" stroke="${palette.border}"/>`,
        `<g transform="translate(0 ${topInset})" font-family="system-ui, sans-serif" font-size="13" fill="${palette.foreground}">`, svgIcon('robot', 16, 16, palette.blue), svgText('Agent Usage Meter', 40, 30, 'font-size="15" font-weight="600"'),
        `<circle cx="20" cy="51" r="4" fill="${running ? palette.green : palette.muted}"/>`, svgText(t(running ? 'Local monitoring running' : 'Local monitoring stopped'), 32, 55, `fill="${palette.muted}"`)];
    for (const [index, provider] of providers.entries()) {
        const x = 16 + index % columns * (cardWidth + 16), y = 76 + Math.floor(index / columns) * (cardHeight + 12);
        pieces.push(`<rect x="${x}" y="${y}" width="${cardWidth}" height="${cardHeight}" rx="8" fill="none" stroke="${palette.border}" stroke-opacity=".55"/>`, svgText(providerName(provider.provider), x + 12, y + 23, 'font-weight="600"'));
        description.push(providerName(provider.provider));
        const metrics: { label: string; value: string; compactValue?: string; icon: Parameters<typeof icon>[0]; color: string }[] = [
            { label: t('Tool calls'), value: number(provider.usage.calls), icon: 'terminal', color: palette.blue },
            metric === 'cost' ? { label: t('Estimated cost'), value: money(provider.cost), compactValue: provider.cost === undefined ? undefined : new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 3 }).format(provider.cost / 1000000), icon: 'activity', color: palette.orange }
                : { label: t('Measured tokens'), value: provider.usage.tokens === undefined ? '—' : number(provider.usage.tokens), compactValue: provider.usage.tokens === undefined ? undefined : compact(provider.usage.tokens), icon: 'cpu', color: palette.orange },
            { label: t(metric === 'cost' ? 'Responses with cost' : 'Measured responses'), value: number(metric === 'cost' ? provider.costResponses : provider.usage.responses) + ' / ' + number(provider.responses), icon: 'collection', color: palette.blue },
            { label: t('Mean tool latency'), value: latency(provider.usage.latency), icon: 'stopwatch', color: palette.purple },
        ];
        for (const [i, metric] of metrics.entries()) {
            const baseline = y + 49 + i * 32;
            const value = metric.compactValue && textWidth(metric.value) > cardWidth * .45 ? metric.compactValue : metric.value;
            const labelSpace = cardWidth - 48 - textWidth(value);
            let labelSize = textWidth(metric.label) > labelSpace ? Math.max(11, Math.min(13, 13 * labelSpace / textWidth(metric.label))) : 13;
            if (wrap(metric.label, labelSpace, labelSize).length > 1) labelSize = 11;
            const labelLines = wrap(metric.label, labelSpace, labelSize);
            pieces.push(svgIcon(metric.icon, x + 12, baseline - 12, metric.color),
                ...labelLines.map((line, index) => svgText(line, x + 34, baseline + index * 14 - (labelLines.length - 1) * 7, `font-size="${labelSize}"`)),
                svgText(value, x + cardWidth - 12, baseline, 'text-anchor="end" font-variant-numeric="tabular-nums"'));
            description.push(metric.label + ': ' + metric.value);
        }
        if (provider.source) {
            let address: string | undefined;
            try {
                const url = new URL(provider.source.endpoint ?? '');
                if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) >= 1024 && Number(url.port) <= 65535 && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) address = url.host;
            } catch { /* Only the receiver's local address is shown. */ }
            const source = provider.provider === 'copilot' ? t('Local file export') : address ?? t(provider.source.running ? 'Collecting' : 'Stopped');
            pieces.push(svgIcon(provider.provider === 'copilot' ? 'collection' : 'server', x + 12, y + 165, palette.muted),
                svgText(source, x + 34, y + 177, `fill="${palette.muted}"`),
                `<circle cx="${x + cardWidth - 16}" cy="${y + 173}" r="3" fill="${provider.source.running ? palette.green : palette.muted}"/>`);
            description.push(source + ': ' + t(provider.source.running ? 'Collecting' : 'Stopped'));
        }
    }
    if (!rows) for (const [index, line] of emptyLines.entries()) pieces.push(svgText(line, 16, 101 + index * 18));
    const counts = outcomeCounts(events);
    const categories = { success: { label: 'Successful', color: palette.blue }, error: { label: 'Failed', color: palette.orange },
        unknown: { label: 'Unknown', color: palette.muted }, other: { label: 'Other', color: palette.track } };
    pieces.push(svgText(t('All activity'), 16, outcomeY + 18, 'font-weight="600"'), svgText(number(counts.all), width - 16, outcomeY + 18, 'text-anchor="end"'),
        `<defs><clipPath id="outcome-track"><rect x="16" y="${outcomeY + 30}" width="${width - 32}" height="8" rx="4"/></clipPath></defs>`,
        `<rect x="16" y="${outcomeY + 30}" width="${width - 32}" height="8" rx="4" fill="${palette.track}"/>`);
    description.push(t('All activity') + ': ' + number(counts.all));
    let offset = 16;
    for (const [index, segment] of outcomeSegments(counts).entries()) {
        const category = categories[segment.key]; const segmentWidth = (width - 32) * segment.width / 100;
        if (segmentWidth) pieces.push(`<rect clip-path="url(#outcome-track)" data-outcome="${segment.key}" x="${offset}" y="${outcomeY + 30}" width="${segmentWidth}" height="8" fill="${category.color}"/>`);
        offset += segmentWidth;
        const x = 16 + index % 2 * (width / 2), y = outcomeY + 60 + Math.floor(index / 2) * 24;
        const label = t(category.label), value = number(counts[segment.key]);
        const labelSpace = width / 2 - 60 - textWidth(value);
        const size = Math.max(11, Math.min(13, 13 * labelSpace / textWidth(label)));
        pieces.push(`<circle cx="${x + 4}" cy="${y - 4}" r="4" fill="${category.color}"/>`, svgText(label, x + 16, y, `font-size="${size}"`),
            svgText(value, x + width / 2 - 32, y, 'text-anchor="end" font-variant-numeric="tabular-nums"'));
        description.push(label + ': ' + value);
    }
    for (const [index, line] of captionLines.entries()) {
        pieces.push(svgText(line, 16, captionY + index * 18, `font-size="12" fill="${palette.muted}"`));
    }
    pieces.push(svgText(t('Activity across all sources'), 16, scopeY, `font-size="12" fill="${palette.muted}"`), '</g></svg>');
    description.push(t('Counts of tool calls, requests and other observations.'), t('Activity across all sources'));
    const svg = pieces.join(''); const alternative = description.join('. ');
    const controlsWidth = Math.min(width, 640);
    const noneWidth = Math.max(72, Math.min(controlsWidth * .3, textWidth(t('None')) + 48));
    const choices = (['none', 'tokens', 'cost'] as const).map(mode => {
        const selected = mode === display; const label = t(mode === 'tokens' ? 'Tokens' : mode === 'cost' ? 'Cost' : 'None');
        const buttonWidth = mode === 'none' ? noneWidth : (controlsWidth - 16 - noneWidth) / 2;
        const imageWidth = buttonWidth + (mode === 'cost' ? 0 : 8);
        const fill = selected ? mode === 'none' ? palette.track : palette.selected : palette.background;
        const stroke = selected ? mode === 'none' ? palette.muted : palette.selected : palette.border;
        const foreground = selected ? mode === 'none' ? palette.foreground : palette.selectedForeground : palette.foreground;
        const button = `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="34" viewBox="0 0 ${imageWidth} 34"><rect x="1" y="1" width="${buttonWidth - 2}" height="32" rx="16" fill="${fill}" stroke="${stroke}"/><circle cx="18" cy="17" r="5" fill="${selected ? foreground : 'none'}" stroke="${selected ? foreground : palette.muted}"/>${svgText(label, buttonWidth / 2 + 7, 22, `text-anchor="middle" font-family="system-ui, sans-serif" font-size="13" fill="${foreground}"`)}</svg>`;
        return '[' + image(button, mode === 'none' ? t('Hide measurements in status bar') : t('Show {0} in status bar', label)) + '](command:' + statusCommands[mode] + ')';
    });
    return { text, tooltip: image(svg, alternative) + '\n\n' + choices.join(''), description: alternative, svg };
}
