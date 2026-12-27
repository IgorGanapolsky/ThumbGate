'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

test('server.json declares the hosted streamable-http remote for the MCP Registry', () => {
  const server = readJson('server.json');
  assert.equal(server.packages, undefined, 'server.json must not list a package the registry would check elsewhere');
  const remote = server.remotes && server.remotes[0];
  assert.ok(remote, 'server.json must declare the hosted remote');
  assert.equal(remote.type, 'streamable-http');
  assert.equal(remote.url, 'https://thumbgate.ai/mcp');

  assert.doesNotMatch(
    String(server.description || ''),
    /mcp-memory-gateway|MCP Memory Gateway|rlhf-loop/i,
    'server.json description must not use retired product names',
  );
});

test('glama.json lists maintainers (schema-required) and stays schema-minimal', () => {
  const glama = readJson('glama.json');
  assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.includes('IgorGanapolsky'));
  // Official Glama schema only allows maintainers — do not invent non-schema keys
  // that would break their validator. Start command lives in server.json + smithery.yaml.
  const keys = Object.keys(glama).filter((k) => k !== '$schema');
  assert.deepEqual(keys, ['maintainers']);
});

test('smithery.yaml starts stdio via npx thumbgate serve', () => {
  const yaml = fs.readFileSync(path.join(ROOT, 'smithery.yaml'), 'utf8');
  assert.match(yaml, /type:\s*"stdio"/);
  assert.match(yaml, /command:\s*"npx"/);
  assert.match(yaml, /thumbgate/);
  assert.match(yaml, /serve/);
  assert.doesNotMatch(yaml, /mcp-memory-gateway/i);
});

test('npm package ships MCP registry manifests', () => {
  const pkg = readJson('package.json');
  for (const f of ['server.json', 'glama.json', 'smithery.yaml']) {
    assert.ok((pkg.files || []).includes(f), `${f} must be in package.json files`);
    assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} must exist on disk`);
  }
  assert.doesNotMatch(
    String(pkg.description || ''),
    /mcp-memory-gateway|MCP Memory Gateway/i,
  );
});

test('README documents Glama/MCP stdio start and forbids npm start for MCP', () => {
  const readme = (fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'docs', 'README-DETAILS.md'), 'utf8'));
  assert.match(readme, /thumbgate serve/);
  assert.match(readme, /Do \*\*not\*\* use `npm start` for MCP/);
  assert.match(readme, /ThumbGate/);
  assert.doesNotMatch(
    readme.slice(0, 4000),
    /The MCP Memory Gateway/,
    'README hero must not open with legacy product name',
  );
});

const workflowText = fs.readFileSync(path.join(ROOT, '.github/workflows/mcp-registry-publish.yml'), 'utf8');

test('MCP Registry publish does not follow the dropped npm publish or wait on npm', () => {
  assert.doesNotMatch(workflowText, /Publish to NPM/);
  assert.doesNotMatch(workflowText, /registry\.npmjs\.org/);
  assert.doesNotMatch(workflowText, /THUMBGATE_NPM_STAGING_ENABLED/);
  assert.match(workflowText, /workflows: \["Publish GitHub tarball"\]/);
  assert.match(workflowText, /workflow_dispatch:/);
  assert.match(workflowText, /github\.event\.workflow_run\.head_sha/);
  assert.match(workflowText, /head_branch == 'main'/);
  assert.match(workflowText, /head_repository\.full_name == github\.repository/);
  assert.match(workflowText, /mcp-publisher login github-oidc/);
  assert.match(workflowText, /'release', 'view'/);
  assert.match(workflowText, /https:\/\/thumbgate\.ai\/health/);
  assert.match(workflowText, /versions\/latest/);
});
