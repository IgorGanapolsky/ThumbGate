'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/mcp-registry-publish.yml'), 'utf8');
const server = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'));

test('MCP Registry publish does not follow the dropped npm publish or wait on npm', () => {
  assert.doesNotMatch(workflow, /Publish to NPM/);
  assert.doesNotMatch(workflow, /registry\.npmjs\.org/);
  assert.doesNotMatch(workflow, /THUMBGATE_NPM_STAGING_ENABLED/);
  assert.match(workflow, /workflows: \["Publish GitHub tarball"\]/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /github\.event\.workflow_run\.head_sha/);
  assert.match(workflow, /head_branch == 'main'/);
  assert.match(workflow, /head_repository\.full_name == github\.repository/);
  assert.match(workflow, /mcp-publisher login github-oidc/);
  assert.match(workflow, /'release', 'view'/);
  assert.match(workflow, /https:\/\/thumbgate\.ai\/health/);
  assert.match(workflow, /versions\/latest/);
});

test('server.json publishes the hosted remote, not a package', () => {
  assert.equal(server.name, 'io.github.IgorGanapolsky/thumbgate');
  assert.equal(server.packages, undefined);
  assert.deepEqual(server.remotes, [{ type: 'streamable-http', url: 'https://thumbgate.ai/mcp' }]);
});
