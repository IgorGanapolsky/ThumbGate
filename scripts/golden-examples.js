'use strict';

// golden-examples — a thumbs-up is "do it like this", so later work is checked against it (Igor, 1 Dec 2026,
// bar 4 of the proof scorecard).
//
// Each of the person's thumbs-ups with a recorded command becomes a golden example: the command's key
// (program + the words that say how it was done) and its family (program + subcommand). The eval reads
// the Bash calls from Claude Code transcripts after the thumbs-up: a call in the same family is a similar
// task, and it passes when it was done the approved way (its key starts with the golden key). The pass
// rate over those calls is the bar-4 number.
//
// Assumption, stated so the number is read correctly: "same family" stands in for "similar task". A
// deliberate variation (a different flag for a different goal) counts as a miss, so the rate is a floor.
// Thumbs-ups about replies or prose have no command; they are saved with kind "prose" and not evaluated.
//
// Writes <store>/golden-examples.jsonl (one row per example) and rewrites <store>/golden-eval-results.jsonl
// (one row per similar call checked) on every run. The daily improve cycle runs it.

const fs = require('node:fs');
const path = require('node:path');
const sc = require('./proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
const EVAL_DAYS = 30;

function familyOf(key) {
  const words = String(key || '').split(' ').filter(Boolean);
  return words.length >= 2 ? words.slice(0, 2).join(' ') : null;
}

function exampleFrom(up) {
  const command = sc.recordedCommand(up);
  const key = command ? sc.commandKey(command) : null;
  return {
    id: up.id,
    at: new Date(up.at).toISOString(),
    kind: key ? 'command' : 'prose',
    key,
    family: familyOf(key),
    command: command ? command.slice(0, 240) : null,
    note: String(up.whatWorked || up.context || '').slice(0, 240) || null,
    projectKey: up.projectKey || null,
  };
}

/**
 * Check later similar calls against the approved forms. One row per call: a call passes when it follows
 * any form approved for its family before it was made (two approved forms are both fine).
 */
function evaluate(examples, calls, { now = Date.now(), days = EVAL_DAYS } = {}) {
  const approved = examples.filter((ex) => ex.kind === 'command' && ex.family).map((ex) => ({ ex, from: Date.parse(ex.at) }));
  const rows = [];
  for (const call of calls) {
    if (call.at > now) continue;
    const key = sc.commandKey(call.command);
    const family = key && familyOf(key);
    if (!family) continue;
    const live = approved.filter(({ ex, from }) => ex.family === family && call.at > from + 60 * 1000 && call.at <= from + days * DAY);
    if (!live.length) continue;
    const hit = live.find(({ ex }) => sc.commandMatchesKey(call.command, ex.key));
    const ex = (hit || live[live.length - 1]).ex;
    rows.push({ exampleId: ex.id, at: new Date(call.at).toISOString(), pass: Boolean(hit), command: call.command.slice(0, 160) });
  }
  return rows;
}

function runGoldenEval({ env = process.env, now = Date.now(), stores, apply = true } = {}) {
  const dirs = stores || sc.listStores({ env });
  const ups = sc.loadThumbs(dirs).filter((t) => t.sig === 'up');
  const { calls } = sc.loadTranscriptCommands({ env, since: now - 60 * DAY });
  const byStore = new Map();
  // A store whose last eligible thumbs-up went away (e.g. marked not-counted) still gets its old files emptied.
  for (const dir of dirs) if (fs.existsSync(path.join(dir, sc.GOLDEN_LOG))) byStore.set(dir, []);
  for (const up of ups) {
    if (!byStore.has(up.store)) byStore.set(up.store, []);
    byStore.get(up.store).push(exampleFrom(up));
  }
  const summary = { thumbsUp: ups.length, examples: 0, commandExamples: 0, evals: 0, passed: 0 };
  for (const [dir, examples] of byStore) {
    const results = evaluate(examples, calls, { now });
    summary.examples += examples.length;
    summary.commandExamples += examples.filter((e) => e.kind === 'command').length;
    summary.evals += results.length;
    summary.passed += results.filter((r) => r.pass).length;
    if (!apply) continue;
    const write = (name, rows) => {
      const file = path.join(dir, name);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
      fs.renameSync(tmp, file);
    };
    try {
      write(sc.GOLDEN_LOG, examples);
      write(sc.GOLDEN_EVAL_LOG, results);
    } catch { /* a read-only store keeps its old files */ }
  }
  summary.passPct = summary.evals ? Math.round((summary.passed / summary.evals) * 1000) / 10 : null;
  return summary;
}

/** The golden example a new call should follow, if one exists for its family and it deviates. */
function goldenHint(command, examples) {
  const key = sc.commandKey(command);
  const family = familyOf(key);
  if (!family) return null;
  const match = [...examples].reverse().find((e) => e.kind === 'command' && e.family === family);
  if (!match || sc.commandMatchesKey(command, match.key)) return null;
  return `ThumbGate golden example: the person gave a thumbs-up to \`${match.command}\` for this kind of task.`;
}

module.exports = { familyOf, exampleFrom, evaluate, runGoldenEval, goldenHint, EVAL_DAYS };
