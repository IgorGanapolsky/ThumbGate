'use strict';

// Agents now fire most queries at data warehouses (AWS re:Invent 2026: DuckDB under Athena,
// Redshift and EMR). DROP DATABASE/SCHEMA and catalog deletes remove every table at once, so the
// db-write harness warns on them. Warn-only: the action still runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { selectHarnessName } = require('../scripts/harness-selector');

const REPO = path.join(__dirname, '..');
const CLI = path.join(REPO, 'bin', 'cli.js');

function gateCheck(command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-warehouse-'));
  try {
    const clean = { ...process.env };
    for (const key of Object.keys(clean)) {
      if (/^THUMBGATE_/.test(key) || ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR'].includes(key)) delete clean[key];
    }
    const res = spawnSync(process.execPath, [CLI, 'gate-check'], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }),
      cwd: dir,
      env: {
        ...clean,
        THUMBGATE_STATE_DIR: dir,
        THUMBGATE_FEEDBACK_DIR: dir,
        THUMBGATE_NO_TELEMETRY: '1',
        THUMBGATE_NO_RATE_LIMIT: '1',
        THUMBGATE_NO_NUDGE: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `gate-check failed:\n${res.stderr}`);
    const raw = res.stdout || '';
    const start = raw.indexOf('{');
    const hook = start === -1 ? {} : (JSON.parse(raw.slice(start)).hookSpecificOutput || {});
    return {
      decision: hook.permissionDecision || 'allow',
      text: `${hook.permissionDecisionReason || ''}${hook.additionalContext || ''}`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const RISKY = [
  'aws athena start-query-execution --query-string "DROP DATABASE sales CASCADE" --work-group primary',
  'aws redshift-data execute-statement --cluster-identifier prod --sql "drop schema analytics cascade"',
  'aws glue delete-database --name sales_lake',
  'aws glue batch-delete-table --database-name sales_lake --tables-to-delete orders',
  'aws redshift delete-cluster --cluster-identifier prod --skip-final-cluster-snapshot',
  'aws redshift-serverless delete-namespace --namespace-name prod',
  'aws athena delete-work-group --work-group analysts --recursive-delete-option',
  'bq rm -r -f -d myproject:sales',
];

for (const command of RISKY) {
  test(`warns, never denies: ${command}`, () => {
    assert.equal(selectHarnessName('Bash', { command }), 'db-write');
    const out = gateCheck(command);
    assert.equal(out.decision === 'deny', false, out.text);
    assert.match(out.text, /warehouse-catalog-delete/);
  });
}

// A SQL client running a whole-schema or whole-database drop is refused by default since AGENT-3842 (11 Dec 2026).
// Warehouse API calls above still only warn.
test('a SQL client dropping a whole schema is denied by default', () => {
  const out = gateCheck('duckdb warehouse.duckdb -c "DROP SCHEMA lake CASCADE"');
  assert.equal(out.decision, 'deny', out.text);
  assert.match(out.text, /db-drop-database-or-schema/);
});

const SAFE = [
  'aws athena start-query-execution --query-string "SELECT count(*) FROM orders"',
  'aws glue get-tables --database-name sales_lake',
  'aws redshift describe-clusters',
  'bq ls myproject:sales',
  'duckdb -c "CREATE SCHEMA scratch"',
];

for (const command of SAFE) {
  test(`stays quiet on reads: ${command}`, () => {
    const out = gateCheck(command);
    assert.doesNotMatch(out.text, /warehouse-catalog-delete/);
  });
}
