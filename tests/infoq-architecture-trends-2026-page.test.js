'use strict';

// InfoQ 2026 Software Architecture and Design Trends Report (Dec 24, 2026): a learn page that checks
// harness engineering, continuous assurance, production agent architectures, software factories and
// MCP governance against what ThumbGate ships. Claims must match shipped behavior and stay honest.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const slug = 'infoq-2026-architecture-trends-agent-guardrails';
const page = () => read(`public/learn/${slug}.html`);

test('page is canonical, linked from the learn hub, and cites the InfoQ reports with no affiliation', () => {
  const html = page();
  assert.match(html, new RegExp(`rel="canonical" href="https://thumbgate.ai/learn/${slug}"`));
  assert.match(html, /href="\/learn\/learn\.css"/);
  assert.match(html, /https:\/\/www\.infoq\.com\/articles\/architecture-trends-2026\//);
  assert.match(html, /https:\/\/www\.infoq\.com\/articles\/ai-ml-data-engineering-trends-2026\//);
  assert.match(html, /not affiliated with InfoQ/);
  assert.ok(read('public/learn.html').includes(`href="/learn/${slug}"`));
});

test('maturity placements match the Dec 24, 2026 architecture report', () => {
  const html = page();
  assert.match(html, /<strong>Harness Engineering<\/strong> \(Innovators\)/);
  assert.match(html, /<strong>Continuous AI Evaluation and Assurance<\/strong> \(Innovators\)/);
  assert.match(html, /<strong>Context and Knowledge Architecture<\/strong> \(Early Adopters\)/);
  assert.match(html, /<strong>Production Agentic AI Architectures<\/strong> \(Early Adopters\)/);
  assert.match(html, /<strong>AI Software Factories<\/strong> \(Innovators\)/);
  assert.match(html, /<strong>Agent Interoperability Protocols \(MCP, A2A\)<\/strong> \(Early Adopters\)/);
});

test('thumbs-down wording matches the README: new checks warn by default', () => {
  const readme = read('README.md');
  assert.match(readme, /New checks warn by default/);
  assert.match(readme, /THUMBGATE_THUMBS_DOWN_BLOCKS=1/);
  const html = page();
  assert.match(html, /By default the new check warns and the command can still run/);
  assert.match(html, /THUMBGATE_THUMBS_DOWN_BLOCKS=1/);
  assert.doesNotMatch(html, /thumbs-down blocks/i);
});

test('commands the page names exist in the CLI, and the page never says npx thumbgate or Cursor', () => {
  const cli = read('bin/cli.js');
  for (const cmd of ['assurance-report', 'rule-preview', 'audit-verify', 'effect']) {
    assert.ok(cli.includes(`case '${cmd}'`), `CLI missing ${cmd}`);
    assert.ok(page().includes(`thumbgate ${cmd}`), `page missing thumbgate ${cmd}`);
  }
  const html = page();
  assert.doesNotMatch(html, /npx\s+thumbgate/);
  assert.doesNotMatch(html, /\bCursor\b/);
  assert.match(html, /thumbgate init/);
  assert.match(html, /Grok Build/);
});

test('limits are stated: not a gateway, not a sandbox, host coverage from product facts', () => {
  const html = page();
  assert.match(html, /not an MCP gateway or registry/);
  assert.match(html, /not a sandbox, firewall or containment boundary/);
  assert.match(html, /MCP-only clients are advisory/);
  const readme = read('README.md');
  assert.match(readme, /Claude Code, Grok Build and Gemini CLI shell gates tested\. Codex hooks wired, untested end to end\. MCP-only clients are advisory\./);
});

test('paid CTAs point at pricing with InfoQ attribution', () => {
  const html = page();
  assert.match(html, /href="\/pricing\?utm_source=learn&amp;utm_medium=infoq_arch_2026_article&amp;utm_campaign=infoq_arch_2026"/);
  assert.match(html, /\$19\/month/);
  assert.match(html, /\$24 per user per month/);
});
