// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { posix, win32 } from 'node:path';
import { targetPath } from './adapters/codex-targets';

/** Presentation metadata for validated retained paths. No filesystem access. */
export function targetPathDetails(value: unknown, directory = false, platform: NodeJS.Platform = process.platform) {
    const path = targetPath(value);
    if (!path) return;
    const windows = /^[a-z]:\//i.test(path) || path.startsWith('//');
    const flavor = windows ? win32 : posix;
    const folder = (directory ? path : flavor.dirname(path)).replace(/\\/g, '/');
    const local = platform === 'win32' ? windows && win32.isAbsolute(path) : !windows && posix.isAbsolute(path);
    return { folder, local };
}
