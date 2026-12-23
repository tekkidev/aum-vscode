// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile, writeFile, stat, symlink } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { LocalHistory } = require('../out/history');
const { safeSnapshot, exportText } = require('../out/history-data');
const worker = resolve(__dirname, '../dist/history-worker.cjs');
const event = (i = 1, age = 0) => ({ id: i.toString(16).padStart(24, '0'), adapter: 'codex', kind: 'tool', tool: 'read_file', outcome: 'success', timestamp: Date.now() - age, session: 'a'.repeat(24), durationMs: 20 });
const snapshot = events => ({ events, spans: [] });
async function fixture(fn) { const dir = await mkdtemp(join(tmpdir(), 'agent-usage-meter-history-')); try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); } }

test('opt-in SQLite history persists across restarts, expires by period and uses private file permissions', async () => fixture(async dir => {
    let history = new LocalHistory(worker, dir);
    try {
        assert.equal((await history.configure(7, 1000)).events.length, 0);
        await history.save(snapshot([event(1), event(2, 2 * 86400000)]));
        assert.ok((await readFile(join(dir, 'history.sqlite'))).subarray(0, 16).equals(Buffer.from('SQLite format 3\0')));
        if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'history.sqlite'))).mode & 0o777, 0o600);
        await history.close(); history = new LocalHistory(worker, dir);
        assert.equal((await history.configure(7, 1000)).events.length, 2);
        assert.equal((await history.configure(1, 1000)).events.length, 1);
        await history.configure(0, 1000); await assert.rejects(readFile(join(dir, 'history.sqlite')), { code: 'ENOENT' });
    } finally { await history.close(); }
}));

test('workspace histories are isolated and concurrent writers cannot overwrite the same database', async () => fixture(async dir => {
    const a = new LocalHistory(worker, join(dir, 'a')); const b = new LocalHistory(worker, join(dir, 'b')); const collision = new LocalHistory(worker, join(dir, 'a'));
    try {
        await a.configure(30, 1000); await a.save(snapshot([event()]));
        await b.configure(30, 1000); assert.equal((await b.configure(30, 1000)).events.length, 0);
        await assert.rejects(collision.configure(30, 1000), /another window/);
        assert.equal((await a.configure(30, 1000)).events.length, 1);
    } finally { await Promise.all([a.close(), b.close(), collision.close()]); }
}));

test('persistence bounds rows, redacts opted-out names through replacement, and clear removes stored data', async () => fixture(async dir => {
    const history = new LocalHistory(worker, dir);
    try {
        await history.configure(30, 1000);
        const events = Array.from({ length: 1200 }, (_, i) => event(i + 1));
        events.push({ ...event(1201), kind: 'file', fileCategory: 'other', filePath: 'docs/example.md' });
        await history.save(snapshot(events)); assert.equal((await history.configure(30, 1000)).events.length, 1000);
        const sanitized = snapshot([{ ...event(1201), kind: 'file', fileCategory: 'other' }]); await history.save(sanitized);
        assert.ok(!(await readFile(join(dir, 'history.sqlite'))).includes(Buffer.from('docs/example.md')));
        await history.save(snapshot([])); assert.equal((await history.configure(30, 1000)).events.length, 0);
    } finally { await history.close(); }
}));

test('exports retain only allowed metadata and CSV cells cannot execute spreadsheet formulas', async () => {
    const v = event(); const data = safeSnapshot(snapshot([{ ...v, token: 'SYNTHETIC_SECRET', arguments: 'SYNTHETIC_RAW', filePath: '/private/.env', domain: '127.0.0.1' }]), 86400000, 5000);
    const json = exportText(data, 'json'); assert.ok(!json.includes('SYNTHETIC_')); assert.ok(!json.includes('/private/')); assert.ok(!json.includes('127.0.0.1'));
    const formula = safeSnapshot(snapshot([{ ...v, kind: 'file', tool: '-formula', filePath: '=formula.md' }]), 86400000, 5000);
    assert.match(exportText(formula, 'csv'), /"'-formula"/); assert.match(exportText(formula, 'csv'), /"'=formula.md"/);
    const history = new LocalHistory(worker, undefined); try { assert.ok(Buffer.from(await history.exportSqlite(data)).subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))); } finally { await history.close(); }
});

test('malformed and symlinked databases are rejected without overwriting their contents', async () => fixture(async dir => {
    const path = join(dir, 'history.sqlite'); await writeFile(path, 'SYNTHETIC_INVALID_DATABASE');
    let history = new LocalHistory(worker, dir);
    try { await assert.rejects(history.configure(1, 1000), /Cannot read or write/); assert.equal(await readFile(path, 'utf8'), 'SYNTHETIC_INVALID_DATABASE'); } finally { await history.close(); }
    await rm(path); const target = join(dir, 'target'); await writeFile(target, 'SYNTHETIC_TARGET'); await symlink(target, path);
    history = new LocalHistory(worker, dir); try { await assert.rejects(history.configure(1, 1000), /Cannot read or write/); assert.equal(await readFile(target, 'utf8'), 'SYNTHETIC_TARGET'); } finally { await history.close(); }
}));

test('restoring bounded history cannot evict newer events received while the database opens', () => {
    const { ActivityStore } = require('../out/model'); const store = new ActivityStore(1, 30 * 86400000);
    const fresh = event(99); store.add([fresh]); store.restore([event(1, 86400000)]);
    assert.equal(store.snapshot()[0].id, fresh.id);
});

test('unsupported schemas remain intact, and explicit memory-only mode can discard an unreadable history', async () => fixture(async dir => {
    const init = require('sql.js'); const SQL = await init({ wasmBinary: await readFile(require.resolve('sql.js/dist/sql-wasm.wasm')) });
    const db = new SQL.Database(); db.run('PRAGMA user_version=2;'); const bytes = Buffer.from(db.export()); db.close();
    const path = join(dir, 'history.sqlite'); await writeFile(path, bytes); const history = new LocalHistory(worker, dir);
    try {
        await assert.rejects(history.configure(7, 1000), /unsupported schema/); assert.deepEqual(await readFile(path), bytes);
        await history.configure(0, 1000); await assert.rejects(readFile(path), { code: 'ENOENT' });
        await writeFile(path, 'SYNTHETIC_INVALID_DATABASE'); await history.configure(0, 1000); await assert.rejects(readFile(path), { code: 'ENOENT' });
    } finally { await history.close(); }
}));
test('failed atomic writes preserve the existing file and a retry saves the pending snapshot', async () => fixture(async dir => {
    const history = new LocalHistory(worker, dir); const path = join(dir, 'history.sqlite'); const target = join(dir, 'untouched');
    try {
        await history.configure(30, 1000); await history.save(snapshot([event(1, 29 * 86400000), event(2, 31 * 86400000)]));
        assert.equal((await history.configure(30, 1000)).events.length, 1); const previous = await readFile(path);
        await rm(path); await writeFile(target, 'SYNTHETIC_UNTOUCHED'); await symlink(target, path);
        const next = snapshot([event(3)]); await assert.rejects(history.save(next), /Cannot read or write/);
        assert.equal(await readFile(target, 'utf8'), 'SYNTHETIC_UNTOUCHED');
        await rm(path); await writeFile(path, previous); await history.save(next);
        assert.equal((await history.configure(30, 1000)).events[0].id, next.events[0].id);
    } finally { await history.close(); }
}));

test('full sensitive target paths survive SQLite restart and exports and opt-out removes them', async () => fixture(async dir => {
    let history = new LocalHistory(worker, dir);
    const raw = snapshot([
        { ...event(1), kind: 'file', fileCategory: 'other', filePath: '/synthetic/sibling/src/example.ts' },
        { ...event(2), kind: 'file', fileCategory: 'sensitive-pattern', filePath: '/synthetic/sibling/.env' },
    ]);
    const safe = safeSnapshot(raw, 86400000, 1000);
    assert.equal(safe.events[0].filePath, '/synthetic/sibling/src/example.ts');
    assert.equal(safe.events[1].filePath, '/synthetic/sibling/.env');
    try {
        await history.configure(7, 1000); await history.save(safe); await history.close();
        history = new LocalHistory(worker, dir); const restored = await history.configure(7, 1000);
        assert.equal(restored.events[0].filePath, '/synthetic/sibling/src/example.ts');
        assert.equal(restored.events[1].filePath, '/synthetic/sibling/.env');
        assert.equal(restored.events[1].fileCategory, 'sensitive-pattern');
        assert.ok(exportText(restored, 'json').includes('/synthetic/sibling/src/example.ts'));
        assert.ok(exportText(restored, 'csv').includes('/synthetic/sibling/src/example.ts'));
        const store = new (require('../out/model').ActivityStore)(); store.restore(restored.events); store.redactTargets({});
        await history.save(snapshot(store.snapshot()));
        const bytes = await readFile(join(dir, 'history.sqlite'));
        assert.ok(!bytes.includes(Buffer.from('/synthetic/sibling/src/example.ts')));
        assert.ok(!bytes.includes(Buffer.from('/synthetic/sibling/.env')));
    } finally { await history.close(); }
}));

test('an unverified stale lock never causes an existing database or lock to be removed', async () => fixture(async dir => {
    const history = new LocalHistory(worker, dir);
    try {
        await history.configure(7, 1000); await history.save(snapshot([event()])); await history.close();
        const path = join(dir, 'history.sqlite'); const before = await readFile(path);
        const lock = join(dir, '.history.lock'); await writeFile(lock, 'synthetic-unverified-owner');
        await assert.rejects(history.configure(7, 1000), /another window/); await history.close();
        assert.deepEqual(await readFile(path), before); assert.equal(await readFile(lock, 'utf8'), 'synthetic-unverified-owner');
        await rm(lock); assert.equal((await history.configure(7, 1000)).events.length, 1);
    } finally { await history.close(); }
}));

test('synthetic JSON, CSV and SQLite exports remain valid after history is cleared and reopened', async () => fixture(async dir => {
    const { writeExport } = require('../out/export-file');
    const source = join(dir, 'synthetic-source.json'); const sourceText = '{"fixture":"kept"}\n'; await writeFile(source, sourceText);
    const safe = safeSnapshot(snapshot([
        { ...event(1), arguments: 'SYNTHETIC_RAW_CONTENT', token: 'SYNTHETIC_SECRET' },
        { ...event(2), kind: 'model', model: 'synthetic-model', inputTokens: 100, outputTokens: 20 },
    ]), 86400000, 1000);
    const history = new LocalHistory(worker, join(dir, 'history'));
    try {
        await history.configure(7, 1000); await history.save(safe);
        const paths = new Map();
        for (const format of ['json', 'csv', 'sqlite']) {
            const path = join(dir, 'export.' + format);
            await writeExport(path, async () => format === 'sqlite' ? history.exportSqlite(safe) : exportText(safe, format));
            const bytes = await readFile(path); paths.set(path, bytes);
            assert.ok(!bytes.includes(Buffer.from('SYNTHETIC_RAW_CONTENT'))); assert.ok(!bytes.includes(Buffer.from('SYNTHETIC_SECRET')));
            if (format === 'json') assert.deepEqual(JSON.parse(bytes).events, safe.events);
            if (format === 'csv') {
                const rows = bytes.toString().trimEnd().split('\r\n'); assert.equal(rows.length, 3);
                assert.ok(rows[1].includes(event(1).id)); assert.ok(rows[2].includes('"synthetic-model"'));
            }
            if (format === 'sqlite') {
                const SQL = await require('sql.js')({ wasmBinary: await readFile(resolve(__dirname, '../dist/sqlite.wasm')) });
                const exported = new SQL.Database(bytes);
                try { assert.deepEqual(exported.exec('SELECT id FROM events ORDER BY id')[0].values.flat(), safe.events.map(event => event.id)); }
                finally { exported.close(); }
            }
        }
        await history.save(snapshot([])); await history.close();
        assert.equal((await history.configure(7, 1000)).events.length, 0);
        assert.equal(await readFile(source, 'utf8'), sourceText);
        for (const [path, bytes] of paths) assert.deepEqual(await readFile(path), bytes, 'Clear keeps existing exports.');
    } finally { await history.close(); }
}));
