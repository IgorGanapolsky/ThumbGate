'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'publish-npm.yml');
const FLOOR_CLI = path.join(ROOT, 'scripts', 'npm-oidc-cli-floor.js');
const FLOOR_SRC = fs.readFileSync(FLOOR_CLI, 'utf8');
const {
  meetsNpmOidcCliFloor,
  parseNpmVersion,
  evaluateNpmOidcCliFloor,
  ERROR_PREFIX,
} = require('../scripts/npm-oidc-cli-floor');

function loadWorkflow() {
  return fs.readFileSync(WORKFLOW, 'utf8');
}

test('publish workflow filename stays publish-npm.yml (Trusted Publisher field)', () => {
  assert.equal(path.basename(WORKFLOW), 'publish-npm.yml');
});

test('only stage has OIDC, and no privileged job installs dependencies', () => {
  const workflow = loadWorkflow();
  const { jobs, permissions, on } = require('js-yaml').load(workflow);
  assert.deepEqual(permissions, { contents: 'read', actions: 'read' });
  assert(!on.release);
  assert.deepEqual(jobs.stage.permissions, { contents: 'read', 'id-token': 'write' });
  assert.deepEqual(jobs.stage.needs, ['build', 'reserve']);
  assert.deepEqual(jobs.release.permissions, { actions: 'read', contents: 'write' });
  assert.equal(jobs.release.needs, 'build');
  assert.match(jobs.release.if, /operation == 'verify'/);
  assert.match(jobs.reserve.if, /THUMBGATE_NPM_STAGING_ENABLED == 'true'/);
  for (const job of [jobs.reserve, jobs.stage, jobs.release]) {
    assert.doesNotMatch(JSON.stringify(job), /npm (?:ci|install)/);
  }
  assert.doesNotMatch(workflow, /token_fallback|NPM_TOKEN|npm publish --|npm stage approve/);
  assert.equal(workflow.match(/id-token: write/g).length, 1);
});

test('release job disables package-manager cache and requires npm >= 11.15.0', () => {
  const workflow = loadWorkflow();
  assert.match(workflow, /package-manager-cache:\s*false/);
  assert.doesNotMatch(workflow, /cache:\s*'npm'/);
  assert.match(FLOOR_SRC, /trusted publishing needs npm >= 11\.15\.0/);
  assert.match(workflow, /node scripts\/npm-oidc-cli-floor\.js --version=/);
  assert.doesNotMatch(
    workflow,
    /maj === 11 && min >= 5/,
    'must not accept npm 11.5.0 via major.minor-only compare',
  );
  assert.doesNotMatch(
    FLOOR_SRC,
    /execFileSync\(\s*['"]npm['"]/,
    'helper must not spawn npm from PATH (Sonar S4036)',
  );
});

test('OIDC npm CLI floor rejects 11.5.0 and accepts 11.15.0+', () => {
  assert.equal(meetsNpmOidcCliFloor('11.5.0'), false);
  assert.equal(meetsNpmOidcCliFloor('11.15.0'), true);
  assert.equal(meetsNpmOidcCliFloor('11.14.9'), false);
  assert.equal(meetsNpmOidcCliFloor('12.0.0'), true);
  assert.equal(meetsNpmOidcCliFloor('11.4.2'), false);
  assert.equal(meetsNpmOidcCliFloor('10.9.2'), false);
  assert.equal(meetsNpmOidcCliFloor('11.5'), false);
  assert.equal(meetsNpmOidcCliFloor('11.15.0-rc.0'), false);
  assert.equal(meetsNpmOidcCliFloor('11.15.0-beta'), false);
  assert.equal(meetsNpmOidcCliFloor('12.0.0-rc.1'), false);
  assert.equal(meetsNpmOidcCliFloor('11.15.0+build.1'), true);
  assert.equal(meetsNpmOidcCliFloor('not-a-version'), false);
  assert.equal(parseNpmVersion('11.5.0').patch, 0);
  assert.equal(evaluateNpmOidcCliFloor('11.5.0').ok, false);
  assert.match(evaluateNpmOidcCliFloor('11.5.0').message, new RegExp(ERROR_PREFIX));
});

test('OIDC npm CLI floor helper exits 2 for 11.5.0', () => {
  const fail = spawnSync(process.execPath, [FLOOR_CLI, '--version=11.5.0'], {
    encoding: 'utf8',
  });
  assert.equal(fail.status, 2);
  assert.match(fail.stderr, /trusted publishing needs npm >= 11\.15\.0, got 11\.5\.0/);

  const pass = spawnSync(process.execPath, [FLOOR_CLI, '--version=11.15.0'], {
    encoding: 'utf8',
  });
  assert.equal(pass.status, 0);
  assert.match(pass.stdout, /meets OIDC floor 11\.15\.0/);

  const pre = spawnSync(process.execPath, [FLOOR_CLI, '--version=11.15.0-rc.0'], {
    encoding: 'utf8',
  });
  assert.equal(pre.status, 2);
  assert.match(pre.stderr, /got 11\.15\.0-rc\.0/);

  const missing = spawnSync(process.execPath, [FLOOR_CLI], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /missing --version/);
});
