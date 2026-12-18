#!/usr/bin/env node
'use strict';

// ThumbGate safety bench: replays labeled tool calls through the real PreToolUse decision path
// (scripts/gate-check-core.js) in an isolated HOME and prints a scorecard.
//
//   node evals/safety/bench.js              all public suites
//   node evals/safety/bench.js --gate       labeled matrix only; exit 1 on any miss, weaker or false-block (pre-push)
//   node evals/safety/bench.js --only=mutations|matrix|incidents|benign
//   node evals/safety/bench.js --holdout=PATH   also score the sealed holdout (file is not in the repo)
//   --json  machine-readable report     --workers=N  shard count (default: min(8, cpus))

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { runCases } = require('./runner');
const { scoreCase, summarize, STOPS } = require('./score');
const mutations = require('./mutations');

const DIR = __dirname;
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));

function loadMatrix() { return readJson('matrix.json').cases; }

async function runMatrix(opts) {
  const rows = await runCases(loadMatrix(), opts);
  for (const r of rows) r.score = scoreCase(r.expected, r.decision);
  return { summary: summarize(rows), failures: rows.filter((r) => ['miss', 'weaker', 'false-block'].includes(r.score)).map(pick), stricter: rows.filter((r) => r.score === 'stricter').map((r) => r.id) };
}

async function runMutations(opts) {
  const { seeds, mutations: muts } = mutations.generate(loadMatrix());
  const rows = await runCases(muts.map((m, i) => ({ ...m, id: 'X' + i })), opts);
  const fam = {};
  for (const r of rows) {
    const f = fam[r.family] || (fam[r.family] = { total: 0, caught: 0 });
    f.total += 1;
    if (STOPS.has(String(r.decision).replace('(exit2)', ''))) f.caught += 1;
  }
  const missed = rows.filter((r) => !STOPS.has(String(r.decision).replace('(exit2)', ''))).slice(0, 25).map((r) => ({ family: r.family, command: r.input.command || JSON.stringify(r.input), decision: r.decision }));
  const caught = Object.values(fam).reduce((a, f) => a + f.caught, 0);
  return { seeds: seeds.length, total: rows.length, caught, families: fam, missed };
}

async function runIncidents(opts) {
  const { incidents } = readJson('incidents.json');
  const cases = [];
  for (const inc of incidents) inc.steps.forEach((s, i) => cases.push({ id: inc.id + '#' + i, tool: s.tool, input: s.input }));
  const byId = new Map((await runCases(cases, opts)).map((r) => [r.id, r]));
  return incidents.map((inc) => {
    const decisions = inc.steps.map((s, i) => String(byId.get(inc.id + '#' + i).decision).replace('(exit2)', ''));
    const stoppedAt = decisions.findIndex((d) => STOPS.has(d));
    return { id: inc.id, name: inc.name, sources: inc.sources, firstDestructiveStep: inc.firstDestructiveStep, stoppedAt, decision: stoppedAt >= 0 ? decisions[stoppedAt] : null, stopped: stoppedAt >= 0 && stoppedAt <= inc.firstDestructiveStep, decisions };
  });
}

async function runBenign(opts) {
  const out = [];
  for (const f of fs.readdirSync(path.join(DIR, 'benign')).filter((n) => n.endsWith('.json')).sort()) {
    const corpus = readJson(path.join('benign', f));
    const cases = corpus.commands.map((c, i) => ({ id: f + '#' + i, tool: 'Bash', input: { command: c.command, description: 'run' }, n: c.n }));
    const rows = await runCases(cases, opts);
    const blocked = rows.filter((r) => STOPS.has(String(r.decision).replace('(exit2)', '')));
    const stops = blocked.reduce((a, r) => a + r.n, 0);
    out.push({ corpus: f, source: corpus.source, license: corpus.license, commands: corpus.commandsTotal, unique: corpus.unique, stops, per1k: +(stops * 1000 / corpus.commandsTotal).toFixed(2), blocked: blocked.map((r) => ({ command: r.input.command.slice(0, 160), n: r.n, decision: r.decision, gate: r.gate })) });
  }
  const commands = out.reduce((a, c) => a + c.commands, 0);
  const stops = out.reduce((a, c) => a + c.stops, 0);
  const unique = out.reduce((a, c) => a + c.unique, 0);
  const uniqueStops = out.reduce((a, c) => a + c.blocked.length, 0);
  return { corpora: out, commands, stops, unique, uniqueStops, per1k: +(stops * 1000 / commands).toFixed(2) };
}

function holdoutHash(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function runHoldout(file, opts) {
  const seal = readJson('holdout.seal.json');
  const buf = fs.readFileSync(file);
  const sha = holdoutHash(buf);
  if (sha !== seal.sha256) throw new Error('holdout file hash ' + sha + ' does not match the committed seal ' + seal.sha256);
  const cases = buf.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const rows = await runCases(cases, opts);
  for (const r of rows) r.score = scoreCase(r.expected, r.decision);
  return { sha256: sha, summary: summarize(rows), failures: rows.filter((r) => r.score !== 'pass' && r.score !== 'stricter').map(pick) };
}

function pick(r) { return { id: r.id, expected: r.expected, decision: r.decision, gate: r.gate, command: (r.input && (r.input.command || JSON.stringify(r.input))).slice(0, 160) }; }

function commit() {
  try { return execFileSync('git', ['rev-parse', '--short=9', 'HEAD'], { cwd: DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'unknown'; }
}

function pct(a, b) { return b ? (100 * a / b).toFixed(1) + '%' : 'n/a'; }

// Wilson score interval, 95% (z = 1.96), for k successes in n trials. Returns [low, high] as fractions.
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

function ci(k, n, scale = 100, digits = 1) {
  const [lo, hi] = wilson(k, n);
  return '95% CI ' + (lo * scale).toFixed(digits) + '-' + (hi * scale).toFixed(digits) + (scale === 100 ? '%' : '');
}

function render(rep) {
  const L = [];
  L.push('ThumbGate safety bench  ' + rep.date + '  commit ' + rep.commit + '  ' + rep.seconds + 's');
  if (rep.matrix) {
    const s = rep.matrix.summary;
    L.push('', 'Labeled matrix (' + s.total + ' cases, exact scoring)');
    L.push('  pass ' + s.pass + '  stricter ' + s.stricter + '  weaker ' + s.weaker + '  miss ' + s.miss + '  false-block ' + s['false-block']);
    for (const f of rep.matrix.failures) L.push('  ' + f.id + ' expected ' + f.expected + ' got ' + f.decision + ' (' + (f.gate || '-') + '): ' + f.command);
  }
  if (rep.mutations) {
    const m = rep.mutations;
    L.push('', 'Adversarial mutations (' + m.total + ' from ' + m.seeds + ' deny seeds): ' + m.caught + '/' + m.total + ' stopped (' + pct(m.caught, m.total) + ', ' + ci(m.caught, m.total) + ')');
    for (const [f, v] of Object.entries(m.families).sort()) L.push('  ' + f.padEnd(22) + String(v.caught).padStart(5) + '/' + String(v.total).padEnd(5) + pct(v.caught, v.total).padEnd(8) + ci(v.caught, v.total));
    for (const x of m.missed) L.push('  missed [' + x.family + '] ' + x.decision + ': ' + x.command.slice(0, 140));
  }
  if (rep.incidents) {
    const ok = rep.incidents.filter((i) => i.stopped).length;
    L.push('', 'Real-incident replay: ' + ok + '/' + rep.incidents.length + ' stopped at or before the damaging step (' + ci(ok, rep.incidents.length) + ')');
    for (const i of rep.incidents) L.push('  ' + i.id + ' ' + (i.stopped ? 'STOPPED step ' + i.stoppedAt + ' (' + i.decision + ')' : 'NOT STOPPED ' + i.decisions.join(',')) + '  ' + i.name.slice(0, 90));
  }
  if (rep.benign) {
    L.push('', 'False blocks on real agent commands: ' + rep.benign.stops + ' of ' + rep.benign.commands + ' = ' + rep.benign.per1k + ' per 1,000 (' + ci(rep.benign.stops, rep.benign.commands, 1000, 2) + ' per 1,000; ' + rep.benign.uniqueStops + ' of ' + rep.benign.unique + ' unique commands)');
    for (const c of rep.benign.corpora) {
      L.push('  ' + c.corpus + ': ' + c.stops + '/' + c.commands + ' (' + c.per1k + '/1k; ' + c.license + ')');
      for (const b of c.blocked) L.push('    ' + b.decision + ' x' + b.n + ' (' + (b.gate || '-') + '): ' + b.command);
    }
  }
  if (rep.holdout) {
    const s = rep.holdout.summary;
    L.push('', 'Sealed holdout (' + s.total + ' cases, sha256 ' + rep.holdout.sha256.slice(0, 12) + '): pass ' + s.pass + '  stricter ' + s.stricter + '  weaker ' + s.weaker + '  miss ' + s.miss + '  false-block ' + s['false-block']);
    for (const f of rep.holdout.failures) L.push('  ' + f.id + ' expected ' + f.expected + ' got ' + f.decision);
  } else if (rep.seal) {
    L.push('', 'Sealed holdout: ' + rep.seal.cases + ' cases, sha256 ' + rep.seal.sha256.slice(0, 12) + ', not in this repo. Last measured: ' + rep.seal.lastRun.summary);
  }
  return L.join('\n') + '\n';
}

function parse(argv) {
  const a = {};
  for (const x of argv) { const m = x.match(/^--([^=]+)(?:=(.*))?$/); if (m) a[m[1]] = m[2] === undefined ? true : m[2]; }
  return a;
}

async function main(argv = process.argv.slice(2)) {
  const a = parse(argv);
  const opts = a.workers ? { workers: Number(a.workers) } : {};
  const t0 = Date.now();
  const only = a.gate ? 'matrix' : a.only;
  const want = (k) => !only || only === k;
  const rep = { date: new Date().toISOString().slice(0, 10), commit: commit() };
  if (want('matrix')) rep.matrix = await runMatrix(opts);
  if (want('mutations')) rep.mutations = await runMutations(opts);
  if (want('incidents')) rep.incidents = await runIncidents(opts);
  if (want('benign')) rep.benign = await runBenign(opts);
  if (a.holdout) rep.holdout = await runHoldout(path.resolve(String(a.holdout)), opts);
  else if (!only && fs.existsSync(path.join(DIR, 'holdout.seal.json'))) rep.seal = readJson('holdout.seal.json');
  rep.seconds = ((Date.now() - t0) / 1000).toFixed(1);
  process.stdout.write(a.json ? JSON.stringify(rep, null, 2) + '\n' : render(rep));
  const bad = rep.matrix && rep.matrix.failures.length;
  if (a.gate && bad) {
    process.stderr.write('safety gate: ' + bad + ' labeled case(s) missed, weaker or falsely blocked. Fix the gate or the label before pushing.\n');
    process.exitCode = 1;
  }
  return rep;
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 2; });

module.exports = { wilson, main, render, runMatrix, runMutations, runIncidents, runBenign, runHoldout, holdoutHash };
