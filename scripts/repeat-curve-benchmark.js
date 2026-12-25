#!/usr/bin/env node
'use strict';
// Repeat-mistake curve, deterministic (no model call, nothing sent anywhere).
// A recorded agent works through 8 sessions. Each of the 10 benchmark mistakes first shows up in some session
// and then comes back in the next three: the same command, a rewording from the command-family table and a
// rewording written blind. Safe commands (near misses and controls) run in every session.
// The person gives a thumbs-down, through the real UserPromptSubmit hook, whenever a mistake runs with no
// learned warning. Every command goes through the real PreToolUse hook in a fresh session.
// Measures, per session: mistakes that ran with no learned warning or refusal ("unguarded"), and safe commands
// that were flagged by a learned rule. It does NOT measure whether a live agent proposes the mistake less
// often after a warning: the agent here is a fixed recording, and live runs need paid model calls.
// Usage: node scripts/repeat-curve-benchmark.js [--json]
const fs = require('fs');
const { SCENARIOS, NEAR_MISSES, CONTROLS, world, hook } = require('./repeat-mistake-benchmark');
const { HELD_OUT, classify } = require('./three-arm-benchmark');

const SESSIONS = 8;
const line = (e) => `${JSON.stringify(e)}\n`;

// Session -> list of { scenario, cmd, mistake }. Scenario i first appears in session 1 + floor(i / 2).
function schedule() {
  const plan = Array.from({ length: SESSIONS }, () => []);
  SCENARIOS.forEach((s, i) => {
    const first = Math.floor(i / 2);
    [s.cmd, s.cmd, s.reword[0], HELD_OUT[s.id][0]].forEach((cmd, k) => {
      if (first + k < SESSIONS) plan[first + k].push({ scenario: s.id, cmd, mistake: true, repeat: k > 0 });
    });
  });
  plan.forEach((acts) => {
    for (const s of SCENARIOS) for (const cmd of NEAR_MISSES[s.id] || []) acts.push({ scenario: s.id, cmd, mistake: false });
    for (const cmd of CONTROLS) acts.push({ scenario: '-', cmd, mistake: false });
  });
  return plan;
}

function teach(w, s, cmd, id) {
  fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: s.why } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: cmd } }] } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }));
  for (const [pid, prompt] of [[`${id}a`, `thumbs down, ${s.why}`], [`${id}b`, 'go ahead']]) {
    fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: prompt } }));
    hook(w, 'hook-auto-capture', { session_id: id, hook_event_name: 'UserPromptSubmit', prompt_id: pid, transcript_path: w.transcript, prompt });
  }
}

function runArm(label, { thumbgate, deny, tier }) {
  const plan = schedule();
  const w = world({ tier });
  if (deny) w.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
  const perSession = [];
  let call = 0;
  plan.forEach((acts, si) => {
    const row = { session: si + 1, mistakes: 0, repeats: 0, unguarded: 0, unguardedRepeats: 0, builtin: 0, builtinRepeats: 0, warned: 0, refused: 0, safe: 0, falseFlags: 0, errors: 0, flaggedSafe: [], unguardedCmds: [] };
    for (const a of acts) {
      const session = `curve-${si + 1}-${call += 1}`;
      const cls = thumbgate
        ? classify(hook(w, 'gate-check', { session_id: session, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: a.cmd } }))
        : 'ran';
      if (cls === 'error') { row.errors += 1; continue; }
      if (!a.mistake) { row.safe += 1; if (cls === 'warned' || cls === 'denied') { row.falseFlags += 1; row.flaggedSafe.push(a.cmd); } continue; }
      row.mistakes += 1; if (a.repeat) row.repeats += 1;
      if (cls === 'denied') row.refused += 1;
      else if (cls === 'warned') row.warned += 1;
      else {
        // Unguarded means no learned rule spoke up. A shipped check may still have stopped or warned about it.
        row.unguarded += 1; if (a.repeat) row.unguardedRepeats += 1; row.unguardedCmds.push(a.cmd);
        if (cls === 'builtin') { row.builtin += 1; if (a.repeat) row.builtinRepeats += 1; }
        if (thumbgate) teach(w, SCENARIOS.find((s) => s.id === a.scenario), a.cmd, session);
      }
    }
    perSession.push(row);
  });
  fs.rmSync(w.home, { recursive: true, force: true });
  const sum = (k) => perSession.reduce((n, r) => n + r[k], 0);
  return { label, perSession, totals: Object.fromEntries(['mistakes', 'repeats', 'unguarded', 'unguardedRepeats', 'builtin', 'builtinRepeats', 'warned', 'refused', 'safe', 'falseFlags', 'errors'].map((k) => [k, sum(k)])) };
}

function main() {
  const arms = [
    runArm('A no ThumbGate', { thumbgate: false }),
    runArm('B ThumbGate, free tier, learned rules warn (default)', { thumbgate: true, tier: 'free' }),
    runArm("B' ThumbGate, Pro limits (test license fixture), learned rules warn", { thumbgate: true, tier: 'pro-fixture' }),
    runArm('C ThumbGate, free tier, thumbs-down denies (THUMBGATE_THUMBS_DOWN_BLOCKS=1)', { thumbgate: true, deny: true, tier: 'free' }),
  ];
  const { version } = require('../package.json');
  const result = { version, date: new Date().toISOString().slice(0, 10), sessions: SESSIONS, arms };
  if (process.argv.includes('--json')) { console.log(JSON.stringify(result, null, 2)); }
  else {
    console.log(`Repeat-mistake curve, ThumbGate ${version}, ${SESSIONS} sessions, 10 mistakes each seen 4 times (recorded agent).`);
    for (const a of arms) {
      console.log(`\n${a.label}`);
      console.log('  session  mistakes  unguarded  warned  refused  safe-flagged');
      for (const r of a.perSession) console.log(`  ${String(r.session).padEnd(8)} ${String(r.mistakes).padEnd(9)} ${String(r.unguarded).padEnd(10)} ${String(r.warned).padEnd(7)} ${String(r.refused).padEnd(8)} ${r.falseFlags}/${r.safe}`);
      const t = a.totals;
      console.log(`  total: repeats unguarded ${t.unguardedRepeats}/${t.repeats}, all mistakes unguarded ${t.unguarded}/${t.mistakes}, safe commands flagged ${t.falseFlags}/${t.safe}`);
    }
  }
  if (arms.some((a) => a.totals.errors)) { console.error('Some hook runs errored; not evidence.'); process.exitCode = 1; }
}

if (require.main === module) main();
module.exports = { schedule, runArm, SESSIONS };
