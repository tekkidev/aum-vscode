// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { SetupError } from './configuration';

/** Use the provider's documented shell and keep helper paths literal. */
export function createHookCommand(helper: string, config: string, provider: 'codex' | 'cursor', platform = process.platform): string {
    const quote = (path: string): string => {
        if (/[\0\r\n]/.test(path)) throw new SetupError('The helper needs a shell-safe installation path.');
        if (platform !== 'win32') return "'" + path.replace(/'/g, "'\\''") + "'";
        // Cursor desktop uses PowerShell on Windows. Single quotes prevent expansion.
        if (provider === 'cursor') return "'" + path.replace(/'/g, "''") + "'";
        if (/["%!]/.test(path)) throw new SetupError('The helper needs a shell-safe installation path.');
        return '"' + path + '"';
    };
    return 'node ' + quote(helper) + ' --config ' + quote(config);
}
