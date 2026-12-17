// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
export const tableRowLimits = { min: 10, max: 1000, default: 100 } as const;

/** A bounded display preference, independent of stored activity and exports. */
export function tableRowLimit(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= tableRowLimits.min && value <= tableRowLimits.max
        ? value : tableRowLimits.default;
}
