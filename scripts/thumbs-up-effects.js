'use strict';

// What a thumbs-up changed (Igor, 7 Dec 2026: "how useful are the thumbs up?"). A 👍 used to say "recorded" and
// nothing else. This says, in one sentence, what the 👍 did to the next run: released a hold, pre-approves the same
// safe action, or is stored as a lesson only and why. Each effect is appended to thumbs-up-effects.jsonl so the
// recap and `thumbgate auto-approve effects` can show it. It never changes a decision: it describes what
// scripts/thumbs-up-auto-approve.js already does, and a catastrophic or secret action is never pre-approved.

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'thumbs-up-effects.jsonl';
const MAX_ROWS = 500;

function effectsPath(feedbackDir) {
  return path.join(feedbackDir, FILE);
}

function recordEffect({ feedbackDir, kind, label = '', sentence = '', now = Date.now() }) {
  if (!feedbackDir || !kind) return null;
  const row = { at: new Date(now).toISOString(), kind, label: String(label).slice(0, 120), sentence: String(sentence).slice(0, 300) };
  try {
    fs.mkdirSync(feedbackDir, { recursive: true });
    fs.appendFileSync(effectsPath(feedbackDir), `${JSON.stringify(row)}\n`);
  } catch { return null; }
  return row;
}

function readEffects({ feedbackDir, sinceMs = 0 }) {
  let raw = '';
  try { raw = fs.readFileSync(effectsPath(feedbackDir), 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).slice(-MAX_ROWS).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter((row) => row && Date.parse(row.at) >= sinceMs);
}

function summarize(effects) {
  const counts = {};
  for (const e of effects) counts[e.kind] = (counts[e.kind] || 0) + 1;
  return { total: effects.length, counts };
}

function formatEffects(effects) {
  if (!effects.length) return 'No 👍 effects recorded yet. Give a 👍 right after an action and it will say what it changed.';
  const { counts } = summarize(effects);
  const lines = [`👍 effects: ${effects.length} (${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')})`];
  for (const e of effects.slice(-10).reverse()) lines.push(`  ${e.at.slice(0, 16).replace('T', ' ')} UTC ${e.kind}: ${e.sentence}`);
  return lines.join('\n');
}

module.exports = { FILE, effectsPath, recordEffect, readEffects, summarize, formatEffects };
