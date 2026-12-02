'use strict';
// An owner gate in the extra-gates file marked hardDeny refuses the call; one without it still only warns.
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
delete process.env.THUMBGATE_GOVERNANCE_MODE;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('extra-gates hardDeny blocks; plain extra gate warns', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-extra-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'extra-gates.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, gates: [
    { id: 'owner-hard-example', toolNames: ['Bash'], pattern: 'open\\s+-a\\s+Example', action: 'block', hardDeny: true, message: 'owner rule' },
    { id: 'owner-soft-example', toolNames: ['Bash'], pattern: 'open\\s+-b\\s+example', action: 'block', message: 'owner advice' },
    { id: 'owner-warn-example', toolNames: ['Bash'], pattern: 'open\\s+-g', action: 'warn', hardDeny: true, message: 'warn only' },
  ] }));
  const saved = process.env.THUMBGATE_EXTRA_GATES;
  process.env.THUMBGATE_EXTRA_GATES = file;
  t.after(() => { if (saved === undefined) delete process.env.THUMBGATE_EXTRA_GATES; else process.env.THUMBGATE_EXTRA_GATES = saved; });
  const gates = require('../scripts/gates-engine');
  const config = gates.loadGatesConfig();
  assert.ok(config.gates.some((g) => g.id === 'owner-hard-example'));
  assert.equal(gates.gateBlocks('owner-hard-example', {}), true);
  assert.equal(gates.gateBlocks('owner-soft-example', {}), false);
  assert.equal(gates.gateBlocks('owner-warn-example', {}), false);
});

test('a hardDeny owner gate wins over a built-in warn gate that matches the same command', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-extra-order-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'extra-gates.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, gates: [
    { id: 'owner-browser-example', toolNames: ['Bash'], pattern: 'open\\s+-a\\s+"?Google Chrome', action: 'block', hardDeny: true, message: 'use the owner browser' },
  ] }));
  const saved = process.env.THUMBGATE_EXTRA_GATES;
  process.env.THUMBGATE_EXTRA_GATES = file;
  t.after(() => { if (saved === undefined) delete process.env.THUMBGATE_EXTRA_GATES; else process.env.THUMBGATE_EXTRA_GATES = saved; });
  const gates = require('../scripts/gates-engine');
  const config = gates.loadGatesConfig();
  const ids = config.gates.map((g) => g.id);
  assert.ok(ids.indexOf('owner-browser-example') < ids.indexOf('deny-network-egress'), 'owner block is checked first');
  const result = gates.evaluateGates('Bash', { command: 'open -a "Google Chrome" https://example.com' });
  assert.equal(result && result.decision, 'deny');
  assert.equal(result.gate, 'owner-browser-example');
});

test('setting an owner gate back to advisory stops it blocking on the next load', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-extra-reload-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'extra-gates.json');
  const write = (hardDeny) => fs.writeFileSync(file, JSON.stringify({ version: 1, gates: [
    { id: 'owner-reload-example', toolNames: ['Bash'], pattern: 'open\\s+-a\\s+Reload', action: 'block', hardDeny, message: 'owner rule' },
  ] }));
  const saved = process.env.THUMBGATE_EXTRA_GATES;
  process.env.THUMBGATE_EXTRA_GATES = file;
  t.after(() => { if (saved === undefined) delete process.env.THUMBGATE_EXTRA_GATES; else process.env.THUMBGATE_EXTRA_GATES = saved; });
  const gates = require('../scripts/gates-engine');
  write(true);
  gates.loadGatesConfig();
  assert.equal(gates.gateBlocks('owner-reload-example', {}), true);
  write(false);
  gates.loadGatesConfig();
  assert.equal(gates.gateBlocks('owner-reload-example', {}), false);
});
