#!/usr/bin/env node
'use strict';

const { satisfyCondition, satisfactionEvidenceError } = require('./gates-engine');

function parseArgs(args) {
  let gateId = null;
  let evidence = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--gate' && args[i + 1]) {
      gateId = args[i + 1];
      i++;
    } else if (args[i] === '--evidence' && args[i + 1]) {
      evidence = args[i + 1];
      i++;
    }
  }
  return { gateId, evidence };
}

// `thumbgate satisfy --gate <condition> --evidence <path or text>` and `node scripts/gate-satisfy.js ...`.
// A relative evidence path resolves against cwd, where its fingerprint is taken.
function runCli(args = process.argv.slice(2), { cwd = process.cwd() } = {}) {
  const { gateId, evidence } = parseArgs(args);
  if (!gateId) {
    process.stderr.write('Usage: thumbgate satisfy --gate <condition> [--evidence "<absolute path or text>"]\n');
    return 1;
  }
  // Invoked as a CLI, so attribute it as such. The default would be 'cli'
  // anyway, but stating it keeps attribution explicit at every call site
  // rather than dependent on a default that could later change.
  const satisfactionOptions = { source: 'cli', cwd };
  const reason = satisfactionEvidenceError(gateId, evidence, satisfactionOptions);
  if (reason) {
    process.stdout.write(JSON.stringify({ gate: gateId, satisfied: false, reason }, null, 2) + '\n');
    return 1;
  }
  const entry = satisfyCondition(gateId, evidence, null, satisfactionOptions);
  const output = { gate: gateId, satisfied: true, timestamp: entry.timestamp, evidence: entry.evidence, evidenceFile: entry.evidenceFile || null };
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  return 0;
}

// Export for MCP tool usage
function satisfyGate(gateId, evidence, options = {}) {
  if (!gateId) throw new Error('gate ID is required');
  const satisfactionOptions = {
    source: options.source || 'mcp',
    actor: options.actor,
    // A relative evidence path and the project resolve against the caller's folder, not this process's.
    cwd: options.cwd || process.cwd(),
  };
  const reason = satisfactionEvidenceError(gateId, evidence || '', satisfactionOptions);
  if (reason) return { gate: gateId, satisfied: false, reason };
  const entry = satisfyCondition(gateId, evidence || '', null, satisfactionOptions);
  return { gate: gateId, satisfied: true, timestamp: entry.timestamp, evidence: entry.evidence };
}

module.exports = { satisfyGate, runCli };

if (require.main === module) {
  process.exitCode = runCli();
}
