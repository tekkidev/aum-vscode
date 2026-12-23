// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import js from '@eslint/js';
import globals from 'globals';
import { defineConfig } from 'eslint/config';

export default defineConfig([
    {
        files: ['media/dashboard.js', 'scripts/*.cjs', 'test/*.cjs', 'eslint.config.mjs'],
        extends: [js.configs.recommended],
        linterOptions: { reportUnusedDisableDirectives: 'error' },
    },
    {
        files: ['scripts/*.cjs', 'test/*.cjs', 'eslint.config.mjs'],
        languageOptions: { globals: globals.node },
    },
    {
        files: ['media/dashboard.js'],
        languageOptions: {
            sourceType: 'script',
            globals: { ...globals.browser, acquireVsCodeApi: 'readonly', AgentUsageMeterActivity: 'readonly' },
        },
    },
    {
        // Playwright evaluates these callbacks inside the browser.
        files: ['test/browser.cjs', 'test/model-ranking-browser.cjs', 'test/freshness-browser.cjs', 'test/vscode-live.cjs'],
        languageOptions: { globals: globals.browser },
    },
]);
