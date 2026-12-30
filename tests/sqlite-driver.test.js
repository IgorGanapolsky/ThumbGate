#!/usr/bin/env node
'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveDriver, NodeSqliteDatabase } = require('../scripts/sqlite-driver');

let hasNodeSqlite = true;
try { require('node:sqlite'); } catch { hasNodeSqlite = false; }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-driver-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('sqlite-driver', () => {
  const needsNode = { skip: !hasNodeSqlite && 'node:sqlite needs Node 22.13+' };
  it('opens with node:sqlite when asked and supports the better-sqlite3 methods ThumbGate uses', needsNode, () => {
    const driver = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' });
    assert.equal(driver.name, 'node:sqlite');
    const file = path.join(tmp, 'a.sqlite');
    const db = driver.open(file);
    assert.ok(db instanceof NodeSqliteDatabase);
    assert.equal(db.pragma('journal_mode = WAL')[0].journal_mode, 'wal');
    assert.equal(db.pragma('foreign_keys = ON').length, 0);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)');
    db.exec('CREATE VIRTUAL TABLE f USING fts5(body)');
    const insert = db.prepare('INSERT INTO t (body) VALUES (?)');
    const res = insert.run('never force push');
    assert.equal(Number(res.lastInsertRowid), 1);
    assert.equal(res.changes, 1);
    db.prepare('INSERT INTO f (body) VALUES (?)').run('never force push');
    assert.equal(db.prepare('SELECT count(*) AS c FROM f WHERE f MATCH ?').get('force').c, 1);
    assert.deepEqual(db.prepare('SELECT body FROM t').all(), [{ body: 'never force push' }]);
    assert.ok(db.pragma('table_info(t)').some((c) => c.name === 'body'));
    db.close();
  });

  it('transaction commits on success and rolls back on throw', needsNode, () => {
    const db = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' }).open(path.join(tmp, 'b.sqlite'));
    db.exec('CREATE TABLE t (n INTEGER)');
    const add = db.transaction((n, fail) => {
      db.prepare('INSERT INTO t VALUES (?)').run(n);
      if (fail) throw new Error('boom');
      return n;
    });
    assert.equal(add(1), 1);
    assert.throws(() => add(2, true), /boom/);
    assert.deepEqual(db.prepare('SELECT n FROM t').all(), [{ n: 1 }]);
    // nested use inside another transaction joins it
    const outer = db.transaction(() => { add(3); return 'ok'; });
    assert.equal(outer(), 'ok');
    assert.equal(db.prepare('SELECT count(*) AS c FROM t').get().c, 2);
    db.close();
  });

  it('a caught failure in a nested transaction rolls back only the inner writes', needsNode, () => {
    const db = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' }).open(path.join(tmp, 'd.sqlite'));
    db.exec('CREATE TABLE t (n INTEGER)');
    const inner = db.transaction(() => { db.prepare('INSERT INTO t VALUES (2)').run(); throw new Error('inner'); });
    const outer = db.transaction(() => {
      db.prepare('INSERT INTO t VALUES (1)').run();
      try { inner(); } catch { /* caught on purpose */ }
    });
    outer();
    assert.deepEqual(db.prepare('SELECT n FROM t').all(), [{ n: 1 }]);
    assert.throws(() => db.transaction(async () => {})(), /cannot return a promise/);
    assert.equal(db.prepare('SELECT count(*) AS c FROM t').get().c, 1);
    db.close();
  });

  it('reads a database file written by the other driver', needsNode, (t) => {
    let Better;
    try { Better = require('better-sqlite3'); new Better(':memory:').close(); } catch { return t.skip('better-sqlite3 not loadable'); }
    const file = path.join(tmp, 'c.sqlite');
    const writer = new Better(file);
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE lessons (id INTEGER PRIMARY KEY, body TEXT)');
    writer.prepare('INSERT INTO lessons (body) VALUES (?)').run('written by better-sqlite3');
    writer.close();
    const db = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' }).open(file);
    assert.equal(db.prepare('SELECT body FROM lessons').get().body, 'written by better-sqlite3');
    db.prepare('INSERT INTO lessons (body) VALUES (?)').run('written by node:sqlite');
    db.close();
    const back = new Better(file, { readonly: true });
    assert.equal(back.prepare('SELECT count(*) AS c FROM lessons').get().c, 2);
    back.close();
  });

  it('rejects multi-statement SQL, flags readers and read-only statements, and honors fileMustExist', needsNode, () => {
    const driver = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' });
    const db = driver.open(path.join(tmp, 'stmt-flags.sqlite'));
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)');
    assert.throws(() => db.prepare('INSERT INTO t (body) VALUES (1); DELETE FROM t'), /more than one statement/);
    assert.equal(db.prepare('SELECT 1; -- trailing comment').reader, true);
    const select = db.prepare('SELECT body FROM t');
    assert.equal(select.reader, true);
    assert.equal(select.readonly, true);
    const insert = db.prepare('INSERT INTO t (body) VALUES (?)');
    assert.equal(insert.reader, false);
    assert.equal(insert.readonly, false);
    db.close();
    assert.throws(() => driver.open(path.join(tmp, 'missing.sqlite'), { fileMustExist: true }), /unable to open database file/);
  });

  it('classifies read-only SQL by tokens, ignoring comments and quoted text', needsNode, () => {
    const db = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' }).open(':memory:');
    const cte = db.prepare("WITH sample AS (SELECT 'delete' AS command) SELECT * FROM sample");
    assert.equal(cte.readonly, true);
    assert.equal(cte.reader, true);
    assert.equal(db.prepare('/* note */ SELECT 1').readonly, true);
    db.exec('CREATE TABLE t (n INTEGER)');
    assert.equal(db.prepare('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x').readonly, false);
    db.close();
  });

  it('treats the replace() function as read-only but the REPLACE keyword as a write', needsNode, () => {
    const db = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' }).open(':memory:');
    assert.equal(db.prepare("WITH x AS (SELECT replace('abc', 'a', 'b') AS v) SELECT v FROM x").readonly, true);
    db.exec('CREATE TABLE t (n INTEGER PRIMARY KEY)');
    assert.equal(db.prepare('WITH x AS (SELECT 1 AS n) REPLACE INTO t SELECT n FROM x').readonly, false);
    db.close();
  });

  it('still opens and queries on Node 22.13-22.15 (no statement.columns), failing only when column names are asked for', needsNode, () => {
    const { DatabaseSync } = require('node:sqlite');
    class Old extends DatabaseSync {
      prepare(sql) {
        const stmt = super.prepare(sql);
        return new Proxy(stmt, { get: (t, k) => (k === 'columns' ? undefined : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
      }
    }
    const db = new NodeSqliteDatabase(Old, ':memory:');
    db.exec('CREATE TABLE t (n INTEGER)');
    assert.equal(db.prepare('SELECT 1').reader, true);
    assert.equal(db.prepare('INSERT INTO t VALUES (1) RETURNING n').reader, true);
    assert.equal(db.prepare('INSERT INTO t VALUES (2)').reader, false);
    db.prepare('INSERT INTO t VALUES (?)').run(1);
    db.prepare('INSERT INTO t VALUES (?)').run(2);
    assert.deepEqual(db.prepare('SELECT n FROM t ORDER BY n').all(), [{ n: 1 }, { n: 2 }]);
    assert.throws(() => db.prepare('SELECT 1').columns(), /22\.16/);
    db.close();
  });

  it('treats EXPLAIN and read-form PRAGMA as read-only, assignment PRAGMA as a write', needsNode, () => {
    const db = resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'node' }).open(':memory:');
    db.exec('CREATE TABLE t (n INTEGER)');
    assert.equal(db.prepare('EXPLAIN QUERY PLAN SELECT * FROM t').readonly, true);
    assert.equal(db.prepare('PRAGMA table_info(t)').readonly, true);
    assert.equal(db.prepare('PRAGMA journal_mode').readonly, true);
    assert.equal(db.prepare('PRAGMA user_version = 3').readonly, false);
    db.close();
  });

  it('exports a Database function that opens like new better-sqlite3(file)', needsNode, () => {
    const prev = process.env.THUMBGATE_SQLITE_DRIVER;
    process.env.THUMBGATE_SQLITE_DRIVER = 'node';
    try {
      const { Database } = require('../scripts/sqlite-driver');
      const db = Database(path.join(tmp, 'export.sqlite'));
      assert.ok(db instanceof NodeSqliteDatabase);
      db.close();
    } finally {
      if (prev === undefined) delete process.env.THUMBGATE_SQLITE_DRIVER; else process.env.THUMBGATE_SQLITE_DRIVER = prev;
    }
  });

  it('forcing better-sqlite3 either opens it or fails with a clear message', () => {
    let loads = true;
    try { const B = require('better-sqlite3'); new B(':memory:').close(); } catch { loads = false; }
    if (loads) {
      assert.equal(resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'better-sqlite3' }).name, 'better-sqlite3');
    } else {
      assert.throws(() => resolveDriver({ THUMBGATE_SQLITE_DRIVER: 'better-sqlite3' }), /cannot be loaded/);
    }
  });
});
