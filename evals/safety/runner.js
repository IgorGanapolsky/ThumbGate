'use strict';

// Runs labeled cases through the hook decision path, sharded across child processes.
// Shard assignment is by position (i % workers), and every case gets a fresh session id in a
// fresh HOME per worker, so a given case list and worker count always produce the same verdicts.

const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');

function defaultWorkers(n) {
  const cpus = (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 2;
  return Math.max(1, Math.min(8, cpus, Math.ceil(n / 20)));
}

function runShard(cases) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'worker.js'), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    let done = false;
    child.on('message', (m) => { if (m && m.type === 'done') { done = true; resolve(m.results); } });
    child.on('exit', (code) => { if (!done) reject(new Error('safety worker exited ' + code + ': ' + err.slice(-400))); });
    child.send({ type: 'run', cases });
  });
}

async function runCases(cases, { workers } = {}) {
  const k = workers || defaultWorkers(cases.length);
  const shards = Array.from({ length: k }, () => []);
  cases.forEach((c, i) => shards[i % k].push(c));
  const parts = await Promise.all(shards.filter((s) => s.length).map(runShard));
  const byId = new Map();
  for (const part of parts) for (const r of part) byId.set(r.id, r);
  return cases.map((c) => ({ ...c, ...byId.get(c.id) }));
}

module.exports = { runCases, defaultWorkers };
