'use strict';

/**
 * Add-only thumbs-down notes for the hosted connector (`add_thumbs_down_note`).
 *
 * capture_feedback can rewrite an earlier lesson (merge, database and vector upserts), so it is labelled
 * destructive and Claude asks every time. A note here only ever appends one line to its own file in the
 * caller's store: nothing earlier is read back to be changed, merged, counted or promoted. recall and
 * retrieve_lessons read the file; search_lessons, prevention_rules and the thumb counts do not.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require('./secret-redaction');

const NOTES_FILE = 'thumbs-down-notes.jsonl';
const MAX_TEXT = 500;
const MAX_NOTES_READ = 2000;
const MAX_TAGS = 10;

function notesPath(feedbackDir) {
  return require('./feedback-scope').assertScopedDataPath(path.join(feedbackDir, NOTES_FILE));
}

function clean(value) {
  const text = redactSecrets(String(value || '')).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  // Advice to unblock or switch off ThumbGate is never stored: a note is shown to agents later.
  return text ? require('./feedback-loop').scrubSelfUnblockAdvice(text) : '';
}

function isSpecific(text) {
  return text.split(' ').filter(Boolean).length >= 3;
}

function addThumbsDownNote(feedbackDir, input = {}, { now = new Date() } = {}) {
  const whatWentWrong = clean(input.whatWentWrong);
  const whatToChange = clean(input.whatToChange);
  if (!isSpecific(whatWentWrong) || !isSpecific(whatToChange)) {
    return {
      accepted: false,
      reason: 'Not saved. Say what went wrong and what to do instead, each in at least three words.',
    };
  }
  const note = {
    id: `note_${now.getTime()}_${crypto.randomBytes(4).toString('hex')}`,
    timestamp: now.toISOString(),
    signal: 'down',
    context: clean(input.context),
    whatWentWrong,
    whatToChange,
    tags: (Array.isArray(input.tags) ? input.tags : []).map((tag) => clean(tag).slice(0, 40)).filter(Boolean).slice(0, MAX_TAGS),
  };
  const file = notesPath(feedbackDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(note)}\n`, { mode: 0o600 });
  return {
    accepted: true,
    id: note.id,
    message: 'Saved as a new note. recall and retrieve_lessons can return it. It does not change earlier lessons or create a prevention rule.',
  };
}

function readNotes(feedbackDir) {
  let raw;
  try {
    raw = fs.readFileSync(notesPath(feedbackDir), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const notes = [];
  for (const line of raw.split('\n').slice(-MAX_NOTES_READ - 1)) {
    try {
      const note = JSON.parse(line);
      if (note && note.whatWentWrong && note.whatToChange) notes.push(note);
    } catch { /* a torn or blank line is skipped, never rewritten */ }
  }
  return notes;
}

/** Notes sharing words with the query, most shared words first, newest first on a tie. */
function matchNotes(feedbackDir, queryTokens = [], limit = 3) {
  return readNotes(feedbackDir)
    .reverse()
    .map((note) => {
      const haystack = `${note.context} ${note.whatWentWrong} ${note.whatToChange} ${(note.tags || []).join(' ')}`.toLowerCase();
      return { note, hits: queryTokens.filter((token) => haystack.includes(token)).length };
    })
    .filter((entry) => entry.hits > 0 || queryTokens.length === 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, limit)
    .map((entry) => entry.note);
}

module.exports = { NOTES_FILE, addThumbsDownNote, readNotes, matchNotes };
