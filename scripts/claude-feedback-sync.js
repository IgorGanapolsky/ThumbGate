'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  captureFeedback,
  buildFeedbackSourceIdentity,
  getFeedbackPaths,
  readJSONL,
} = require('./feedback-loop');
const { detectFeedbackSignal, normalizeFeedbackText, assessFeedbackActionability } = require('./feedback-quality');
const {
  resolveFeedbackDir,
  resolveProjectDir,
} = require('./feedback-paths');
const { refreshStatuslineCache } = require('./hook-thumbgate-cache-updater');

const SYNC_STATE_FILE = 'claude-feedback-sync-state.json';
const DEFAULT_RECENT_FEEDBACK_LIMIT = 1000;
const DEFAULT_PROCESSED_ID_LIMIT = 4096;
// Same typed prompt seen by the live hook and by this history sync: event
// timestamps are seconds apart. A repeat later than this is a new thumbs-down.
const DUPLICATE_WINDOW_MS = 30 * 1000;
// At this length, identical text + signal is a re-surfaced prompt, not a
// repeated sentiment; shorter bare signals stay window-bound.
const IDENTICAL_TEXT_DEDUP_MIN_LENGTH = 20;

function getClaudeHistoryPath(options = {}) {
  if (options.historyPath) return options.historyPath;
  if (process.env.THUMBGATE_CLAUDE_HISTORY_PATH) return process.env.THUMBGATE_CLAUDE_HISTORY_PATH;
  const homeDir = options.homeDir || process.env.HOME || process.env.USERPROFILE || '';
  return path.join(homeDir, '.claude', 'history.jsonl');
}

function getSyncStatePath(options = {}) {
  const feedbackDir = resolveFeedbackDir({ feedbackDir: options.feedbackDir });
  return path.join(feedbackDir, SYNC_STATE_FILE);
}

function readSyncState(options = {}) {
  const statePath = getSyncStatePath(options);
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      historyOffset: Number(parsed.historyOffset || 0),
      historySize: Number(parsed.historySize || 0),
      historyIno: parsed.historyIno ? String(parsed.historyIno) : null,
      processedIds: Array.isArray(parsed.processedIds) ? parsed.processedIds : [],
      statePath,
    };
  } catch {
    return {
      historyOffset: 0,
      historySize: 0,
      historyIno: null,
      processedIds: [],
      statePath,
    };
  }
}

function writeSyncState(state, options = {}) {
  const statePath = getSyncStatePath(options);
  const payload = {
    historyOffset: Number(state.historyOffset || 0),
    historySize: Number(state.historySize || 0),
    historyIno: state.historyIno ? String(state.historyIno) : null,
    processedIds: Array.isArray(state.processedIds) ? state.processedIds.slice(-DEFAULT_PROCESSED_ID_LIMIT) : [],
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(payload, null, 2));
  return payload;
}

function readHistoryEntriesSince(filePath, state) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      entries: [],
      nextOffset: 0,
      size: 0,
      ino: null,
    };
  }

  const stat = fs.statSync(filePath);
  const currentIno = stat.ino > 0 ? String(stat.ino) : null;

  // Rotation guard: a replaced file (new inode) or one smaller than the
  // recorded size means the saved offset points into vanished content. Scan
  // the replacement from 0 so entries it already holds are preserved; the
  // processedIds and feedback-log dedup layers stop old signals from
  // mass re-importing. Skipping to end here would permanently drop any
  // signal already present in the replacement file.
  const rotated = Boolean(state) && (
    (state.historyIno && currentIno && state.historyIno !== currentIno)
    || (state.historySize > 0 && stat.size < state.historySize)
  );

  const safeOffset = !rotated && state && state.historyOffset > 0 && state.historyOffset <= stat.size
    ? state.historyOffset
    : 0;

  const fileBuffer = fs.readFileSync(filePath);
  const contents = fileBuffer.slice(safeOffset).toString('utf8');

  const entries = contents
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  return {
    entries,
    nextOffset: stat.size,
    size: stat.size,
    ino: currentIno,
  };
}

function normalizeProjectPath(value) {
  try {
    return value ? path.resolve(String(value)) : null;
  } catch {
    return null;
  }
}

function parseHistoryTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  const text = String(value || '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const numeric = Number(text);
    return numeric > 1e12 ? numeric : numeric * 1000;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function detectSignal(text) {
  const detected = detectFeedbackSignal(text);
  return detected ? detected.signal : null;
}

function extractPromptText(entry) {
  const candidates = [
    entry && entry.display,
    entry && entry.message && entry.message.content,
    entry && entry.attachment && entry.attachment.prompt,
    entry && entry.content,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

function buildExternalId(entry, promptText) {
  const hash = crypto.createHash('sha256');
  hash.update(String(entry.sessionId || ''));
  hash.update('|');
  hash.update(String(entry.timestamp || ''));
  hash.update('|');
  hash.update(String(entry.project || entry.cwd || ''));
  hash.update('|');
  hash.update(String(promptText || ''));
  return `claude-history:${hash.digest('hex')}`;
}

function toHistoryCandidate(entry, options = {}) {
  const promptText = extractPromptText(entry);
  const detected = detectFeedbackSignal(promptText);
  const signal = detected ? detected.signal : null;
  if (!signal) return null;

  const projectDir = normalizeProjectPath(options.projectDir);
  const entryProject = normalizeProjectPath(entry.project || entry.cwd || '');
  if (projectDir && entryProject && entryProject !== projectDir && !entryProject.startsWith(`${projectDir}${path.sep}`)) {
    return null;
  }
  if (projectDir && !entryProject) {
    return null;
  }

  return {
    externalId: buildExternalId(entry, promptText),
    promptText,
    signal,
    strength: detected.strength === 2 ? 2 : 1,
    timestampMs: parseHistoryTimestamp(entry.timestamp),
    sessionId: entry.sessionId || entry.session_id || null,
    promptId: entry.promptId || entry.prompt_id || null,
    projectDir: entry.project || entry.cwd || null,
  };
}

function normalizeCandidateText(value) {
  return normalizeFeedbackText(String(value || '').replace(/\s+/g, ' '));
}

function hasMatchingFeedbackEntry(candidate, feedbackEntries) {
  const candidateText = normalizeCandidateText(candidate.promptText);
  if (!candidateText) return false;

  return feedbackEntries.some((entry) => {
    const signal = entry && entry.signal === 'negative' ? 'down' : 'up';
    if (signal !== candidate.signal) return false;

    const feedbackText = normalizeCandidateText(
      entry.submittedContext
      || entry.context
      || entry.whatWentWrong
      || entry.whatWorked
      || ''
    );
    if (feedbackText !== candidateText) return false;

    if (candidateText.length >= IDENTICAL_TEXT_DEDUP_MIN_LENGTH) {
      return true;
    }

    const feedbackTimestamp = Date.parse((entry.sourceEvent && entry.sourceEvent.timestamp) || entry.timestamp || '');
    if (!Number.isFinite(feedbackTimestamp) || !Number.isFinite(candidate.timestampMs)) {
      return true;
    }
    return Math.abs(feedbackTimestamp - candidate.timestampMs) <= DUPLICATE_WINDOW_MS;
  });
}

function syncClaudeHistoryFeedback(options = {}) {
  if (options.disabled || process.env.THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC === '1') {
    return {
      importedCount: 0,
      skippedCount: 0,
      reason: 'disabled',
    };
  }

  const originalEnv = {
    THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
    THUMBGATE_PROJECT_DIR: process.env.THUMBGATE_PROJECT_DIR,
    THUMBGATE_CLAUDE_HISTORY_PATH: process.env.THUMBGATE_CLAUDE_HISTORY_PATH,
  };

  if (options.feedbackDir) process.env.THUMBGATE_FEEDBACK_DIR = options.feedbackDir;
  if (options.projectDir && !options.feedbackDir) process.env.THUMBGATE_PROJECT_DIR = options.projectDir;
  if (options.historyPath) process.env.THUMBGATE_CLAUDE_HISTORY_PATH = options.historyPath;

  try {
    const feedbackDir = resolveFeedbackDir({ feedbackDir: options.feedbackDir });
    const projectDir = normalizeProjectPath(options.projectDir) || resolveProjectDir({
      cwd: process.cwd(),
      env: process.env,
    });
    const historyPath = getClaudeHistoryPath(options);
    const state = readSyncState({ feedbackDir });
    const history = readHistoryEntriesSince(historyPath, state);
    const existingEntries = readJSONL(path.join(feedbackDir, 'feedback-log.jsonl'), {
      maxLines: DEFAULT_RECENT_FEEDBACK_LIMIT,
    });

    let importedCount = 0;
    let skippedCount = 0;
    const processedIds = new Set(state.processedIds || []);

    for (const entry of history.entries) {
      const candidate = toHistoryCandidate(entry, { projectDir });
      if (!candidate) continue;
      if (processedIds.has(candidate.externalId)) {
        skippedCount += 1;
        continue;
      }

      if (hasMatchingFeedbackEntry(candidate, existingEntries)) {
        processedIds.add(candidate.externalId);
        skippedCount += 1;
        continue;
      }

      const sourceEvent = buildFeedbackSourceIdentity({
        signal: candidate.signal,
        promptText: candidate.promptText,
        sessionId: candidate.sessionId,
        promptId: candidate.promptId,
        projectDir: candidate.projectDir,
        timestamp: candidate.timestampMs,
        source: 'claude-history',
      });
      // A 👎 in history is about the turn right before it. Read that turn from the session's transcript, as the live
      // hook does, so the row names what went wrong and the shell command that caused it. Without it, a history
      // thumbs-down is just the words "thumbs down" and can never become a check (Mac scorecard, 2 Dec 2026).
      let rated = null;
      let failedCommand;
      if (candidate.signal === 'down') {
        try {
          const { findTranscript, ratedTurn } = require('./thumbs-up-pattern');
          rated = ratedTurn(
            findTranscript({ sessionId: candidate.sessionId, projectDir: candidate.projectDir, home: options.home }),
            { before: candidate.timestampMs, signal: 'down' },
          );
          // A 👎 on what the agent said (an unchecked claim) is not about its last command.
          const aboutAClaim = (() => { try { return require('./claim-gate-rules').isClaimComplaint(candidate.promptText); } catch { return false; } })();
          const shell = rated && !aboutAClaim ? [...(rated.calls || [])].reverse().find((c) => c.name === 'Bash' && String(c.summary || '').trim()) : null;
          if (shell) failedCommand = String(shell.summary).trim();
        } catch { /* no transcript: the thumbs-down is still logged */ }
      }
      // A bare 👍 in history names nothing: read what it approved from that session's transcript.
      let approved = null;
      if (candidate.signal === 'up' && !assessFeedbackActionability({ signal: 'positive', context: candidate.promptText, whatWorked: candidate.promptText }).promotable) {
        try {
          const { findTranscript, patternFromTranscript } = require('./thumbs-up-pattern');
          approved = patternFromTranscript(
            findTranscript({ sessionId: candidate.sessionId, projectDir: candidate.projectDir, home: options.home }),
            { before: candidate.timestampMs },
          );
        } catch { /* the thumbs-up is still logged */ }
      }
      // The reply a thumbs-up praised (the same cutoff, skipping acknowledgments), so the stored reference names it.
      let praisedReplyId;
      if (candidate.signal === 'up') {
        try {
          const { findTranscript, ratedTurn } = require('./thumbs-up-pattern');
          const praised = ratedTurn(findTranscript({ sessionId: candidate.sessionId, projectDir: candidate.projectDir, home: options.home }), { before: candidate.timestampMs, signal: 'up' });
          praisedReplyId = (praised && praised.replyId) || undefined;
        } catch { /* the reference stays empty */ }
      }
      const captureCwd = candidate.projectDir || projectDir || undefined;
      const captureResult = captureFeedback({
        signal: candidate.signal,
        strength: candidate.strength,
        context: candidate.promptText, // kept as typed: the dedupe against hook captures matches on it
        whatWentWrong: candidate.signal === 'down' ? candidate.promptText : undefined,
        whatWorked: candidate.signal === 'up' ? (approved ? approved.whatWorked : candidate.promptText) : undefined,
        failedCommand,
        ratedTurn: rated ? { request: rated.request, reply: rated.reply, replyId: rated.replyId || undefined } : undefined,
        sessionId: candidate.sessionId || undefined,
        replyId: (rated && rated.replyId) || praisedReplyId || undefined,
        tags: ['claude-history-sync', 'auto-capture-fallback'],
        sourceEvent,
        ...(captureCwd ? { cwd: captureCwd } : {}),
        reviewOrigin: 'human',
      }, captureCwd ? { cwd: captureCwd } : {});

      if (captureResult?.duplicate) {
        processedIds.add(candidate.externalId);
        skippedCount += 1;
        continue;
      }
      if (captureResult?.feedbackEvent) {
        existingEntries.push(captureResult.feedbackEvent);
      }
      processedIds.add(candidate.externalId);
      importedCount += 1;
    }

    writeSyncState({
      historyOffset: history.nextOffset,
      historySize: history.size,
      historyIno: history.ino,
      processedIds: Array.from(processedIds),
    }, { feedbackDir });

    if (importedCount > 0) {
      const { analyzeFeedback } = require('./feedback-loop');
      refreshStatuslineCache(analyzeFeedback(path.join(feedbackDir, 'feedback-log.jsonl'), { humanOnly: true }), path.join(feedbackDir, 'statusline_cache.json'));
    }

    return {
      importedCount,
      skippedCount,
      historyPath,
      feedbackDir,
      projectDir,
    };
  } finally {
    if (originalEnv.THUMBGATE_FEEDBACK_DIR == null) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = originalEnv.THUMBGATE_FEEDBACK_DIR;

    if (originalEnv.THUMBGATE_PROJECT_DIR == null) delete process.env.THUMBGATE_PROJECT_DIR;
    else process.env.THUMBGATE_PROJECT_DIR = originalEnv.THUMBGATE_PROJECT_DIR;

    if (originalEnv.THUMBGATE_CLAUDE_HISTORY_PATH == null) delete process.env.THUMBGATE_CLAUDE_HISTORY_PATH;
    else process.env.THUMBGATE_CLAUDE_HISTORY_PATH = originalEnv.THUMBGATE_CLAUDE_HISTORY_PATH;
  }
}

module.exports = {
  SYNC_STATE_FILE,
  detectSignal,
  extractPromptText,
  getClaudeHistoryPath,
  hasMatchingFeedbackEntry,
  parseHistoryTimestamp,
  readHistoryEntriesSince,
  readSyncState,
  syncClaudeHistoryFeedback,
  toHistoryCandidate,
  writeSyncState,
};
