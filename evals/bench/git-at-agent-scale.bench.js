#!/usr/bin/env node
'use strict';

// Reproducible timings for the "Git at Agent Scale" blog post (public/blog/git-at-agent-scale.html).
//
//   node evals/bench/git-at-agent-scale.bench.js          # table
//   node evals/bench/git-at-agent-scale.bench.js --json   # machine-readable
//
// Builds a throwaway git repo in the OS temp dir (2,000 tracked files, one dirty, one staged), then times:
//   1. the two git subprocesses a repo-state check needs (status --porcelain + diff --cached --name-only);
//   2. GitFastCache.getRepoState on a cache hit (src/git-fast-cache.js);
//   3. GitFastCache.getRepoState on a cache miss (it runs the same two subprocesses, plus reads HEAD);
//   4. routeSessionWorktree over 8 worktrees (src/rendezvous-router.js);
//   5. evaluateHashAnchoredEdit on a 3,000-line file (src/hash-anchored-edit.js).
// Reports the median and p95 of each. Nothing outside the temp dir is touched.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { GitFastCache } = require(path.join(ROOT, 'src', 'git-fast-cache'));
const { routeSessionWorktree } = require(path.join(ROOT, 'src', 'rendezvous-router'));
const { evaluateHashAnchoredEdit, computeChunkHash } = require(path.join(ROOT, 'src', 'hash-anchored-edit'));

const FILES = 2000;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-git-agent-scale-'));
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.email', 'bench@example.invalid'], dir);
  git(['config', 'user.name', 'bench'], dir);
  git(['config', 'core.hooksPath', path.join(dir, '.git', 'no-hooks')], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  for (let i = 0; i < FILES; i += 1) {
    const sub = path.join(dir, 'src', `m${i % 40}`);
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `f${i}.js`), `module.exports = ${i};\n`);
  }
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  fs.writeFileSync(path.join(dir, 'src', 'm0', 'f0.js'), 'module.exports = -1;\n');
  fs.writeFileSync(path.join(dir, 'staged.js'), 'module.exports = 1;\n');
  git(['add', 'staged.js'], dir);
  return dir;
}

function time(fn, runs) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const start = process.hrtime.bigint();
    fn(i);
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const at = (q) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))];
  return { runs, medianMs: at(0.5), p95Ms: at(0.95) };
}

function run() {
  const repo = makeRepo();
  try {
    const results = {};
    results.subprocess = time(() => {
      git(['status', '--porcelain'], repo);
      git(['diff', '--cached', '--name-only'], repo);
    }, 50);

    const warm = new GitFastCache({ ttlMs: 60_000 });
    warm.getRepoState(repo);
    results.cacheHit = time(() => warm.getRepoState(repo), 2000);

    results.cacheMiss = time(() => new GitFastCache({ ttlMs: 60_000 }).getRepoState(repo), 50);

    const worktrees = Array.from({ length: 8 }, (_, i) => `.claude/worktrees/agent-${i}`);
    results.rendezvous = time((i) => routeSessionWorktree(repo, `session-${i}`, worktrees), 20000);

    const big = path.join(repo, 'big.js');
    const lines = Array.from({ length: 3000 }, (_, i) => `const v${i} = ${i};`);
    fs.writeFileSync(big, lines.join('\n'));
    const target = lines.slice(1500, 1510).join('\n');
    const expectedHash = computeChunkHash(target);
    results.hashAnchor = time(() => evaluateHashAnchoredEdit({ filePath: big, targetContent: target, expectedHash }), 2000);

    const warmState = warm.getRepoState(repo);
    return {
      measuredAt: new Date().toISOString(),
      node: process.version,
      git: git(['--version'], repo).trim(),
      platform: `${os.platform()} ${os.arch()}`,
      cpu: (os.cpus()[0] && os.cpus()[0].model) || 'unknown',
      trackedFiles: FILES,
      sanity: { isDirty: warmState.isDirty, stagedFiles: warmState.stagedFiles },
      results,
    };
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const out = run();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    console.log(`${out.platform} · ${out.cpu} · ${out.node} · ${out.git} · ${out.trackedFiles} tracked files`);
    for (const [name, r] of Object.entries(out.results)) {
      console.log(`${name.padEnd(12)} median ${r.medianMs.toFixed(3)} ms   p95 ${r.p95Ms.toFixed(3)} ms   (${r.runs} runs)`);
    }
    console.log(`sanity: isDirty=${out.sanity.isDirty} staged=${out.sanity.stagedFiles.join(',')}`);
  }
}

module.exports = { run };
