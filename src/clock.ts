// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { execFile } from 'node:child_process';

export type HourCycle = 'h12' | 'h23';
type ReadCommand = (command: string, args: string[]) => Promise<string>;
const readCommand: ReadCommand = (command, args) => new Promise(resolve => {
    execFile(command, args, { timeout: 1000, maxBuffer: 16384, encoding: 'utf8',
        shell: false, windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout));
});

/** Linux desktop clock preferences can differ from JavaScript's default locale. */
export async function readSystemHourCycle(platform = process.platform, read = readCommand): Promise<HourCycle> {
    if (platform === 'linux') {
        const desktop = (await read('gsettings', ['get', 'org.gnome.desktop.interface', 'clock-format'])).trim();
        if (desktop === "'24h'") return 'h23';
        if (desktop === "'12h'") return 'h12';
        const locale = await read('locale', ['-k', 'LC_TIME']);
        const pattern = /^t_fmt="([^"]*)"$/m.exec(locale)?.[1]?.replace(/%%/g, '');
        if (pattern && /%[HkRT]/.test(pattern)) return 'h23';
        if (pattern && /%[IlrpP]/.test(pattern)) return 'h12';
    }
    const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
    return cycle === 'h11' || cycle === 'h12' ? 'h12' : 'h23';
}
