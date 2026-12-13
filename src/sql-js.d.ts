// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
declare module 'sql.js' {
    export interface Statement { bind(values?: unknown[]): void; step(): boolean; getAsObject(): Record<string, unknown>; free(): boolean; }
    export interface Database { run(sql: string, values?: unknown[]): Database; exec(sql: string): { columns: string[]; values: unknown[][] }[]; prepare(sql: string): Statement; export(): Uint8Array; close(): void; }
    export interface SqlJs { Database: new (data?: Uint8Array) => Database; }
    export default function init(options: { wasmBinary: Uint8Array; useOldExtensionFunctions: boolean }): Promise<SqlJs>;
}
