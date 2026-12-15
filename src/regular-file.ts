// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

/** Open first, then validate the handle before any content is read. */
export async function openRegularFile(path: string) {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('Not a regular file');
        // Also reject symlinks where O_NOFOLLOW is unavailable. Never reopen the path to read it.
        const state = await lstat(path);
        if (state.isSymbolicLink()) throw Object.assign(new Error('Symbolic-link files are not read.'), { code: 'ELOOP' });
        if (!state.isFile() || stat.dev !== state.dev || stat.ino !== state.ino) throw new Error('Source changed while opening');
        return { file, stat };
    } catch (error) { await file.close(); throw error; }
}
