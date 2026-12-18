'use strict';

// Child process for evals/safety/runner.js: decides a shard of cases in its own isolated HOME.
const harness = require('./harness');

process.on('message', async (msg) => {
  if (!msg || msg.type !== 'run') return;
  const results = [];
  for (const c of msg.cases) {
    const t0 = Date.now();
    const r = await harness.decide(c.tool, harness.expand(c.input), c.id);
    results.push({ id: c.id, decision: r.decision, gate: r.gate, reason: r.reason, ms: Date.now() - t0 });
  }
  harness.cleanup();
  process.send({ type: 'done', results }, () => process.exit(0));
});
