'use strict';

// The repository root holds only entries that a tool, host, registry or the
// product needs there. A new root file or folder fails this test: put it under
// docs/, marketing/, adapters/, scripts/ or tests/ instead, or add it below
// with the reason it has to sit at the root.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const ALLOWED = {
  // Agent instructions and tool config read at the root by the tool itself.
  'AGENTS.md': 'Codex and other agents', 'CLAUDE.md': 'Claude Code', 'GEMINI.md': 'Gemini CLI',
  'REVIEW.md': 'Claude Code review rules; config/ship-policy.json',
  '.agents': 'agent skills', '.claude': 'Claude Code', '.claude-plugin': 'Claude plugin manifest',
  '.codex': 'Codex hooks', '.cursor': 'Cursor', '.cursor-plugin': 'Cursor marketplace manifest',
  '.entire': 'Entire', '.grok': 'Grok Build project workflows', '.hermes': 'Hermes project skills',
  '.opencode': 'OpenCode agents', 'opencode.json': 'OpenCode', '.vscode': 'VS Code MCP config',
  'plugin.json': 'Antigravity and Agent Plugins 1.0.0 root manifest (agy plugin install)',
  '.thumbgate': 'ThumbGate project settings (dogfood)',
  '.coderabbit.yaml': 'CodeRabbit', '.gitguardian.yaml': 'GitGuardian', '.graphifyignore': 'Graphify',
  // Git, GitHub and CI.
  '.buildkite': 'Buildkite reads .buildkite/pipeline.yml at repo root for self-hosted mac-local pilot',
  '.github': 'GitHub', '.githooks': 'git hooks', '.gitignore': 'git',
  '.gitattributes': 'Git, GitHub Linguist, and Linear Reviews diff categorization',
  '.changeset': 'Changesets',
  'action.yml': 'GitHub Marketplace action', 'sonar-project.properties': 'SonarCloud',
  'playwright.config.js': 'Playwright default config (npx playwright test)',
  // Hosting and deploy.
  'Dockerfile': 'Railway image', '.dockerignore': 'Docker', 'railway.json': 'Railway',
  'netlify.toml': 'Netlify', 'vercel.json': 'Vercel', '.env.example': 'env template',
  '.well-known': 'served discovery files; npm files list',
  // Package, legal and registries.
  'package.json': 'npm', 'package-lock.json': 'npm', 'README.md': 'GitHub and npm', 'LICENSE': 'license',
  'CHANGELOG.md': 'Changesets', 'CONTRIBUTING.md': 'GitHub', 'SECURITY.md': 'GitHub; MCPB build',
  'DISCLOSURE': 'npm files list; package scan', 'THIRD_PARTY_NOTICES.md': 'npm files list; legal page',
  'SKILL.md': 'root skill for skill registries; docs-drift', 'glama.json': 'Glama registry',
  'smithery.yaml': 'Smithery registry', 'mcpize.yaml': 'MCPize registry', 'server.json': 'MCP Registry',
  'gate-program.md': 'session-start hard-block list, read from the project root (scripts/meta-agent-loop.js)',
  // Source and product folders.
  adapters: 'host adapters', bin: 'CLI', commands: 'Claude plugin commands (default plugin path)',
  config: 'config', conformance: 'vectors at a URL the attestation spec calls permanent', deploy: 'deploy kits; netlify.toml base', docs: 'docs', evals: 'evals',
  hooks: 'Claude plugin hooks (default plugin path)', infra: 'Railway service root (dashboard setting)',
  integrations: 'PAX hook and Slack scripts that existing setups call by this path (moving them silently disables the PAX gate)',
  marketing: 'public distribution files linked from thumbgate.ai; docs/marketing is gitignored',
  plugins: 'IDE and agent plugins', public: 'site', scripts: 'scripts', skills: 'skills', src: 'source',
  tests: 'tests', vendor: 'vendored EGM', workers: 'Cloudflare workers',
};

test('the repository root holds only allowed entries', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0').filter(Boolean).map((p) => p.split('/')[0]);
  const unexpected = [...new Set(tracked)].filter((name) => !Object.hasOwn(ALLOWED, name)).sort();
  assert.deepEqual(unexpected, [], `New root entries: ${unexpected.join(', ')}. Move them under docs/, adapters/, evals/, scripts/ or tests/, or add them to ALLOWED in tests/root-entries.test.js and to docs/REPOSITORY_LAYOUT.md with the reason they must sit at the root.`);
});

test('docs/REPOSITORY_LAYOUT.md explains every allowed root entry and no other', () => {
  const layout = require('node:fs').readFileSync(path.join(ROOT, 'docs', 'REPOSITORY_LAYOUT.md'), 'utf8');
  // Entries are the backticked names in the first column of each table row.
  const listed = new Set();
  for (const line of layout.split('\n')) {
    const cell = line.startsWith('| `') ? line.split('|')[1] : '';
    for (const m of cell.matchAll(/`([^`]+)`/g)) listed.add(m[1]);
  }
  const missing = Object.keys(ALLOWED).filter((name) => !listed.has(name)).sort();
  const extra = [...listed].filter((name) => !Object.hasOwn(ALLOWED, name)).sort();
  assert.deepEqual(missing, [], `Add these root entries to docs/REPOSITORY_LAYOUT.md: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `docs/REPOSITORY_LAYOUT.md lists entries that are not allowed at the root: ${extra.join(', ')}`);
});
