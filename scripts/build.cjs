// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { build } = require('esbuild');
const { copyFileSync } = require('node:fs');
Promise.all([build({ entryPoints: { extension: 'src/extension.ts', 'codex-hook': 'src/hook.ts', 'cursor-hook': 'src/cursor-hook.ts', 'history-worker': 'src/history-worker.ts' },
    outdir: 'dist', outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs',
    target: 'node20', external: ['vscode'], minify: true, keepNames: true, legalComments: 'eof' }),
    build({ entryPoints: ['src/activity.ts'], outfile: 'media/activity-data.js', bundle: true, platform: 'browser', format: 'iife',
        globalName: 'AgentUsageMeterActivity', target: 'chrome120', minify: true, keepNames: true, legalComments: 'eof' })]).then(() => copyFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'), 'dist/sqlite.wasm')).catch(() => { process.exitCode = 1; });
