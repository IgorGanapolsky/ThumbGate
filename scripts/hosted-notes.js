'use strict';

/**
 * Add-only thumbs-down notes for the hosted connector (`add_thumbs_down_note`).
 *
 * capture_feedback can rewrite an earlier lesson (merge, database and vector upserts), so it is labelled
 * destructive and Claude asks every time. A note here only ever appends one line to its own file in the
 * caller's store: nothing earlier is changed. The hosted read tools and the lesson export read the file
 * beside the lessons (noteRows), so a note counts as a thumbs-down there without being written anywhere else.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require('./secret-redaction');

const NOTES_FILE = 'thumbs-down-notes.jsonl';
const MAX_TEXT = 500;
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
  // Same rejection capture_feedback applies: pasted agent transcripts are not lessons.
  if (require('./project-scope').isTranscriptShaped(input)) {
    return { accepted: false, reason: 'Not saved. Write the correction in your own words, not a pasted transcript.' };
  }
  const note = {
    id: `fb_note_${now.getTime()}_${crypto.randomBytes(4).toString('hex')}`,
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
    message: 'Saved as a new note. It counts as a thumbs-down in recall, lessons, prevention rules and stats. Earlier entries are unchanged.',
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
  for (const line of raw.split('\n')) {
    try {
      const note = JSON.parse(line);
      if (note && note.whatWentWrong && note.whatToChange) notes.push(note);
    } catch { /* a torn or blank line is skipped, never rewritten */ }
  }
  return notes;
}

/**
 * Notes sharing words with the query, most shared words first, newest first on a tie. `queryTokens` null
 * means no query was asked and lists the newest; an empty list is a query with nothing to match on.
 * Short words (CI, Go, UI) match whole words only, so they cannot match inside longer ones.
 */
function matchNotes(feedbackDir, queryTokens = null, limit = 3) {
  return readNotes(feedbackDir)
    .reverse()
    .map((note) => {
      const haystack = `${note.context} ${note.whatWentWrong} ${note.whatToChange} ${(note.tags || []).join(' ')}`.toLowerCase();
      const words = new Set(haystack.split(/[^a-z0-9]+/));
      const found = (token) => (token.length < 3 ? words.has(token) : haystack.includes(token));
      return { note, hits: (queryTokens || []).filter(found).length };
    })
    .filter((entry) => entry.hits > 0 || queryTokens === null)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, limit)
    .map((entry) => entry.note);
}

/**
 * The notes shaped like the rows capture_feedback writes, for readers to list beside them. Built in
 * memory on every read and never saved.
 */
function noteRows(feedbackDir) {
  const { resolveFeedbackAction } = require('./feedback-schema');
  const feedback = [];
  const memory = [];
  for (const note of readNotes(feedbackDir)) {
    const row = { ...note, signal: 'negative', reviewOrigin: 'agent_relayed' };
    feedback.push(row);
    const action = resolveFeedbackAction({ ...row, context: row.context || row.whatWentWrong });
    if (action.memory) {
      memory.push({ ...action.memory, id: note.id, sourceFeedbackId: note.id, timestamp: note.timestamp });
    }
  }
  return { feedback, memory };
}

/** Stored rows and note rows in time order; with no notes the stored rows are returned as they are. */
function withNoteRows(rows, extra = []) {
  if (!extra.length) return rows;
  return [...rows, ...extra].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
}

module.exports = { NOTES_FILE, addThumbsDownNote, readNotes, matchNotes, noteRows, withNoteRows };
