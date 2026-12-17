// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { forwardHook } from './hook-client';
import { observeCursor } from './adapters/cursor';

/** Observation hooks neither change tool results nor inject agent instructions. */
export async function runCursorHook(args = process.argv.slice(2)): Promise<void> {
    await forwardHook(args, (payload, config, identify) => observeCursor(payload, identify, Date.now(), {
        files: config.files === true, fileNames: config.fileNames === true, domains: config.domains === true,
    }));
}
if (require.main === module) void runCursorHook().catch(() => undefined).finally(() => { process.stdout.write('{}'); });
