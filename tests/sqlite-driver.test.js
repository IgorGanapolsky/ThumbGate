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
