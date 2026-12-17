// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { observeTargets } from './adapters/codex';
import { forwardHook } from './hook-client';

/** Observation must never deny a tool or write tool data to stdout/stderr. */
export async function runHook(args = process.argv.slice(2)): Promise<void> {
    await forwardHook(args, (payload, config, identify) => observeTargets(payload, identify, Date.now(), {
        fileNames: config.fileNames === true, domains: config.domains === true, relativeNamesOnly: config.relativeNamesOnly !== false,
    }));
}
if (require.main === module) { void runHook().catch(() => undefined); }
