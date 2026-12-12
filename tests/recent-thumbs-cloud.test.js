'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOKEN = 'ghp_FAKEFAKEFAKEFAKE';
const EMAIL = 'ada@example.com';
const PHONE = '305-555-0199';

function bulletLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.startsWith('- '));
}

test('one fake thumb becomes one scrubbed line and a second write does not duplicate it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recent-thumbs-'));
  const outPath = path.join(dir, 'RECENT-THUMBS.md');
  const logPath = path.join(dir, 'feedback-log.jsonl');
  const previous = {
    feedbackDir: process.env.THUMBGATE_FEEDBACK_DIR,
    out: process.env.THUMBGATE_RECENT_THUMBS_PATH,
  };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_RECENT_THUMBS_PATH = outPath;
  try {
    const record = {
      id: 'fb_test_one',
      signal: 'down',
      timestamp: '2026-11-12T19:42:00.000Z',
      whatWentWrong: `The gate emailed ${EMAIL} at ${PHONE} with token ${TOKEN}.`,
      whatToChange: 'The gate keeps addresses and tokens off the thumb line.',
      context: 'harness transcript that must stay off the line',
    };
    fs.writeFileSync(logPath, `${JSON.stringify(record)}\n${JSON.stringify(record)}\n`);
    delete require.cache[require.resolve('../scripts/feedback-loop')];
    const { syncRecentThumbsFromLog } = require('../scripts/feedback-loop');
    assert.equal(syncRecentThumbsFromLog(logPath), true);
    const lines = bulletLines(outPath);
    assert.deepEqual(lines, [
      '- 2026-11-12 2:42 PM, down: The gate emailed [REDACTED:email] at [REDACTED:phone] with token [REDACTED:github_pat]. Corrected claim: The gate keeps addresses and tokens off the thumb line.',
    ]);
    const body = fs.readFileSync(outPath, 'utf8');
    assert.equal(body.includes(EMAIL), false);
    assert.equal(body.includes(PHONE), false);
    assert.equal(body.includes(TOKEN), false);
    assert.equal(body.includes('harness transcript'), false);
    assert.equal(syncRecentThumbsFromLog(logPath), false);
    assert.equal(bulletLines(outPath).length, 1);
  } finally {
    if (previous.feedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = previous.feedbackDir;
    if (previous.out === undefined) delete process.env.THUMBGATE_RECENT_THUMBS_PATH;
    else process.env.THUMBGATE_RECENT_THUMBS_PATH = previous.out;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a capture append rewrites the same scrubbed file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recent-thumbs-capture-'));
  const outPath = path.join(dir, 'RECENT-THUMBS.md');
  const previous = {
    feedbackDir: process.env.THUMBGATE_FEEDBACK_DIR,
    out: process.env.THUMBGATE_RECENT_THUMBS_PATH,
    telemetry: process.env.THUMBGATE_DISABLE_TELEMETRY,
    nudge: process.env.THUMBGATE_NO_NUDGE,
    history: process.env.THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC,
  };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_RECENT_THUMBS_PATH = outPath;
  process.env.THUMBGATE_DISABLE_TELEMETRY = '1';
  process.env.THUMBGATE_NO_NUDGE = '1';
  process.env.THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC = '1';
  try {
    delete require.cache[require.resolve('../scripts/feedback-loop')];
    const { captureFeedback } = require('../scripts/feedback-loop');
    captureFeedback({
      signal: 'down',
      context: 'temp capture',
      whatWentWrong: `The note included ${EMAIL} and ${PHONE} and ${TOKEN}.`,
      whatToChange: 'Keep the note to the corrected claim.',
      tags: ['testing'],
      reviewOrigin: 'human',
    });
    const lines = bulletLines(outPath);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes('[REDACTED:email]'), true);
    assert.equal(lines[0].includes('[REDACTED:phone]'), true);
    assert.equal(lines[0].includes('[REDACTED:github_pat]'), true);
    assert.equal(lines[0].includes('Corrected claim:'), true);
    assert.equal(fs.readFileSync(outPath, 'utf8').includes(EMAIL), false);
    assert.equal(fs.readFileSync(outPath, 'utf8').includes(TOKEN), false);
  } finally {
    const restore = (key, value) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('THUMBGATE_FEEDBACK_DIR', previous.feedbackDir);
    restore('THUMBGATE_RECENT_THUMBS_PATH', previous.out);
    restore('THUMBGATE_DISABLE_TELEMETRY', previous.telemetry);
    restore('THUMBGATE_NO_NUDGE', previous.nudge);
    restore('THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC', previous.history);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('thumbs that mention a private term are dropped whole, and no term is needed to render the rest', () => {
  const { renderRecentThumbs } = require('../scripts/feedback-loop.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recent-thumbs-private-'));
  const termsFile = path.join(dir, 'terms.txt');
  fs.writeFileSync(termsFile, '# comment\nAcme Corp\n');
  const previous = {
    terms: process.env.THUMBGATE_PRIVATE_TERMS,
    file: process.env.THUMBGATE_PRIVATE_TERMS_FILE,
  };
  const records = [
    { id: 'a', signal: 'down', timestamp: '2026-01-01T10:00:00Z', whatWentWrong: 'Posted in the acme corp channel by mistake.', whatToChange: 'Check the channel.' },
    { id: 'b', signal: 'down', timestamp: '2026-01-01T11:00:00Z', whatWentWrong: 'Asked Zed to review instead of doing it.', whatToChange: 'Do it myself.' },
    { id: 'c', signal: 'down', timestamp: '2026-01-01T12:00:00Z', whatWentWrong: 'Skipped the tests.', whatToChange: 'Run them and ask Zed nothing.' },
    { id: 'd', signal: 'down', timestamp: '2026-01-01T13:00:00Z', whatWentWrong: 'Nonacme Corporation is a different word.', whatToChange: 'Keep whole-word matching.' },
    { id: 'e', signal: 'down', timestamp: '2026-01-01T14:00:00Z', whatWentWrong: 'Emailed Acme\n\tCorp  by mistake.', whatToChange: 'Use the right address.' },
    { id: 'f', signal: 'down', timestamp: '2026-01-01T15:00:00Z', whatWentWrong: 'Wrote a note about Acme', whatToChange: 'Corp policy says ask first.' },
  ];
  try {
    delete process.env.THUMBGATE_PRIVATE_TERMS;
    process.env.THUMBGATE_PRIVATE_TERMS_FILE = path.join(dir, 'missing.txt');
    assert.equal(renderRecentThumbs(records).split('\n').filter((l) => l.startsWith('- ')).length, 6);

    process.env.THUMBGATE_PRIVATE_TERMS_FILE = termsFile; // file term, case-insensitive
    process.env.THUMBGATE_PRIVATE_TERMS = 'Zed, (broken'; // env terms; a regex-looking term is literal
    const out = renderRecentThumbs(records);
    const lines = out.split('\n').filter((l) => l.startsWith('- '));
    // 'e' splits the term with a newline, a tab and spaces and must still drop;
    // 'f' has 'Acme' and 'Corp' in different fields, which is not a match.
    assert.equal(lines.length, 2, out);
    assert.ok(lines.some((l) => /Nonacme Corporation/.test(l)), out); // whole-word: 'Acme Corp' must not match inside 'Nonacme Corporation'
    assert.ok(lines.some((l) => /note about Acme/.test(l)), out);
    assert.doesNotMatch(out, /\bacme\s+corp\b|\bzed\b|channel|by mistake/i);
  } finally {
    for (const [key, name] of [['terms', 'THUMBGATE_PRIVATE_TERMS'], ['file', 'THUMBGATE_PRIVATE_TERMS_FILE']]) {
      if (previous[key] === undefined) delete process.env[name]; else process.env[name] = previous[key];
    }
  }
});
