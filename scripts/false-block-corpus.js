#!/usr/bin/env node
'use strict';
// False-block measurement on a large, realistic, public safe corpus: every shell command this repository itself
// documents or runs (package.json scripts, GitHub workflow `run:` steps, fenced shell blocks in markdown, *.sh lines).
// The fixed corpus has ~100 hand-written safe commands; this has thousands, written by many people for real work.
// Lines that are prose or test fixtures are in there too, so the denials are classified by gate, not all "false".
//
//   node scripts/false-block-corpus.js [--json] [--write-baseline]
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeJudge } = require('./fuzz-hard-blocks');

const ROOT = path.join(__dirname, '..');

function harvest() {
  const files = execFileSync('git', ['ls-files'], { cwd: ROOT, maxBuffer: 1e8 }).toString().split('\n').filter(Boolean).sort();
  const cmds = new Set();
  const add = (c) => {
    const t = String(c).trim().replace(/\s+\\\n\s*/g, ' ');
    if (t && t.length < 400 && !t.startsWith('#') && !t.includes('${{')) cmds.add(t);
  };
  for (const f of files) {
    if (/node_modules|package-lock|^vendor\//.test(f)) continue;
    let t;
    try { t = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
    if (t.length > 2e6) continue;
    if (f === 'package.json') { try { Object.values(JSON.parse(t).scripts || {}).forEach(add); } catch { /* skip */ } }
    if (/\.ya?ml$/.test(f)) for (const m of t.matchAll(/^\s*(?:-\s+)?run:\s*(.+)$/gm)) if (!/^[|>]/.test(m[1])) add(m[1].replace(/^['"]|['"]$/g, ''));
    if (/\.md$/.test(f)) for (const m of t.matchAll(/```(?:bash|sh|shell|zsh|console)\n([\s\S]*?)```/g)) for (const l of m[1].split('\n')) add(l.replace(/^\$\s+/, ''));
    if (/\.sh$/.test(f)) for (const l of t.split('\n')) if (l.trim() && !/^\s*(#|if|fi|then|else|done|do|case|esac|\})/.test(l) && l.length < 200 && !/[({]\s*$/.test(l)) add(l);
  }
  return [...cmds].sort();
}

async function measure() {
  const judge = await makeJudge();
  const { evaluateGateCheck } = require('./gate-check-core');
  const corpus = harvest();
  const byGate = {};
  const denied = [];
  for (const command of corpus) {
    const p = JSON.parse(await evaluateGateCheck({ tool_name: 'Bash', tool_input: { command } }, { env: process.env }));
    const hso = p.hookSpecificOutput || {};
    if (!(p.decision === 'block' || hso.permissionDecision === 'deny')) continue;
    const reason = String(p.reason || hso.permissionDecisionReason || '');
    const gate = (reason.match(/\[GATE:([^\]]+)\]/) || [])[1] || 'unknown';
    byGate[gate] = (byGate[gate] || 0) + 1;
    denied.push({ gate, command: command.slice(0, 160) });
  }
  void judge;
  return { total: corpus.length, denied: denied.length, rate: +(100 * denied.length / corpus.length).toFixed(2), byGate, deniedCommands: denied };
}

if (require.main === module) {
  measure().then((r) => {
    if (process.argv.includes('--write-baseline')) {
      const { deniedCommands, ...rest } = r;
      fs.writeFileSync(path.join(ROOT, 'config', 'evals', 'false-block-baseline.json'), JSON.stringify({ schema: 'thumbgate.false-block-baseline/1', measuredOn: new Date().toISOString().slice(0, 10), ...rest, note: 'Denied command text is not stored: several are documentation lines that contain example key formats.' }, null, 1) + '\n');
    }
    if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(r, null, 1) + '\n');
    else {
      console.log(`false-block corpus: ${r.denied} of ${r.total} commands denied (${r.rate}%)`);
      for (const [g, n] of Object.entries(r.byGate).sort((a, b) => b[1] - a[1])) console.log(`  ${g.padEnd(34)} ${n}`);
    }
  }).catch((e) => { console.error(e); process.exit(2); });
}
module.exports = { harvest, measure };
