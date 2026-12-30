'use strict';

// node:sqlite returns null-prototype rows; better-sqlite3 returns plain objects.
function plain(row) { return row && Object.getPrototypeOf(row) === null ? { ...row } : row; }

/**
 * One way to open a SQLite database, without requiring a native add-on.
 *
 * ThumbGate used `better-sqlite3` everywhere. It is a native module, so an install that does not run the npm
 * registry (the plugin, a bundled tarball) arrives without its binary. Node 22.13+ ships `node:sqlite`, which
 * reads and writes the same database files (checked on a copy of a real 1,073-lesson database: identical row
 * counts, integrity ok, WAL, FTS5).
 *
 * Order: `better-sqlite3` when it loads (nothing changes for current installs), otherwise `node:sqlite`.
 * Force one with THUMBGATE_SQLITE_DRIVER=better-sqlite3 or THUMBGATE_SQLITE_DRIVER=node. The object returned by
 * the node:sqlite path has the better-sqlite3 methods this code base uses: prepare, exec, pragma, transaction, close.
 */

function loadBetterSqlite3() {
  try {
    const Database = require('better-sqlite3');
    // A missing binary throws on first open, not on require, so open an in-memory database to find out.
    new Database(':memory:').close();
    return Database;
  } catch {
    return null;
  }
}

function loadNodeSqlite() {
  try {
    // Node prints an ExperimentalWarning on first require. Hooks read stderr, so keep it out of there.
    const original = process.emitWarning;
    process.emitWarning = function (warning, ...rest) {
      const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
      if (type === 'ExperimentalWarning' && /sqlite/i.test(String(warning && warning.message ? warning.message : warning))) return;
      return original.call(process, warning, ...rest);
    };
    try {
      return require('node:sqlite').DatabaseSync;
    } finally {
      process.emitWarning = original;
    }
  } catch {
    return null;
  }
}

/** The SQL with comments and quoted text removed and whitespace trimmed, for keyword checks. */
const SQL_COMMENTS = /--[^\n]*|\/\*[\s\S]*?\*\//g;
function stripSqlText(sql) {
  return String(sql)
    .replace(SQL_COMMENTS, ' ')
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, "''")
    .trim();
}

class NodeSqliteDatabase {
  constructor(DatabaseSync, file, options = {}) {
    this._inTransaction = false;
    this._savepointSeq = 0;
    if (options.fileMustExist && file !== ':memory:' && !require('node:fs').existsSync(file)) {
      throw new Error('unable to open database file');
    }
    this._db = new DatabaseSync(file, { readOnly: Boolean(options.readonly) });
    this.name = file;
    this.open = true;
  }

  prepare(sql) {
    const stmt = this._db.prepare(sql);
    // better-sqlite3 rejects a string holding several statements; node:sqlite silently runs only the first.
    if (typeof stmt.sourceSQL === 'string') {
      const rest = String(sql).trim().slice(stmt.sourceSQL.trim().length).replace(SQL_COMMENTS, '');
      if (rest.replace(/[;\s]/g, '') !== '') throw new RangeError('The supplied SQL string contains more than one statement');
    }
    // statement.columns() (result column names) exists from Node 22.16. Older runtimes still open and query databases;
    // only callers that need column names (`thumbgate log query`) get a clear error.
    const hasColumns = typeof stmt.columns === 'function';
    const columns = () => {
      if (!hasColumns) throw new Error('Result column names need Node.js 22.16 or newer, or the better-sqlite3 module.');
      return stmt.columns().map(plain);
    };
    // better-sqlite3's `reader` / `readonly`: node:sqlite does not expose them, so derive them from the SQL tokens
    // with comments and quoted text removed (a word like 'delete' inside a string must not count). The SQL function
    // replace(...) is not a write; only the REPLACE keyword is.
    const tokens = stripSqlText(sql);
    const writes = /\b(insert|update|delete)\b|\breplace\b(?!\s*\()/i;
    const readonly = /^(select|values|explain)\b/i.test(tokens)
      || (/^with\b/i.test(tokens) && !writes.test(tokens))
      || (/^pragma\b/i.test(tokens) && !tokens.includes('=')); // PRAGMA name / name(arg) reads; PRAGMA name = value sets
    const reader = hasColumns ? undefined : readonly || /^(pragma|explain)\b/i.test(tokens) || /\breturning\b/i.test(tokens);
    return {
      columns,
      get reader() { return reader === undefined ? stmt.columns().length > 0 : reader; },
      readonly,
      run: (...args) => stmt.run(...args),
      get: (...args) => plain(stmt.get(...args)),
      all: (...args) => stmt.all(...args).map(plain),
      iterate: function* iterate(...args) { for (const row of stmt.iterate(...args)) yield plain(row); },
    };
  }

  exec(sql) {
    this._db.exec(sql);
    return this;
  }

  // better-sqlite3: db.pragma('journal_mode = WAL') or db.pragma('table_info(t)'); returns rows.
  pragma(text, options = {}) {
    const rows = this._db.prepare(`PRAGMA ${text}`).all();
    if (options.simple) {
      const first = rows[0];
      return first ? Object.values(first)[0] : undefined;
    }
    return rows;
  }

  // better-sqlite3: db.transaction(fn) returns a function that runs fn inside BEGIN/COMMIT, rolling back on throw.
  transaction(fn) {
    const run = (mode) => (...args) => {
      // Tracked here rather than read from the database handle.
      if (this._inTransaction) {
        // Nested call: use a savepoint so a caught inner failure undoes only the inner writes (as better-sqlite3 does).
        const name = `tg_sp_${++this._savepointSeq}`;
        this._db.exec(`SAVEPOINT ${name}`);
        try {
          const inner = fn.apply(this, args);
          if (inner && typeof inner.then === 'function') throw new TypeError('Transaction function cannot return a promise');
          this._db.exec(`RELEASE ${name}`);
          return inner;
        } catch (err) {
          this._db.exec(`ROLLBACK TO ${name}`);
          this._db.exec(`RELEASE ${name}`);
          throw err;
        }
      }
      this._db.exec(mode);
      this._inTransaction = true;
      try {
        const result = fn.apply(this, args);
        if (result && typeof result.then === 'function') throw new TypeError('Transaction function cannot return a promise');
        this._db.exec('COMMIT');
        return result;
      } catch (err) {
        try { this._db.exec('ROLLBACK'); } catch { /* already ended */ }
        throw err;
      } finally {
        this._inTransaction = false;
      }
    };
    const wrapped = run('BEGIN');
    wrapped.deferred = wrapped;
    wrapped.immediate = run('BEGIN IMMEDIATE');
    wrapped.exclusive = run('BEGIN EXCLUSIVE');
    return wrapped;
  }

  close() {
    this._db.close();
    this.open = false;
  }
}

/** @returns {{ name: 'better-sqlite3' | 'node:sqlite', open: (file: string, options?: { readonly?: boolean }) => object }} */
function resolveDriver(env = process.env) {
  const want = String(env.THUMBGATE_SQLITE_DRIVER || '').toLowerCase();
  if (want !== 'node') {
    const Better = loadBetterSqlite3();
    if (Better) return { name: 'better-sqlite3', open: (file, options) => new Better(file, options) };
    if (want === 'better-sqlite3') throw new Error('THUMBGATE_SQLITE_DRIVER=better-sqlite3 but better-sqlite3 cannot be loaded');
  }
  const DatabaseSync = loadNodeSqlite();
  if (DatabaseSync) return { name: 'node:sqlite', open: (file, options) => new NodeSqliteDatabase(DatabaseSync, file, options) };
  throw new Error(
    'No SQLite driver is available. ThumbGate needs Node.js 22.13 or newer (built-in node:sqlite), ' +
    'or the better-sqlite3 module with its native binary.'
  );
}

function openDatabase(file, options = {}, env = process.env) {
  return resolveDriver(env).open(file, options);
}

/** Drop-in for `new (require('better-sqlite3'))(file, options)`. */
function Database(file, options) {
  return openDatabase(file, options);
}

module.exports = { Database, openDatabase, resolveDriver, NodeSqliteDatabase };
