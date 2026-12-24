'use strict';
// Starts two hooks at the same moment on a machine with no runtime, N times, and counts how often both install.
// Usage: node race.js <repo>/scripts/install-shim.js <rounds> [hooks per round]
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [, , shimModule, roundsArg = '200', hooksArg = '2'] = process.argv;
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-race-'));
const bin = path.join(base, 'fakebin');
fs.mkdirSync(bin);
const real = crypto.createHash('sha256').update('tarball\n').digest('hex');
fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nout=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; https://*) url="$1";; esac; shift; done\ncase "$url" in *latest.txt) echo "99.0.0 ${real}" > "$out";; *.sha256) echo "${real}" > "$out";; *) echo tarball > "$out";; esac\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "$1" >> "$HOME/npm-calls"\nwhile [ $# -gt 0 ]; do case "$1" in --prefix) d="$2"; shift;; esac; shift; done\nsleep 0.3\nmkdir -p "$d/node_modules/.bin" "$d/node_modules/thumbgate/node_modules/better-sqlite3"\necho '{"name":"thumbgate"}' > "$d/node_modules/thumbgate/package.json"\necho "module.exports = class { close() {} };" > "$d/node_modules/thumbgate/node_modules/better-sqlite3/index.js"\nprintf '#!/bin/sh\\necho runtime-ran\\n' > "$d/node_modules/.bin/thumbgate"; chmod +x "$d/node_modules/.bin/thumbgate"\n`, { mode: 0o755 });
function hook(shim, env) {
  return new Promise((resolve) => {
    const child = spawn(process.env.RACE_BASH || 'bash', [shim, 'gate-check'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, ran: /runtime-ran/.test(out), err }));
  });
}
(async () => {
  const seen = { rounds: 0, twoInstalls: 0, hookWithoutRuntime: 0, nestedRuntime: 0, lockLeft: 0, stageLeft: 0 };
  const errors = new Set();
  for (let i = 0; i < Number(roundsArg); i += 1) {
    const home = path.join(base, `h${i}`);
    fs.mkdirSync(home);
    process.env.HOME = home; process.env.USERPROFILE = home;
    delete require.cache[require.resolve(path.resolve(shimModule))];
    const shim = require(path.resolve(shimModule)).installShim();
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, THUMBGATE_SHIM_WAIT_SECS: '8' };
    const results = await Promise.all(Array.from({ length: Number(hooksArg) }, () => hook(shim, env)));
    const tg = path.join(home, '.thumbgate');
    const calls = fs.readFileSync(path.join(home, 'npm-calls'), 'utf8').trim().split('\n').length;
    seen.rounds += 1;
    if (calls > 1) seen.twoInstalls += 1;
    if (results.some((r) => !r.ran)) { seen.hookWithoutRuntime += 1; results.filter((r) => !r.ran).forEach((r) => errors.add(`${r.code} ${r.err.slice(0, 300)}`)); }
    if (fs.existsSync(path.join(tg, 'runtime', 'rt'))) seen.nestedRuntime += 1;
    if (fs.existsSync(path.join(tg, 'channel-install.lockfile'))) seen.lockLeft += 1;
    if (fs.readdirSync(tg).some((n) => n.startsWith('shim-stage'))) seen.stageLeft += 1;
  }
  console.log(JSON.stringify(seen));
  for (const e of errors) console.log(`hook without runtime: ${e}`);
  fs.rmSync(base, { recursive: true, force: true });
})();
