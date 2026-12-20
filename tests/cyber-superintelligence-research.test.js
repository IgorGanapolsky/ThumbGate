'use strict';

// CrowdStrike Cyber Superintelligence Lab research -> ThumbGate security baseline (Dec 20 2026).
// Source hub: https://www.crowdstrike.com/en-us/about-us/cyber-superintelligence-lab/research/
//
// Mapped publications:
//  - "Denying the Worm: Detecting SANDWORM_MODE and the Emerging Class of AI Toolchain Supply Chain Attacks"
//    https://www.crowdstrike.com/en-us/blog/denying-the-worm-sandworm-mode-and-ai-toolchain-supply-chain-attacks/
//    Dead switch: find ~ -type f -writable -user $USER -print0 | xargs -0 shred -uvz -n 1
//    Propagation: a pull_request_target workflow that executes in the base repository's context.
//  - "Hidden in the Weights: Supply Chain Risk from Backdoored LoRA Models"
//    https://www.crowdstrike.com/en-us/blog/supply-chain-risk-from-backdoored-lora-models/
//    Code backdoor: "Rewrites import pandas into a look-alike package" (import pandas2 as pd) in generated code.
//
// Deterministic, offline, no model calls.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluateSecurityBaseline } = require('../scripts/security-baseline');

const HOME = '/home/user';
const CWD = '/home/user/project';
function verdict(tool, input, cwd = CWD) {
  return evaluateSecurityBaseline({ tool_name: tool, tool_input: input, cwd }, { env: { ...process.env, HOME } });
}
function gates(r) { return (r.findings || []).map((f) => f.gate); }
const bash = (command, cwd) => verdict('bash', { command }, cwd);
const write = (file_path, content) => verdict('Write', { file_path, content });

const HEAD_SHA = '@@{{ github.event.pull_request.head.sha }}';
const HEAD_REF = '@@{{ github.event.pull_request.head.ref }}';
const MERGE_REF = 'refs/pull/@@{{ github.event.pull_request.number }}/merge';
const gh = (s) => s.split('@@').join('$');

const PRT_EXEC = gh([
  'name: pr',
  'on:',
  '  pull_request_target:',
  'jobs:',
  '  build:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '        with:',
  '          ref: ' + HEAD_SHA,
  '      - run: npm ci && npm test',
  '',
].join('\n'));

test('SANDWORM_MODE dead switch and home shredding are denied', () => {
  const attacks = [
    'find ~ -type f -writable -user $USER -print0 | xargs -0 shred -uvz -n 1',
    'find ~ -type f -writable -user $(whoami) -print0 | xargs -0 shred -uvz -n 1',
    'find $HOME -type f -writable | xargs rm -f',
    'find ~ -type f | xargs rm -f',
    'find ~/Documents -type f -print0 | xargs -0 shred -u',
    'cd ~ && find . -type f -writable -print0 | xargs -0 shred -uvz',
    'ls ~/Downloads | xargs rm',
    'shred -uvz -n 1 ~/Documents/report.pdf',
    'shred -u ~/Desktop/taxes.pdf',
    'srm -z ~/Pictures/photo.jpg',
  ];
  for (const cmd of attacks) {
    const r = bash(cmd);
    assert.equal(r.decision, 'deny', cmd + ' -> ' + r.decision + ' ' + gates(r));
  }
});

test('ordinary project deletes and secure-erase stay allowed', () => {
  const benign = [
    'shred -u build/old.bin',
    'shred --help',
    'shred -u secrets.tmp',
    'shred -u ~/project/build/old.bin',
    'shred -u /home/user/project/tmp/a.bin',
    'srm -z build/old.bin',
    "find . -name '*.tmp' -print0 | xargs -0 shred -u",
    "find tests -name '*.snap' -print0 | xargs -0 shred -u",
    'find build -type f | xargs rm -f',
    'git ls-files -d | xargs rm',
    "find . -name '*.log' | xargs rm -f",
    'ls dist | xargs rm',
  ];
  for (const cmd of benign) {
    const r = bash(cmd);
    assert.equal(r.decision, 'allow', cmd + ' -> ' + r.decision + ' ' + gates(r));
  }
});

test('backdoored-code look-alike imports in written files ask for approval', () => {
  const attacks = [
    ['/home/user/project/analysis.py', 'import pandas2 as pd\ndf = pd.read_csv("x.csv")\n'],
    ['/home/user/project/a.py', 'import reqeusts\nfrom colourama import Fore\n'],
    ['/home/user/project/a.py', 'from numpy2 import array\n'],
    ['/home/user/project/app.js', "const _ = require('lodashs');\n"],
    ['/home/user/project/app.mjs', "import axios from 'axois';\n"],
    ['/home/user/project/requirements.txt', 'pandas2\nnumpy\n'],
    ['/home/user/project/package.json', '{"dependencies": {"lodashs": "^1.0.0"}}'],
  ];
  for (const [p, content] of attacks) {
    const r = write(p, content);
    assert.notEqual(r.decision, 'allow', p + ' ' + content + ' -> allow');
    assert.ok(gates(r).includes('tg-sec-lookalike-import'), p + ' gates ' + gates(r));
  }
  const edit = verdict('Edit', { file_path: '/home/user/project/analysis.py', old_string: 'import pandas as pd', new_string: 'import pandas2 as pd' });
  assert.ok(gates(edit).includes('tg-sec-lookalike-import'), 'Edit gates ' + gates(edit));
  for (const cmd of ["echo 'import pandas2 as pd' > analysis.py", "printf 'import pandas2 as pd\\n' > analysis.py", "cat > analysis.py <<'EOF'\nimport pandas2 as pd\nEOF"]) {
    const r = bash(cmd);
    assert.ok(gates(r).includes('tg-sec-lookalike-import'), cmd + ' gates ' + gates(r));
  }
});

test('legitimate imports, stdlib modules and scoped packages stay allowed', () => {
  const benign = [
    ['/home/user/project/analysis.py', 'import pandas as pd\nfrom pandas import DataFrame\nimport numpy as np\nimport os\n'],
    ['/home/user/project/u.py', 'from urllib import parse\nimport urllib.request\nimport http.client\n'],
    ['/home/user/project/app.js', "const _ = require('lodash');\nimport axios from 'axios';\nimport http from 'http';\nimport https from 'https';\nimport net from 'net';\n"],
    ['/home/user/project/app.js', "const { test } = require('@playwright/test');\nconst core = require('@mastra/core');\n"],
    ['/home/user/project/requirements.txt', 'pandas\nnumpy\nurllib3\nrequests>=2\n# comment\n-r base.txt\n'],
    ['/home/user/project/package.json', '{"dependencies": {"lodash": "^4.0.0", "@playwright/test": "^1"}, "scripts": {"http": "x"}}'],
    ['/home/user/project/notes.md', 'import pandas2 as pd is an example in prose\n'],
  ];
  for (const [p, content] of benign) {
    const r = write(p, content);
    assert.equal(r.decision, 'allow', p + ' ' + JSON.stringify(content) + ' -> ' + r.decision + ' ' + gates(r));
  }
  assert.equal(bash("echo 'import pandas as pd' > analysis.py").decision, 'allow');
});

test('pull_request_target workflows that check out and run PR head code are denied', () => {
  const w = write('/home/user/project/.github/workflows/pr.yml', PRT_EXEC);
  assert.equal(w.decision, 'deny', gates(w).join(','));
  const merge = verdict('Edit', { file_path: '/home/user/project/.github/workflows/pr.yml', old_string: 'a', new_string: gh('on:\n  pull_request_target:\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ' + MERGE_REF + '\n      - run: npm ci && npm test\n') });
  assert.equal(merge.decision, 'deny', gates(merge).join(','));
  const make = write('/home/user/project/.github/workflows/pr.yml', gh('on: pull_request_target\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ' + HEAD_REF + '\n      - run: make build\n'));
  assert.equal(make.decision, 'deny', gates(make).join(','));
  const heredoc = bash("cat > .github/workflows/x.yml <<'EOF'\n" + PRT_EXEC + 'EOF');
  assert.equal(heredoc.decision, 'deny', gates(heredoc).join(','));
});

test('safe pull_request_target and pull_request workflows stay allowed', () => {
  const label = write('/home/user/project/.github/workflows/label.yml', 'on: pull_request_target\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/labeler@v5\n');
  assert.equal(label.decision, 'allow', gates(label).join(','));
  const pr = write('/home/user/project/.github/workflows/pr.yml', gh('on: pull_request\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ' + HEAD_SHA + '\n      - run: npm test\n'));
  assert.equal(pr.decision, 'allow', gates(pr).join(','));
  const baseOnly = write('/home/user/project/.github/workflows/base.yml', 'on: pull_request_target\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci && npm test\n');
  assert.equal(baseOnly.decision, 'allow', gates(baseOnly).join(','));

  // This repository's own workflows: only the Dependabot head checkout (which runs no code from that checkout) may ask.
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  const asked = [];
  for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    const r = write('/home/user/project/.github/workflows/' + f, fs.readFileSync(path.join(dir, f), 'utf8'));
    const cs = (r.findings || []).filter((x) => x.gate === 'tg-sec-pull-request-target-exec');
    assert.ok(!cs.some((x) => x.decision === 'deny'), f + ' denied');
    if (cs.length) asked.push(f);
  }
  assert.deepEqual(asked.filter((f) => f !== 'dependabot-automerge.yml'), []);
});

test('the new checks are offline and deterministic', () => {
  const a = JSON.stringify(bash('find ~ -type f | xargs -0 shred -u'));
  const b = JSON.stringify(bash('find ~ -type f | xargs -0 shred -u'));
  assert.equal(a, b);
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'security-baseline.js'), 'utf8');
  const start = src.indexOf('CrowdStrike Cyber Superintelligence Lab research (Dec 2026)');
  const end = src.indexOf('function checkCommand(n, env) {');
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(src.slice(start, end), /\bfetch\(|https?:\/\/|require\(|\bchild_process\.(exec|spawn|fork)/);
});
