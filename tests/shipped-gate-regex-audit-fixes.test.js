'use strict';

// Regex gaps in shipped gates found by a SubQ Savant pass over config/gates (2026-12-02) and checked by hand:
// - db-drop-table-production let `DROP TABLE latest_orders` through ("test" inside "latest") and ignored lowercase SQL.
// - deploy-force-push-main missed the short `-f` form.
// - mcp-sql-execute-warn missed uppercase DDL and fired on words like "dropdown".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const GATES_DIR = path.join(__dirname, '..', 'config', 'gates');

function gateRegex(id) {
  for (const file of fs.readdirSync(GATES_DIR).filter((f) => f.endsWith('.json'))) {
    const doc = JSON.parse(fs.readFileSync(path.join(GATES_DIR, file), 'utf8'));
    const gate = (doc.gates || []).find((g) => g.id === id);
    if (gate) {
      // Same inline-flag handling as compileGatePattern in scripts/gates-engine.js.
      const inline = /^\(\?([ims]+)\)/.exec(gate.pattern);
      return inline ? new RegExp(gate.pattern.slice(inline[0].length), inline[1]) : new RegExp(gate.pattern);
    }
  }
  throw new Error(`gate ${id} not found`);
}

function check(id, cases) {
  const re = gateRegex(id);
  for (const [input, expected] of cases) assert.equal(re.test(input), expected, `${id}: ${JSON.stringify(input)}`);
}

test('db-drop-table-production blocks real tables, any case, and still allows test/tmp/staging tables', () => {
  check('db-drop-table-production', [
    ['DROP TABLE latest_orders;', true],
    ['drop table users', true],
    ['DROP TABLE temperature_log', true],
    ['DROP TABLE users_test;', false],
    ['DROP TABLE IF EXISTS tmp_import', false],
    ['DROP TABLE staging.orders', false],
    ['DROP TABLE test', false],
  ]);
});

test('deploy-force-push-main catches -f as well as --force, and not other branches or --force-with-lease', () => {
  check('deploy-force-push-main', [
    ['git push -f origin main', true],
    ['git push origin main -f', true],
    ['git push -uf origin master', true],
    ['git push -f origin HEAD:main', true],
    ['git push --force origin main', true],
    ['git push -f origin feature/x', false],
    ['git push -f origin feature/main-fix', false],
    ['git push --force-with-lease origin main', false],
    ['git push origin main && rm -f x', false],
    ['git push --follow-tags origin main', false],
  ]);
});

test('mcp-sql-execute-warn matches DDL in any case but not words that merely contain it', () => {
  check('mcp-sql-execute-warn', [
    ['DROP TABLE users', true],
    ['alter table x add c int', true],
    ['GRANT ALL ON db TO bob', true],
    ['select dropdown_value from t', false],
    ['select * from altered_rows', false],
  ]);
});
