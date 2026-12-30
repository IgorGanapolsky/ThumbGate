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
  assert.ok(Array.isArray(server.remotes) && server.remotes.length === 1, 'server.json must declare exactly one hosted remote');
  const remote = server.remotes[0];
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
  // that would break their validator. Hosted remote lives in server.json; stdio start lives in smithery.yaml.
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

test('MCP Registry publish follows Deploy to Railway with pinned publisher checksum and split OIDC permissions', () => {
  assert.doesNotMatch(workflowText, /Publish to NPM/);
  assert.doesNotMatch(workflowText, /registry\.npmjs\.org/);
  assert.doesNotMatch(workflowText, /THUMBGATE_NPM_STAGING_ENABLED/);
  assert.match(workflowText, /workflows: \["Deploy to Railway"\]/);
  assert.match(workflowText, /workflow_dispatch:/);
  assert.match(workflowText, /^permissions: \{\}/m);
  assert.match(workflowText, /^concurrency:\n  group: mcp-registry-publish\n  cancel-in-progress: false/m);
  assert.match(workflowText, /github\.event\.workflow_run\.head_sha/);
  const ifMatch = workflowText.match(/^\s*if:\s*>-\n((?:\s{6,}.*\n)+)/m);
  assert.ok(ifMatch, 'ready job must define a folded if: guard');
  const guard = ifMatch[1].replace(/\s+/g, ' ').trim();
  assert.equal(
    guard,
    "(github.event_name == 'workflow_dispatch' && github.repository == 'IgorGanapolsky/ThumbGate' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_run' && github.repository == 'IgorGanapolsky/ThumbGate' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_repository.full_name == 'IgorGanapolsky/ThumbGate' && github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.path == '.github/workflows/deploy-railway.yml' && (github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch'))",
    'ready job if: guard must enforce exact && conjunctions and event allowlist for own-main Deploy to Railway',
  );
  const readyIdx = workflowText.indexOf('\n  ready:\n');
  const publishIdx = workflowText.indexOf('\n  publish:\n');
  assert.ok(readyIdx > 0 && publishIdx > readyIdx, 'workflow must define ready before publish');
  const readyBlock = workflowText.slice(readyIdx, publishIdx);
  const publishBlock = workflowText.slice(publishIdx);
  assert.match(readyBlock, /contents: read/);
  assert.doesNotMatch(readyBlock, /id-token:/, 'ready job must not hold id-token: write');
  assert.match(publishBlock, /needs: ready/);
  assert.match(publishBlock, /if: needs\.ready\.outputs\.skip == 'false' && needs\.ready\.outputs\.sha != ''/);
  assert.match(publishBlock, /id-token: write/);
  assert.match(publishBlock, /--proto-redir '=https'/);
  assert.match(publishBlock, /BIN_DIR="\$RUNNER_TEMP\/mcp-publisher-bin"/);
  assert.match(workflowText, /ab128162b0616090b47cf245afe0a23f3ef08936fdce19074f5ba0a4469281ac/);
  assert.match(workflowText, /sha256sum -c -/);
  assert.match(workflowText, /scripts\/mcp-registry-publish-guard\.js ready/);
  assert.match(workflowText, /scripts\/mcp-registry-publish-guard\.js readback/);
  assert.match(workflowText, /mcp-publisher" login github-oidc/);
  assert.doesNotMatch(workflowText, /^\s*run:\s*"[^"\n]+"\s+\S/m, 'workflow run: must not start a double-quoted scalar followed by unquoted args');
  let yaml = null; try { yaml = require('js-yaml'); } catch { /* worktree without node_modules */ }
  if (yaml) { const parsed = yaml.load(workflowText); assert.ok(parsed && parsed.jobs && parsed.jobs.ready && parsed.jobs.publish, 'workflow YAML must parse cleanly'); }
});
