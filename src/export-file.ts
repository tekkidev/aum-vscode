// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export class ExportError extends Error {}

async function destination(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
    try { return await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** Save only to a destination returned by the user's confirmed Save dialog. */
export async function writeExport(path: string, content: () => Promise<string | Uint8Array>): Promise<void> {
    const before = await destination(path);
    if (before && !before.isFile()) throw new ExportError('Choose a regular local file for exported history.');
    const bytes = await content();
    if (!before) {
        // A new destination stays exclusive if another writer creates it meanwhile.
        try { await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ExportError('The export destination changed. Choose the file again.');
            throw error;
        }
        return;
    }
    const temporary = join(dirname(path), '.agent-usage-meter-' + randomBytes(12).toString('hex') + '.tmp');
    let owned = false;
    try {
        const file = await open(temporary, 'wx', 0o600); owned = true;
        try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
        const current = await destination(path);
        if (!current?.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) {
            throw new ExportError('The export destination changed. Choose the file again.');
        }
        // Replace the directory entry without following a destination symlink or truncating the old file.
        await rename(temporary, path);
    } finally { if (owned) await rm(temporary, { force: true }); }
}
