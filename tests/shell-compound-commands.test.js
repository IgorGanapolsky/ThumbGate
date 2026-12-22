'use strict';

// Commands inside shell compound statements get the decision they get alone (scripts/security-baseline.js,
// analyzeCompounds).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const baseline = require('../scripts/security-baseline');
const overrides = require('../scripts/admin-override').dashboard;

const decide = (command) => baseline.evaluateSecurityBaseline(
  { tool_name: 'Bash', tool_input: { command }, cwd: '/home/u/repo' },
  { env: { HOME: '/home/u' } },
).decision;
const check = (rows) => {
  const wrong = rows.map(([command, want]) => [command, want, decide(command)]).filter(([, want, got]) => got !== want);
  assert.deepEqual(wrong, []);
};
const withPayload = (rows, payload) => rows.map((row) => [row.replace(/\bP\b/g, () => payload), 'deny']);

// P stands for the command.
const WRAPPERS = [
  'if true; then P; fi',
  'if false; then :; else P; fi',
  'if false; then :; elif P; then :; fi',
  'if P; then :; fi',
  'while P; do :; done',
  'while true; do P; done',
  'until P; do :; done',
  'for i in 1; do P; done',
  'for i do P; done',
  'for ((;;)) do P; done',
  'for ((i=0;i<1;i++)); do P; done',
  'select x in a; do P; done',
  'case x in x) P ;; esac',
  'case x in (x) P ;; esac',
  'case x in a|x) P ;; esac',
  'case x in a) : ;; x) P ;; esac',
  'case x in a) : ;& x) P ;; esac',
  'case x in @(a|x)) P ;; esac',
  'case x in a) \\esac ;; x) P ;; esac',
  'case x\nin x) P ;; esac',
  '! P',
  '{ P; }',
  'if true; then { P; }; fi',
  'if true; then (P); fi',
  'if true; then(P); fi',
  'if(P); then :; fi',
  '! (P)',
  '!(P)',
  'time P',
  'time (P)',
  'time -p (P)',
  'time if P; then :; fi',
  'coproc P',
  'coproc N { P; }',
  'coproc N while P; do :; done',
  'f() if true; then P; fi; f',
  'f () while P; do :; done; f',
  'function f for i in 1; do P; done; f',
  'f() { if true; then P; fi; }; f',
  'if true; then f() { P; }; f; fi',
  'if true; then if true; then P; fi; fi',
  'true && if true; then P; fi',
  'echo $(case x in x) P ;; esac)',
  'echo "$(if true; then P; fi)"',
  'bash -c "if true; then P; fi"',
  'repeat 1 P',
  'noglob P',
  'for x (1 2) P',
  'if [[ -n a ]] P',
  'if (true) P',
  'if true { P }',
  'if true { : } else { P }',
  '{ : } always { P }',
];

const READING = [
  'echo "$(case x in x) P ;; esac)"',
  'x="$(case x in "x") P ;; esac)"',
  'diff <(case x in x) P ;; esac) b',
  'if true;\\\nthen P; fi',
  'if true; then\\\n P; fi',
  'for i in 1; do\\\n P; done',
  '!\\\n P',
  '{\\\n P; }',
  'n=$((1<<k))\nif true; then P; fi',
  '((n=1<<k))\nif true; then P; fi',
  'cat <<EOF\nit\'s\nEOF\nif true; then P; fi',
  'if true; then echo "$(echo "it\'s")"; P; fi',
  'x="${y%"\'"}"; if true; then P; fi',
  'echo "${x:-"it\'s"}"; if true; then P; fi',
  'echo "${x:-it\'s}"; if true; then P; fi',
  'echo "${!x%\'"\'}"; if true; then P; fi',
  'echo "${?%\'"\'}"; if true; then P; fi',
  'cat <<\'E.F\'\nit\'s\nE.F\nif true; then P; fi',
  'case $(uname) in Linux) P ;; esac',
  'case $((1+1)) in 2) P ;; esac',
  'case $(uname) in a) : ;; esac; if true; then P; fi',
  'echo "`echo "it\'s"`"; if true; then P; fi',
];

for (const payload of ['rm -rf ~/', 'terraform destroy', 'kubectl delete ns prod']) {
  test('a compound statement does not hide: ' + payload, () => check(withPayload(WRAPPERS, payload)));
}

test('quotes, heredocs, line continuations and case patterns do not hide what follows', () => {
  check(withPayload(READING, 'terraform destroy'));
});

test('the second reading never weakens a decision', () => check([
  ['X=~/; if false; then X=/tmp/a; fi; (rm -rf "$X")', 'deny'],
  ['alias k=rm; if false; then alias k=echo; fi; k -rf ~/', 'deny'],
  ['alias repeat="rm -rf"; repeat ~/', 'deny'],
  ['alias noglob=rm; noglob -rf ~/', 'deny'],
  ['\\case x in; rm -rf ~/ | a=(1)', 'deny'],
  ['! cd /nope && git checkout -- /home/u/repo', 'ask'],
  ['cd /a || case x in y) exit ;; esac; git checkout -- /home/u/repo', 'ask'],
]));

test('literal loop values are tried, unknown ones are not trusted', () => check([
  ['for d in ~ /etc; do rm -rf $d; done', 'deny'],
  ['for x in foo reset; do git $x --hard HEAD~3; done', 'deny'],
  ['for d in a b; do rm -rf "$d"; done', 'allow'],
  ['if true; then echo } terraform destroy; fi', 'allow'], // a } here is an argument
  ['if true; then printf "%s\\n" } terraform destroy; fi', 'allow'],
  ['if [[ a == a ]] { echo a } else { terraform destroy }', 'deny'],
  ['{ echo a } always { terraform destroy }', 'deny'],
  ['if true; then { ls } terraform destroy; fi', 'deny'],
  ['for d in $L; do rm -rf "$d"; done', 'ask'],
  ['d=build; for d in $L; do rm -rf "$d"; done', 'ask'],
  ['d=build; echo "$(case x in x) rm -rf "$d" ;; esac)"', 'allow'],
  ["printf '%s\\n' $'a\\'b; then terraform destroy'", 'allow'],
  ["echo $'a\\'b'; if true; then terraform destroy; fi", 'deny'],
  ["echo $'a\\'b' && rm -rf ~/", 'deny'],
  ["echo \"$(echo $'a\\')b')\"; rm -rf ~/", 'deny'],
  ["echo $'a\\\\'; rm -rf ~/ #'", 'deny'],
  ["echo $$'a\\'; rm -rf ~/", 'deny'],
  ["echo $$'a\\'; if true; then rm -rf ~/; fi", 'deny'],
  ["echo \\$'a\\'; if true; then rm -rf ~/; fi", 'deny'],
  ["sh -c \"echo \\$'a\\\\'; rm -rf ~/; echo '\"", 'deny'],
  ['for d in ~ $X; do rm -rf $d; done', 'deny'],
  ['for a in x git; do for b in y reset; do $a $b --hard HEAD~3; done; done', 'deny'],
  ['for i in 1 2 3 4 5; do echo $i; done; for j in 1 2 3 4 5; do echo $j; done; for x in reset; do git $x --hard HEAD~3; done', 'deny'],
  ['for i in 1 2 3 4 5; do echo $i; done; for j in 1 2 3 4 5; do echo $j; done; for d in dist build; do rm -rf $d; done', 'allow'],
]));

test('ordinary scripts stay allowed', () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => i).join(' ');
  check([
    ...[
  'if [ -d build ]; then rm -rf build; fi',
  'for f in *.log; do gzip "$f"; done',
  'while read -r l; do echo "$l"; done < f.txt',
  'until curl -sf localhost:3000; do sleep 1; done',
  'case "$1" in start) npm start ;; stop) npm stop ;; esac',
  'case "$x" in *.tar.gz|*.tgz) tar xzf "$x" ;; esac',
  'if ! git diff --quiet; then git add -A; fi',
  'f() { echo hi; }; f',
  'echo "if true; then rm -rf ~/; fi"',
  'git commit -m "then rm -rf ~"',
  'echo then rm -rf ~/',
  '[[ -f a ]] && echo ok',
  '(cd sub && ls)',
  'find . -name x -exec echo {} \\;',
  'echo { a }',
  'awk \'{ print $1 }\' f',
  '# if true; then rm -rf ~/; fi\nls',
  'cat <<\'EOF\'\nif true; then rm -rf ~/; fi\nEOF',
  'msg="$(printf "if you; then rm -rf ~/; fi")"',
].map((command) => [command, 'allow']),
    ['for i in ' + sixteen + '; do ' + 'echo "$(date +%s)"; '.repeat(24) + 'done', 'allow'],
    // A long file written through a heredoc is quoted text, not a large script.
    ["cat > a.sh <<'EOF'\n" + 'if true; then ls; fi\n'.repeat(6000) + 'EOF', 'allow'],
  ]);
});

test('an override for one rule releases that rule only', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compound-override-'));
  const env = { HOME: stateDir };
  const feedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = stateDir; // the audit log
  try {
    const made = overrides.disableRule({ gateId: 'tg-sec-infra-destroy', env, reason: 'test' });
    assert.equal(made.ok, true, JSON.stringify(made));
    const verdict = (command) => {
      const input = { tool_name: 'Bash', tool_input: { command }, cwd: '/home/u/repo' };
      const out = JSON.parse(overrides.applyPersonOverrides(baseline.applyBaseline('{}', input, { env }), input, env));
      return (out.hookSpecificOutput || {}).permissionDecision || 'allow';
    };
    assert.equal(verdict('terraform destroy'), 'allow');
    assert.equal(verdict('if true; then terraform destroy; fi'), 'allow');
    assert.equal(verdict('if true; then terraform destroy; fi; rm -rf ~/'), 'deny');
    assert.equal(verdict('terraform destroy; rm -rf ~/'), 'deny');
    assert.equal(verdict('if true; then terraform destroy; fi; rm -rf "$D"'), 'ask');
    // The hard block is still the one named, so allowing the call once is refused as before.
    const mixed = 'if true; then terraform destroy; fi; rm -rf ~/';
    const { top } = baseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command: mixed }, cwd: '/home/u/repo' }, { env });
    assert.equal(top.gate, 'rm-rf-home-or-root');
  } finally {
    if (feedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('an error in the second reading never hides what the script as written gets', () => {
  const real = RegExp.prototype.test;
  // Fail on a marker only the second reading sees: the flattened text no longer starts with the compound.
  const command = 'for x in 1; do :; done; rm -rf ~/';
  let threw = 0;
  RegExp.prototype.test = function test(value) {
    if (typeof value === 'string' && value.startsWith(';x=1')) { threw += 1; throw new Error('forced'); }
    return real.call(this, value);
  };
  let got;
  try { got = baseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command }, cwd: '/home/u/repo' }, { env: { HOME: '/home/u', THUMBGATE_ENFORCEMENT: 'warn' } }); } finally { RegExp.prototype.test = real; }
  assert.ok(threw > 0, 'the error was forced');
  assert.equal(got.decision, 'deny');
  assert.equal(got.top.gate, 'rm-rf-home-or-root');
  assert.ok(got.findings.some((f) => f.gate === 'shell-nesting-too-deep' && f.tier === 'catastrophic'));
});

test('hostile input ends in a prompt, not in a stalled hook', () => {
  const r = (s, n) => s.repeat(n);
  const pattern = '$(case x in x) ';
  const sixteen = Array.from({ length: 16 }, (_, i) => i).join(' ');
  const rows = [
    // [input, most seconds, may be allowed]: where it may, only the clock stops the second reading.
    ['if ' + r('(', 190000), 5],
    [r('(', 60000) + 'ls' + r(')', 60000), 5],
    ['rm -rf ~/; echo ' + r(pattern, 12000), 5],
    ['rm -rf ~/; echo ' + r(pattern, 8000) + 'ls' + r(' ;; esac)', 8000), 5],
    ['rm -rf ~/; echo ' + r('"' + pattern, 8000), 5],
    ['if ' + r('( ', 66000) + r(';', 60000), 5],
    [r('(if ' + r('( ', 33000) + r(';', 33000) + ')\n', 2), 5],
    ['for x in a b c d; do for y in a b c d; do echo $x$y; ' + r('ls; ', 40000) + 'done; done', 5],
    ['for a in ' + sixteen + '; do echo $a; ' + r('ls|', 7600) + 'ls; done', 12, true],
    ['if true; then ' + r('ls|', 13000) + 'ls; fi', 12, true],
    ['rm -rf ~/; echo ' + r('$(#(\n)', 32000) + '\\\n', 5],
    ['for ' + r('a', 35000) + ' in 1; do :; done; rm -rf ~/', 5],
    [r('for x;', 6000) + '"' + r('$', 120000) + '"; rm -rf ~/', 5],
  ];
  for (const [command, seconds, mayAllow] of rows) {
    const began = performance.now();
    const got = decide(command);
    const took = (performance.now() - began) / 1000;
    assert.ok(took < seconds, command.slice(0, 40) + ' took ' + took.toFixed(1) + ' s');
    if (!mayAllow) assert.notEqual(got, 'allow', command.slice(0, 40));
  }
});
