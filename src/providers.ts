// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
export const providerIds = ['codex', 'copilot', 'claude', 'cursor'] as const;
export type Provider = typeof providerIds[number];
export type Source = 'all' | Provider;
export const isProvider = (value: unknown): value is Provider => providerIds.some(id => id === value);
export const providerName = (id: Provider): string => ({ codex: 'Codex', copilot: 'Copilot', claude: 'Claude Code', cursor: 'Cursor' })[id];
