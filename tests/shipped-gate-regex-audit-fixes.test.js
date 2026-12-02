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

// Second audit chunk (default.json), each checked by hand against the old regex:
// `git push --all` / `--mirror` push main too; `git checkout -- package-lock.json` has no ref; force flags can come
// after the refspec; `git -C dir push` evaded local-only; `git clean -d -f` splits the force flag.
test('protected-branch-push also blocks --all and --mirror, which push main', () => {
  check('protected-branch-push', [
    ['git push --all', true],
    ['git push --mirror origin', true],
    ['git push origin main', true],
    ['git push origin feature/x', false],
    ['git push --all-ish origin feature/x', false],
  ]);
});

test('package-lock-reset catches the ref-less checkout form', () => {
  check('package-lock-reset', [
    ['git checkout -- package-lock.json', true],
    ['git checkout HEAD -- package-lock.json', true],
    ['git checkout -- src/index.js', false],
  ]);
});

test('force-push catches force flags anywhere in the push, and leaves ordinary flags alone', () => {
  check('force-push', [
    ['git push --force origin feature', true],
    ['git push origin feature --force', true],
    ['git push origin feature -f', true],
    ['git push -uf origin feature', true],
    ['git push --force-with-lease origin feature', true],
    ['git push -u origin feature', false],
    ['git push --follow-tags origin feature', false],
    ['git push origin feature && rm -f x', false],
  ]);
});

test('local-only-git-writes sees through git -C <dir>', () => {
  check('local-only-git-writes', [
    ['git -C /repo push', true],
    ['git -C /repo -c x=y commit -m m', true],
    ['git push', true],
    ['git -C /repo status', false],
  ]);
});

test('git-clean-force catches a force flag given separately', () => {
  check('git-clean-force', [
    ['git clean -d -f', true],
    ['git clean -fd', true],
    ['git clean -x --force', true],
    ['git clean -n', false],
    ['git clean -d -n', false],
  ]);
});
