'use strict';

// `thumbgate why-blocked` (a block explained as a checkable trace, receipts re-verified without the log) and a
// seeded property test that pits the gate engine against the small checker in scripts/block-proofs.js.
//
// Ideas: Amazon Science, "Mathematical proof powered by AI, and no hallucinations" (readable, checkable steps) and
// "How the Lean language brings math to coding and coding to math" (an executable spec checked against the real
// implementation with random testing, as in its Cedar example). Synthetic commands only; nothing is executed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  whyBlocked, formatWhy, verifyReceipt, certifyBlock, patternDigest,
} = require('../scripts/block-proofs');

const SEP = ['--', 'force'].join('');
const PUSH_FORCE = { id: 'force-push', pattern: 'git\\s+push\\s+(--force|-f)', action: 'block', message: 'No force pushes.' };

function row(gateId, command, extra = {}) {
  return { id: `a_${Math.random()}`, timestamp: new Date().toISOString(), toolName: 'Bash', toolInput: { command }, decision: 'deny', gateId, ...extra };
}

test('why-blocked explains the newest block as a trace and its receipt re-verifies', () => {
  const gates = [PUSH_FORCE];
  const rows = [
    row('force-push', 'git push -f origin old', { id: 'old', timestamp: '2026-01-01T00:00:00Z' }),
    row('force-push', `git push ${SEP} origin main`, { id: 'new', timestamp: '2026-02-01T00:00:00Z' }),
  ];
  const why = whyBlocked({ rows, gates });
  assert.equal(why.row.id, 'new');
  assert.equal(why.status, 'proven-literal');
  const text = formatWhy(why);
  assert.match(text, new RegExp(`Matched\\s+"git push ${SEP}" at characters 0-16`));
  assert.match(text, /No force pushes/);
  assert.match(text, /thumbgate unblock force-push/);
  assert.equal(whyBlocked({ rows, gates, id: 'old' }).row.id, 'old');
  assert.equal(verifyReceipt({ certificate: why.certificate }, { gates }).ok, true);
  assert.equal(verifyReceipt({ certificate: { ...why.certificate, span: [1, 16] } }, { gates }).ok, false);
  const reworded = { ...PUSH_FORCE, pattern: `git\\s+push\\s+${SEP}` };
  assert.match(verifyReceipt({ certificate: why.certificate }, { gates: [reworded] }).reason, /rule changed/);
  assert.equal(why.certificate.patternSha256, patternDigest(PUSH_FORCE.pattern));
});

test('why-blocked says so when the checker cannot re-derive a block, and when there is none', () => {
  const why = whyBlocked({ rows: [row('force-push', 'echo nothing matches here')], gates: [PUSH_FORCE] });
  assert.equal(why.status, 'unprovable');
  assert.equal(why.certificate, null);
  assert.match(formatWhy(why), /ask a human/);
  assert.equal(whyBlocked({ rows: [], gates: [PUSH_FORCE] }), null);
  assert.match(formatWhy(null), /No recorded block/);
  const catalogless = whyBlocked({ rows: [row('built-in-check', 'x')], gates: [PUSH_FORCE] });
  assert.equal(catalogless.status, 'no-catalog-rule');
});

test('why-blocked flags a match that stitches two commands together', () => {
  const kill = { id: 'kill-guard', pattern: 'kill\\s+.*thumbgate', action: 'block' };
  const why = whyBlocked({ rows: [row('kill-guard', 'kill 123; bash ~/thumbgate/start.sh')], gates: [kill] });
  assert.equal(why.certificate.crossesCommands, true);
  assert.match(formatWhy(why), /Likely a false block|runs across a command separator/);
});

test('why-blocked CLI --verify accepts a saved receipt and rejects a forged one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'why-'));
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates;
  const real = catalog.find((g) => g.id === 'raw-gh-auto-merge-blocked');
  const cert = certifyBlock(real, 'Bash', { command: 'gh pr merge 12 --auto --squash' });
  assert.ok(cert, 'the default catalog has the auto-merge gate');
  const good = path.join(dir, 'good.json');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(good, JSON.stringify({ certificate: cert }));
  fs.writeFileSync(bad, JSON.stringify({ certificate: { ...cert, span: [3, 5] } }));
  const run = (f) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'why-blocked', '--verify', f], { encoding: 'utf8' });
  const ok = run(good);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Receipt verified/);
  assert.equal(run(bad).status, 1);
});

// ---------------------------------------------------------------------------------------------------------------
// Property test, Cedar-style: the small checker is an executable spec of "this rule matches this text". The engine
// must never miss a text the spec says the rule matches. Seeded, so a failure reproduces.
// ---------------------------------------------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: the engine never misses a command the checker says a plain rule matches', () => {
  const engine = require('../scripts/gates-engine');
  const gate = { id: 'prop-auto-merge', pattern: 'gh\\s+pr\\s+merge\\b[^\\n]*--auto', action: 'block', message: 'm' };
  const rand = mulberry32(5626);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const heads = ['gh pr merge', 'gh  pr  merge', 'gh pr merge 42', 'gh pr view', 'gh pr list', 'git status'];
  const tails = ['--auto', '--auto --squash', '--squash', '--admin', '', '--delete-branch --auto', 'echo --auto'];
  const joins = ['', ' ', '; ', ' && ', ' | ', '\n'];
  let agree = 0;
  let checked = 0;
  for (let i = 0; i < 400; i += 1) {
    const command = `${pick(['', 'cd /tmp; ', 'true && '])}${pick(heads)} ${pick(tails)}${pick(joins)}${pick(['', 'ls'])}`.trim();
    const cert = certifyBlock(gate, 'Bash', { command });
    if (!cert) continue; // the spec says the rule does not match; nothing to hold the engine to
    checked += 1;
    const hit = engine.matchesGate(gate, 'Bash', { command });
    assert.equal(hit, true, `engine missed a command the checker proves matches: ${JSON.stringify(command)}`);
    agree += 1;
  }
  assert.ok(checked >= 50, `only ${checked} generated commands matched; widen the generator`);
  assert.equal(agree, checked);
});
