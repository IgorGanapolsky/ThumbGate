'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const OUTBOUND = fs.readFileSync(path.join(ROOT, 'docs', 'sales', 'outbound-duet-hooks.md'), 'utf8');

test('homepage has the standing-rules vs hard-gates section for Duet teams', () => {
  assert.match(HOME_HTML, /id="standing-rules-vs-hard-gates"/);
  assert.match(HOME_HTML, /For teams running Claude Code &amp; Claude Duet/);
  assert.match(HOME_HTML, /hard execution gate/);
  assert.match(HOME_HTML, /data-cta-id="duet_install"/);
});

test('claims stay truthful: no zero-latency, immunity, or connector-count claims', () => {
  for (const text of [HOME_HTML, OUTBOUND]) {
    assert.doesNotMatch(text, /zero-latency/i);
    assert.doesNotMatch(text, /immune to prompt injection/i);
    assert.doesNotMatch(text, /15,000\+ connectors/);
  }
  assert.match(HOME_HTML, /Low-latency local interception/);
  assert.match(HOME_HTML, /not a sandbox/);
});

test('outbound templates carry placeholders, caps, and canonical pricing', () => {
  assert.match(OUTBOUND, /\{\{Company\}\}/);
  assert.match(OUTBOUND, /\{\{RepoFile\}\}/);
  assert.match(OUTBOUND, /max 3 GitHub replies\/day/);
  assert.match(OUTBOUND, /Never guess an email/);
  assert.match(OUTBOUND, /Team \$24\/seat\/mo/);
  assert.doesNotMatch(OUTBOUND, /\$2,500/);
});
