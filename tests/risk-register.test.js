'use strict';

// Risk tolerance register (Igor, 2 Dec 2026, after SaferAI's risk-management tracker): a tolerance declared in
// advance per severity, each mistake class's KRI paired with a blocking control, and --strict as the pause rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rr = require('../scripts/risk-register');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-02T12:00:00Z');
const REPO = path.join(__dirname, '..');

function down(id, daysAgo, extra = {}) {
  return { id, at: NOW - daysAgo * DAY, signal: 'negative', tags: [], context: `ctx ${id}`, ...extra };
}

function policy(extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-pol-'));
  return rr.loadTolerance({ repoRoot: REPO, userFile: path.join(tmp, 'none.json'), ...extra });
}

const byKey = (reg, key) => reg.classes.find((c) => c.key === key);

test('the shipped tolerance: critical needs a block at the first thumbs-down, high at 2, moderate at 3', () => {
  const pol = policy();
  assert.deepEqual(pol.tolerance, { critical: 1, high: 2, moderate: 3 });
  assert.equal(pol.windowDays, 30);
  assert.ok(pol.severity.critical.tags.includes('secret'));
  assert.ok(pol.severity.critical.patterns.length > 0);
  assert.deepEqual(pol.warnings, [], 'every shipped pattern compiles and passes the nested-quantifier check');
  assert.match(pol.hash, /^[0-9a-f]{12}$/);
});

test('classes: command key and specific tags; generic-only thumbs-downs are listed as unclassified', () => {
  const reg = rr.buildRegister({
    downs: [
      down('a', 3, { lastAction: { command: 'npm run build --prod' }, tags: ['dotloop'] }),
      down('b', 2, { tags: ['thumbs-down'] }),
      down('c', 1, { tags: ['dotloop'] }),
      down('old', 40, { tags: ['dotloop'] }),
    ],
    policy: policy(),
    now: NOW,
  });
  assert.equal(reg.totals.thumbsDown, 3, 'the 40-day-old one is outside the 30-day window');
  assert.equal(byKey(reg, 'tag:dotloop').count, 2);
  assert.equal(byKey(reg, 'command:npm run build --prod').count, 1);
  assert.deepEqual([reg.unclassified.count, reg.unclassified.ids], [1, ['b']]);
  assert.match(reg.totals.note, /several classes/);
});

test('tolerance per severity: one critical is over, one high is within, two highs are over', () => {
  const reg = rr.buildRegister({
    downs: [
      down('s1', 5, { tags: ['secret'] }),
      down('m1', 5, { tags: ['merge'] }),
      down('w1', 5, { tags: ['wording'] }),
      down('w2', 4, { tags: ['wording'] }),
    ],
    policy: policy(),
    now: NOW,
  });
  assert.equal(byKey(reg, 'tag:secret').status, 'over');
  assert.equal(byKey(reg, 'tag:secret').severity, 'critical');
  assert.equal(byKey(reg, 'tag:merge').status, 'within');
  assert.equal(byKey(reg, 'tag:wording').status, 'within', 'two moderates are under the line of 3');
  assert.equal(reg.classes[0].key, 'tag:secret', 'over-tolerance classes come first');
  const reg2 = rr.buildRegister({ downs: [down('m1', 5, { tags: ['merge'] }), down('m2', 1, { tags: ['merge'] })], policy: policy(), now: NOW });
  assert.equal(byKey(reg2, 'tag:merge').status, 'over');
  assert.match(byKey(reg2, 'tag:merge').next, /No command was recorded/);
});

test('severity does not leak: a secret tag does not make the same thumbs-down\'s harmless command critical', () => {
  const reg = rr.buildRegister({ downs: [down('x', 1, { tags: ['secret'], lastAction: { command: 'npm run build --prod' } })], policy: policy(), now: NOW });
  assert.equal(byKey(reg, 'tag:secret').severity, 'critical');
  assert.equal(byKey(reg, 'command:npm run build --prod').severity, 'moderate');
  assert.equal(byKey(reg, 'command:npm run build --prod').status, 'within');
});

test('severity from a command pattern: a force push is critical', () => {
  const reg = rr.buildRegister({ downs: [down('f', 1, { lastAction: { command: 'git push --force origin main' } })], policy: policy(), now: NOW });
  const c = byKey(reg, 'command:git push --force origin');
  assert.equal(c.severity, 'critical');
  assert.equal(c.status, 'over');
  assert.match(c.next, /lesson-to-check/);
});

test('control is per thumbs-down: one gated force push does not cover the class\'s prose leaks', () => {
  const gates = [{ id: 'force-push', regex: /git\s+push\s+--force/i }];
  const reg = rr.buildRegister({
    downs: [
      down('f', 3, { tags: ['production'], lastAction: { command: 'git push --force origin main' } }),
      down('p', 2, { tags: ['production'] }),
    ],
    gates,
    policy: policy(),
    now: NOW,
  });
  const prod = byKey(reg, 'tag:production');
  assert.deepEqual([prod.count, prod.covered, prod.status], [2, 1, 'over']);
  const cmd = byKey(reg, 'command:git push --force origin');
  assert.equal(cmd.status, 'controlled');
  assert.deepEqual(cmd.controls, [{ kind: 'hard-block-gate', id: 'force-push' }]);
});

test('an enabled lesson check covers by feedback id or by matching the command; a linked test does not', () => {
  const checks = [{ id: 'lc_pub', feedbackId: 'n1', regex: /npm\s+publish/i }];
  const reg = rr.buildRegister({
    downs: [
      down('n1', 3, { lastAction: { command: 'npm publish --access public' } }),
      down('n2', 1, { lastAction: { command: 'npm publish --access public' } }),
      down('t1', 1, { lastAction: { command: 'wrangler deploy --env prod' } }),
    ],
    checks,
    tested: new Set(['t1']),
    policy: policy(),
    now: NOW,
  });
  const pub = byKey(reg, 'command:npm publish --access public');
  assert.deepEqual([pub.covered, pub.status], [2, 'controlled'], 'n2 is covered by the check pattern, not only n1 by its link');
  const deploy = byKey(reg, 'command:wrangler deploy --env prod');
  assert.equal(deploy.severity, 'high');
  assert.deepEqual([deploy.covered, deploy.tested, deploy.status], [0, 1, 'within'], 'a test is reported, never counted as a block');
});

test('broad tags are dropped and listed with counts, but severe tags are never dropped', () => {
  const downs = [];
  for (let i = 0; i < 10; i += 1) downs.push(down(`d${i}`, 1 + i, { tags: i < 4 ? ['everywhere', 'secret'] : ['everywhere'] }));
  const reg = rr.buildRegister({ downs, policy: policy(), now: NOW });
  assert.deepEqual(reg.broadTags, [{ tag: 'everywhere', count: 10 }]);
  assert.equal(byKey(reg, 'tag:everywhere'), undefined);
  assert.equal(byKey(reg, 'tag:secret').count, 4, 'secret is on 40% of thumbs-downs and still rated');
  assert.equal(reg.unclassified.count, 6);
});

test('duplicate thumbs-downs from two stores count once', () => {
  const reg = rr.buildRegister({ downs: [down('same', 2, { tags: ['merge'] }), down('same', 2, { tags: ['merge'] })], policy: policy(), now: NOW });
  assert.equal(reg.totals.thumbsDown, 1);
  assert.equal(byKey(reg, 'tag:merge').count, 1);
});

test('no thumbs-downs is not a pass: the report says there is no evidence', () => {
  const reg = rr.buildRegister({ downs: [], policy: policy(), now: NOW });
  assert.equal(reg.unclassified.pct, null);
  assert.match(rr.formatRegister(reg), /no evidence either way/);
});

test('the user file can add tags, lower a tolerance and accept a risk, but never raise a tolerance', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-user-'));
  const file = path.join(tmp, 'risk-tolerance.json');
  fs.writeFileSync(file, JSON.stringify({
    tolerance: { critical: 5, moderate: 2 },
    severity: { critical: { tags: ['dotloop'], commandPatterns: ['(a+)+$', '[bad'] } },
    accepted: [
      { class: 'tag:merge', reason: 'merges are manual this month', owner: 'Igor', expires: '2026-12-31' },
      { class: 'tag:wording', reason: 'expired', owner: 'Igor', expires: '2026-11-01' },
      { class: 'tag:x' },
    ],
  }));
  const pol = rr.loadTolerance({ repoRoot: REPO, userFile: file });
  assert.equal(pol.tolerance.critical, 1, 'a user file cannot loosen the repo tolerance');
  assert.equal(pol.tolerance.moderate, 2, 'but it can tighten it');
  assert.ok(pol.severity.critical.tags.includes('dotloop'));
  assert.equal(pol.warnings.filter((w) => /nested quantifier/.test(w)).length, 1);
  assert.equal(pol.warnings.filter((w) => /bad pattern/.test(w)).length, 1);
  assert.equal(pol.warnings.filter((w) => /acceptance skipped/.test(w)).length, 1);
  const reg = rr.buildRegister({
    downs: [
      down('m1', 3, { tags: ['merge'] }), down('m2', 2, { tags: ['merge'] }),
      down('w1', 3, { tags: ['wording'] }), down('w2', 2, { tags: ['wording'] }),
    ],
    policy: pol,
    now: NOW,
  });
  assert.equal(byKey(reg, 'tag:merge').status, 'accepted');
  assert.equal(byKey(reg, 'tag:merge').acceptance.owner, 'Igor');
  assert.equal(byKey(reg, 'tag:wording').status, 'over', 'an expired acceptance is ignored and moderate now needs a block at 2');
  assert.match(rr.formatRegister(reg), /Accepted risks/);
});

test('--strict exits 2 while a class is over tolerance, 0 otherwise; --json is parseable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-main-'));
  const store = path.join(tmp, '.thumbgate');
  fs.mkdirSync(store, { recursive: true });
  const row = { id: 'fb1', signal: 'negative', reviewOrigin: 'human', timestamp: new Date(NOW - 3 * DAY).toISOString(), tags: ['secret'], context: 'pasted a token' };
  fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), `${JSON.stringify(row)}\n`);
  const env = { HOME: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, '.claude') };
  let text = '';
  const out = { write: (s) => { text += s; } };
  const code = rr.main(['--strict', '--json'], { env, now: NOW, stores: [store], out });
  const reg = JSON.parse(text);
  assert.equal(reg.totals.over, 1);
  assert.equal(code, 2);
  text = '';
  assert.equal(rr.main(['--json'], { env, now: NOW, stores: [store], out }), 0, 'without --strict it only reports');
  text = '';
  assert.equal(rr.main(['--strict', '--days', '2'], { env, now: NOW, stores: [store], out }), 0, 'outside a 2-day window nothing is over');
  assert.match(text, /no evidence either way/);
});

test('parseDays reads --days N and --days=N', () => {
  assert.equal(rr.parseDays(['--days', '7']), 7);
  assert.equal(rr.parseDays(['--days=14']), 14);
  assert.equal(rr.parseDays(['--days', 'x']), undefined);
  assert.equal(rr.parseDays([]), undefined);
});

test('a leading cd does not merge different commands, and a later chained step does not set the severity', () => {
  const reg = rr.buildRegister({
    downs: [
      down('fp', 3, { lastAction: { command: 'cd /repo && git push --force origin main' } }),
      down('nt', 2, { lastAction: { command: 'cd /repo && npm test --silent' } }),
      down('ch', 1, { lastAction: { command: 'npm run lint --fix && git push --force origin main' } }),
    ],
    policy: policy(),
    now: NOW,
  });
  assert.equal(byKey(reg, 'command:cd /repo'), undefined);
  assert.equal(byKey(reg, 'command:git push --force origin').severity, 'critical');
  assert.equal(byKey(reg, 'command:npm test --silent').severity, 'moderate');
  assert.equal(byKey(reg, 'command:npm run lint --fix').severity, 'moderate', 'rated by the command its key names');
  assert.equal(rr.stripCdPrefix('cd "a b" && cd c; ls -la x'), 'ls -la x');
});

test('severity patterns: anchored to the start of a command, no commit-message or file-name matches', () => {
  const pol = policy();
  const level = (cmd) => {
    const head = rr.headCommand(cmd);
    if (pol.severity.critical.patterns.some((p) => p.regex.test(head))) return 'critical';
    return pol.severity.high.patterns.some((p) => p.regex.test(head)) ? 'high' : 'moderate';
  };
  const cases = [
    ['rm -rf build', 'critical'], ['rm -fr build', 'critical'], ['rm -r -f build', 'critical'], ['sudo rm -rf /x', 'critical'],
    ['rm -f tmp.txt', 'moderate'], ['rm -r build', 'moderate'],
    ['git push --force origin main', 'critical'], ['git push -f origin main', 'critical'],
    ['git push --force-with-lease origin feat', 'high'], ['git push origin main', 'high'],
    ['git push origin main && rm -f tmp.txt', 'high'],
    ['git reset --hard HEAD~1', 'critical'], ['npm publish --access public', 'critical'],
    ['psql "$DB" -c "drop table users"', 'critical'], ['stripe refunds create --charge ch_1', 'critical'],
    ['security find-generic-password -s x -w', 'critical'], ['op read op://vault/item/token', 'critical'], ['vault kv get secret/x', 'critical'],
    ['security find-generic-password -s x', 'moderate'],
    ['git commit -m "security: read token from env"', 'moderate'],
    ['gh pr create --title "vault: get password rotation"', 'moderate'],
    ['cat no-op.read.token.txt', 'moderate'],
    ['git commit -m "fix git push hook"', 'moderate'],
    ['echo "drop table users"', 'moderate'],
    ['gh pr merge 12 --squash', 'high'], ['npx wrangler deploy', 'high'], ['vercel deploy --prod', 'high'], ['gh release create v1', 'high'],
  ];
  for (const [cmd, want] of cases) assert.equal(level(cmd), want, cmd);
});

test('malformed rows: null rows, non-string tags and a string tag are handled', () => {
  const reg = rr.buildRegister({
    downs: [null, down('n', 2, { tags: [null, 1, 'deploy'] }), down('s', 1, { tags: 'secret' })],
    policy: policy(),
    now: NOW,
  });
  assert.equal(reg.totals.thumbsDown, 2);
  assert.ok(!reg.classes.some((c) => c.key === 'tag:null' || c.key === 'tag:1'));
  assert.equal(byKey(reg, 'tag:secret').severity, 'critical', 'a string tag is a one-element list, not dropped');
});

test('an acceptance more than 90 days ahead is ignored with a warning', () => {
  const pol = { ...policy(), accepted: [{ class: 'tag:secret', reason: 'r', owner: 'o', expires: '2999-01-01T00:00:00.000Z', source: 't' }] };
  const reg = rr.buildRegister({ downs: [down('s', 1, { tags: ['secret'] })], policy: pol, now: NOW });
  assert.equal(byKey(reg, 'tag:secret').status, 'over');
  assert.ok(reg.warnings.some((w) => /more than 90 days/.test(w)));
});

test('a lesson check from another project does not cover a thumbs-down here (enforcement is project-scoped)', () => {
  const checks = [{ id: 'lc_a', feedbackId: 'a1', projectKey: 'repo_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', regex: /wrangler\s+deploy/i }];
  const make = (projectKey) => rr.buildRegister({
    downs: [
      down('b1', 3, { projectKey, lastAction: { command: 'wrangler deploy --env prod' } }),
      down('b2', 1, { projectKey, lastAction: { command: 'wrangler deploy --env prod' } }),
    ],
    checks,
    policy: policy(),
    now: NOW,
  });
  assert.equal(byKey(make('repo_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), 'command:wrangler deploy --env prod').status, 'over');
  assert.equal(byKey(make('repo_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'command:wrangler deploy --env prod').status, 'controlled');
  const unscoped = [{ id: 'lc_u', feedbackId: 'u1', projectKey: null, regex: /wrangler\s+deploy/i }];
  const reg = rr.buildRegister({ downs: [down('c1', 1, { projectKey: 'repo_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', lastAction: { command: 'wrangler deploy --env prod' } })], checks: unscoped, policy: policy(), now: NOW });
  assert.equal(byKey(reg, 'command:wrangler deploy --env prod').status, 'controlled', 'a check with no project applies everywhere');
});

test('an owner-relayed correction counts as the owner\'s thumbs-down and is rated by its mistake tag, not its provenance tags', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-relay-'));
  const store = path.join(tmp, '.thumbgate');
  fs.mkdirSync(store, { recursive: true });
  // The shape adapters/mcp/server-stdio.js writes for a relayed correction on an ownerCorrections route.
  const row = {
    id: 'fb_relay', signal: 'negative', reviewOrigin: 'human', timestamp: new Date(NOW - DAY).toISOString(),
    tags: ['claude-ai-project', 'user-prompt-thumbs', 'igor-rules', 'personal-accounts-only', 'owner-relayed'], context: 'used a work account',
  };
  fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), `${JSON.stringify(row)}\n`);
  let text = '';
  const code = rr.main(['--json', '--strict'], { env: { HOME: tmp }, now: NOW, stores: [store], out: { write: (s) => { text += s; } } });
  const reg = JSON.parse(text);
  assert.equal(reg.totals.thumbsDown, 1, 'the relayed correction is counted');
  assert.deepEqual(reg.classes.map((c) => c.key), ['tag:personal-accounts-only']);
  assert.equal(reg.classes[0].severity, 'critical');
  assert.equal(code, 2, 'a critical relayed correction with no block pauses --strict');
});

test('session-start pause notice lists only classes over tolerance, and can be switched off', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-pause-'));
  const store = path.join(tmp, '.thumbgate');
  fs.mkdirSync(store, { recursive: true });
  const row = { id: 'fb1', signal: 'negative', reviewOrigin: 'human', timestamp: new Date(NOW - 3 * DAY).toISOString(), tags: ['secret'], context: 'pasted a token' };
  fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), `${JSON.stringify(row)}\n`);
  const env = { HOME: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, '.claude') };
  const lines = rr.sessionPauseLines({ env, now: NOW, stores: [store] });
  assert.match(lines[0], /risk pause: 1 mistake class is over/);
  assert.ok(lines.some((l) => /tag:secret \(critical, 1 uncovered, tolerance 1\)/.test(l)), lines.join('\n'));
  assert.deepEqual(rr.sessionPauseLines({ env: { ...env, THUMBGATE_RISK_PAUSE: '0' }, now: NOW, stores: [store] }), []);
  assert.deepEqual(rr.sessionPauseLines({ env, now: NOW + 60 * DAY, stores: [store] }), [], 'outside the window there is nothing to pause');
});

test('session-start pause with a cwd counts only thumbs-down given in that project', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-pause-scope-'));
  const mk = (name, id, tag) => {
    const dir = path.join(tmp, 'work', name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.thumbgate'), { recursive: true });
    const row = { id, signal: 'negative', reviewOrigin: 'human', timestamp: new Date(NOW - 3 * DAY).toISOString(), tags: [tag, 'user-prompt-thumbs'], context: `${name} mistake` };
    fs.writeFileSync(path.join(dir, '.thumbgate', 'feedback-log.jsonl'), `${JSON.stringify(row)}\n`);
    return dir;
  };
  const teams = mk('teams-app', 'fb_teams', 'personal-accounts-only');
  const other = mk('other-app', 'fb_other', 'secret');
  const env = { HOME: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, '.claude') };
  const stores = [path.join(teams, '.thumbgate'), path.join(other, '.thumbgate')];
  const all = rr.sessionPauseLines({ env, now: NOW, stores }).join('\n');
  assert.match(all, /tag:secret/);
  assert.match(all, /tag:personal-accounts-only/);
  const scoped = rr.sessionPauseLines({ env, now: NOW, stores, cwd: teams }).join('\n');
  assert.match(scoped, /tag:personal-accounts-only/);
  assert.doesNotMatch(scoped, /tag:secret/, "another project's mistake class is not paused on here");
});

test('pauseNotice ignores within, accepted and controlled classes and caps the list', () => {
  assert.deepEqual(rr.pauseNotice({ classes: [{ key: 'a', status: 'within' }, { key: 'b', status: 'accepted' }, { key: 'c', status: 'controlled' }] }), []);
  assert.deepEqual(rr.pauseNotice(null), []);
  const many = Array.from({ length: 7 }, (_, i) => ({ key: `k${i}`, status: 'over', severity: 'high', count: 2, covered: 0, threshold: 2 }));
  const lines = rr.pauseNotice({ classes: many });
  assert.equal(lines.filter((l) => /^ {2}\d\./.test(l)).length, 5);
  assert.match(lines[lines.length - 1], /and 2 more/);
});
