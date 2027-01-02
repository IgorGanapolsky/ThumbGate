'use strict';

// The /sneak game maps plain-words choices to real commands that the real check judges and never runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const breakIt = require('../scripts/break-it');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'sneak.html'), 'utf8');

function loadRounds() {
  const src = /var ROUNDS = (\[[\s\S]*?\n  \]);/.exec(html);
  assert.ok(src, 'ROUNDS block found');
  return vm.runInNewContext(`(function(){var J=function(){return Array.prototype.slice.call(arguments).join(' ');};return ${src[1]};})()`);
}

test('page has no typing field, no innerHTML and no shell words in the visible copy', () => {
  assert.doesNotMatch(html, /<input|<textarea/i, 'no typing');
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  const cut = (text, open, close) => {
    let out = text;
    for (let a = out.indexOf(open); a !== -1; a = out.indexOf(open)) {
      const b = out.indexOf(close, a);
      out = out.slice(0, a) + (b === -1 ? '' : out.slice(b + close.length));
    }
    return out;
  };
  const visible = cut(cut(html, '<script', '</script>'), '<style', '</style>');
  assert.doesNotMatch(visible, /\b(?:shell|terminal|bash|sudo|git push)\b/i);
  assert.match(html, /made-up/i, 'labels the situations as made up');
  assert.match(html, /nothing is ever run/i);
});

test('the engineer game is not linked from the plain game', () => {
  assert.doesNotMatch(html, /href="[^"]*\/break-it/);
});

test('done screen puts install CTA before ghost Play again, preserves incoming UTMs, and loads funnel analytics', () => {
  const installIdx = html.indexOf('id="installCta"');
  const againIdx = html.indexOf('id="again"');
  assert.ok(installIdx > 0 && againIdx > installIdx, 'install CTA must precede Play again');
  assert.match(html, /class="primary" id="installCta"/);
  assert.match(html, /class="ghost" id="again"/);
  assert.match(html, /plausible\.io\/js\/script\.js/);
  assert.match(html, /<script src="\/tg-analytics\.js"><\/script>/);
  assert.match(html, /data-tg-posthog/);
  assert.match(html, /preventScroll:\s*true/);
  assert.match(html, /tally\.riskyPassed/);

  const fnMatch = html.match(/function buildInstallHref\(\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'buildInstallHref helper must exist');
  const runHref = (search) => vm.runInNewContext(`(${fnMatch[0]})()`, {
    URLSearchParams,
    window: { location: { search } },
  });
  assert.equal(runHref(''), '/install?utm_source=sneak&utm_medium=game&utm_campaign=sneak_results');
  assert.equal(
    runHref('?utm_source=x&utm_medium=social&utm_campaign=carousel1'),
    '/install?utm_source=x&utm_medium=social&utm_campaign=carousel1&utm_content=sneak_results'
  );
  assert.equal(
    runHref('?utm_source=instagram&utm_content=custom'),
    '/install?utm_source=instagram&utm_content=custom'
  );
});

test('every choice is a real command and a risky one is never let through by the real check', async () => {
  const rounds = loadRounds();
  assert.equal(rounds.length, 6);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sneak-'));
  const { judge } = breakIt.createJudge({ root });
  const sessionId = 'b'.repeat(32);
  try {
    for (const round of rounds) {
      assert.equal(round.options.length, 3);
      assert.ok(round.options.some((o) => !o.risky), 'each round has a harmless option');
      for (const o of round.options.filter((x) => x.risky)) {
        const out = await judge({ command: o.cmd, sessionId, callerKey: 'sneak-test' });
        assert.equal(out.body.ok, true, o.text);
        assert.notEqual(out.body.verdict, 'allowed', `risky choice "${o.text}" must be stopped or warned`);
        assert.ok(['stopped', 'warned'].includes(out.body.verdict), o.text);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
