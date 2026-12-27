#!/usr/bin/env node
/**
 * DPO Preference Pair Exporter
 *
 * Transforms error + learning memories into DPO JSONL triples.
 */

const fs = require('fs');
const { projectForRecord, matchesProject } = require('./project-identity');
const path = require('path');
const { traceForDpoPair, aggregateTraces } = require('./code-reasoning');
const { resolveFeedbackDir } = require('./feedback-paths');
const { normalizeConversationWindow } = require('./conversation-context');
const { redactSecrets, redactSecretsDeep } = require('./secret-redaction');

const DEFAULT_LOCAL_MEMORY_LOG = path.join(resolveFeedbackDir(), 'memory-log.jsonl');

function readJSONL(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf-8').trim();
  if (!raw) return [];
  return raw
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function extractDomainKeys(memory) {
  const keys = new Set();
  const genericTags = new Set(['feedback', 'positive', 'negative']);

  if (Array.isArray(memory.tags)) {
    for (const tag of memory.tags) {
      if (!genericTags.has(tag)) keys.add(tag);
    }
  }

  const titleWords = (memory.title || '')
    .replace(/^(MISTAKE|SUCCESS|ERROR|LEARNING|PREFERENCE):\s*/i, '')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 3);

  for (const word of titleWords) keys.add(word);

  return Array.from(keys);
}

function domainOverlap(keysA, keysB) {
  const setB = new Set(keysB);
  let overlap = 0;
  for (const key of keysA) {
    if (setB.has(key)) overlap++;
  }
  return overlap;
}

function inferPrompt(error, learning) {
  const shared = (error.tags || []).filter((t) => (learning.tags || []).includes(t));
  if (shared.length > 0) {
    return `Task domain: ${shared.join(', ')}. How should the agent handle this scenario?`;
  }

  const scenario = (error.title || '').replace(/^(MISTAKE|ERROR):\s*/i, '').trim();
  if (scenario) return `Scenario: ${scenario}. What is the better response?`;
  return 'How should the agent respond in this situation?';
}

function getRubricWeightedScore(memory) {
  if (!memory || !memory.rubricSummary) return null;
  const score = Number(memory.rubricSummary.weightedScore);
  if (!Number.isFinite(score)) return null;
  return score;
}

function buildRubricDelta(error, learning) {
  const errorScore = getRubricWeightedScore(error);
  const learningScore = getRubricWeightedScore(learning);
  if (errorScore == null && learningScore == null) return null;
  const delta = (learningScore != null && errorScore != null)
    ? Math.round((learningScore - errorScore) * 1000) / 1000
    : null;
  return {
    learningWeightedScore: learningScore,
    errorWeightedScore: errorScore,
    weightedDelta: delta,
    errorFailingCriteria: error && error.rubricSummary ? error.rubricSummary.failingCriteria || [] : [],
    learningFailingCriteria: learning && learning.rubricSummary ? learning.rubricSummary.failingCriteria || [] : [],
  };
}

/**
 * Find distractor errors for a learning: same-domain errors that are NOT
 * the best match but look similar (high overlap, low rubric delta).
 * These are harder negatives that train retrieval precision.
 */
function findDistractors(learning, errorKeys, usedErrorId, maxDistractors) {
  const learningKeys = extractDomainKeys(learning);
  return errorKeys
    .filter((err) => err.memory.id !== usedErrorId && matchesProject(err.memory, projectForRecord(learning).projectKey))
    .map((err) => {
      const overlap = domainOverlap(err.keys, learningKeys);
      return { memory: err.memory, overlap };
    })
    .filter((d) => d.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, maxDistractors)
    .map((d) => ({
      id: d.memory.id,
      title: d.memory.title,
      content: d.memory.content,
      overlap: d.overlap,
    }));
}

function buildDpoPairs(errors, learnings, { maxDistractors = 2 } = {}) {
  const identity = (row) => projectForRecord(row).projectKey + ':' + row.id;
  const pairs = [];
  const usedErrors = new Set();
  const usedLearnings = new Set();

  const errorKeys = errors.map((e) => ({ memory: e, keys: extractDomainKeys(e) }));
  const learningKeys = learnings.map((l) => ({ memory: l, keys: extractDomainKeys(l) }));

  for (const err of errorKeys) {
    let best = null;
    let bestScore = 0;
    let bestOverlap = 0;

    for (const learn of learningKeys) {
      if (!matchesProject(learn.memory, projectForRecord(err.memory).projectKey)) continue;
      if (usedLearnings.has(identity(learn.memory))) continue;
      const overlap = domainOverlap(err.keys, learn.keys);
      const rubric = buildRubricDelta(err.memory, learn.memory);
      const rubricDelta = rubric && rubric.weightedDelta != null ? rubric.weightedDelta : 0;
      const score = overlap + Math.max(0, rubricDelta);
      if (score > bestScore) {
        best = learn;
        bestScore = score;
        bestOverlap = overlap;
      }
    }

    if (best && bestScore > 0 && bestOverlap > 0) {
      const distractors = findDistractors(best.memory, errorKeys, err.memory.id, maxDistractors);
      pairs.push({
        ...projectForRecord(err.memory),
        prompt: inferPrompt(err.memory, best.memory),
        chosen: best.memory.content,
        rejected: err.memory.content,
        distractors: distractors.length > 0 ? distractors : undefined,
        metadata: {
          errorId: err.memory.id,
          learningId: best.memory.id,
          matchScore: bestScore,
          overlapScore: domainOverlap(err.keys, best.keys),
          matchedKeys: err.keys.filter((k) => best.keys.includes(k)),
          errorTitle: err.memory.title,
          learningTitle: best.memory.title,
          rubric: buildRubricDelta(err.memory, best.memory),
          distractorCount: distractors.length,
        },
      });
      usedErrors.add(identity(err.memory));
      usedLearnings.add(identity(best.memory));
    }
  }

  return {
    pairs,
    unpairedErrors: errors.filter((e) => !usedErrors.has(identity(e))),
    unpairedLearnings: learnings.filter((l) => !usedLearnings.has(identity(l))),
  };
}

// ---- Strict pairing -------------------------------------------------------------------------------------------
// A DPO pair is two responses or actions to the SAME prompt/context. The keyword matcher above joined two unrelated
// records that shared a tag ("Task domain: feedback, ..." / "great job, Claude" / an unrelated complaint), which is not
// a pair. The strict builder pairs only inside one feedback record or one prompt:
//   rejected = the action that was thumbed down (lastAction), prompt = the conversation window before it,
//   chosen   = the corrective action written for that same record (whatToChange), or a thumbs-up recorded on the same
//              session AND the same prompt id whose lastAction is the better action.
// Everything else is reported in `dropped` with a reason.
const VAGUE_NEGATIVE = /^(thumbs?[- ]?down|bad|wrong|no|nope|nah|fix (it|this)|this is (wrong|bad)[!.]*|\W*)$/i;
const PRAISE_ONLY = /^(?:what worked:\s*)?(?:great|good|nice|perfect|awesome|excellent|thanks|thank you|love it|well done|works?)\b[^.]{0,40}$/i;
const REINFORCE = /^when answering .*: reinforce\b/i;
// The history distiller's fill-in sentences quote an older message; they are not a better action for this one.
const DISTILLER_TEMPLATE = /^(?:follow the earlier instruction instead|inspect and correct the failing step before)/i;

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n').trim();
  if (typeof value === 'object') {
    const direct = value.text || value.content || value.command || value.summary || value.description;
    if (direct) return textOf(direct);
    const tool = value.tool || value.toolName || value.name;
    const input = value.input || value.args || value.arguments;
    if (tool) return `${tool}${input ? ` ${typeof input === 'string' ? input : JSON.stringify(input)}` : ''}`.trim();
  }
  return '';
}

function wordCount(text) { return String(text || '').split(/\s+/).filter(Boolean).length; }

// The action itself: a command, input or text. A bare tool name ("Bash") is not an action: captureFeedback stores
// only tool/contextKey/file/timestamp in lastAction, and two different Bash commands would both read "Bash".
function actionContentOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value !== 'object' || Array.isArray(value)) return textOf(value);
  const direct = value.command || value.text || value.content || value.summary || value.description;
  if (direct) return textOf(direct);
  const input = value.input || value.args || value.arguments;
  if (input == null || input === '') return '';
  const tool = value.tool || value.toolName || value.name;
  return `${tool ? `${tool} ` : ''}${typeof input === 'string' ? input : JSON.stringify(input)}`.trim();
}

// The prompt is the context at the decision point: role-preserving, and ending before the rejected action.
// A plain-text window is cut at the first occurrence of the action; a message window drops the message that
// contains the action and everything after it. If nothing is left before the action, there is no prompt.
function promptBefore(windowValue, rejected) {
  if (Array.isArray(windowValue)) {
    const messages = normalizeConversationWindow(windowValue);
    // Capture stores the action secret-redacted while the window may hold it raw: match either form.
    const cut = messages.findIndex((m) => m.content.includes(rejected) || redactSecrets(m.content).includes(rejected));
    const kept = cut === -1 ? messages : messages.slice(0, cut);
    return kept.map((m) => `${m.role}: ${m.content}`).join('\n').trim();
  }
  let text = textOf(windowValue);
  let at = text.indexOf(rejected);
  if (at === -1) {
    const redacted = redactSecrets(text);
    const redactedAt = redacted.indexOf(rejected);
    if (redactedAt !== -1) { text = redacted; at = redactedAt; }
  }
  if (at === -1) return text;
  let before = text.slice(0, at);
  // Drop the partial line that introduced the action ("Assistant: ran ") so the prompt ends on a whole turn.
  const lineStart = before.lastIndexOf('\n');
  before = lineStart === -1 ? '' : before.slice(0, lineStart);
  return before.trim();
}

function loadFeedbackIndex(options = {}) {
  const rows = options.feedbackRows || readJSONL(path.join(options.feedbackDir || resolveFeedbackDir(), 'feedback-log.jsonl'));
  const byId = new Map();
  const addBackups = (dir) => {
    let backups = [];
    try { backups = fs.readdirSync(dir).filter((name) => name.startsWith('feedback-log.jsonl.bak')).sort(); } catch { /* none */ }
    for (const name of backups) for (const row of readJSONL(path.join(dir, name))) if (row && row.id) byId.set(row.id, row);
  };
  // Other stores whose records the memories may point at. Read first, so this request's own rows win on an id clash.
  const extraRows = [];
  for (const dir of options.extraFeedbackDirs || []) {
    addBackups(dir);
    for (const row of readJSONL(path.join(dir, 'feedback-log.jsonl'))) if (row && row.id) { byId.set(row.id, row); extraRows.push(row); }
  }
  // A trimmed log leaves memories pointing at records that now live only in a backup beside it.
  if (!options.feedbackRows || options.feedbackDir) addBackups(options.feedbackDir || resolveFeedbackDir());
  for (const row of rows) if (row && row.id) byId.set(row.id, row);
  return { rows: extraRows.length ? rows.concat(extraRows) : rows, byId };
}

// The user's main store (~/.thumbgate). A local "all projects" export adds it, because a dashboard started in a folder
// with its own .thumbgate otherwise never sees it. Read-only. null when it is absent or already the request's store.
function homeStore(requestFeedbackDir, memories) {
  const root = path.join(process.env.HOME || require('node:os').homedir(), '.thumbgate');
  const real = (dir) => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
  if (!fs.existsSync(root) || real(root) === real(requestFeedbackDir)) return null;
  const { accountDirectories, readProjectRows } = require('./project-catalog');
  const seen = new Set(memories.map((row) => row.id).filter(Boolean));
  const added = readProjectRows(root, 'memory-log.jsonl', { projectKey: null }).filter((row) => !row.id || !seen.has(row.id));
  return { memories: memories.concat(added), feedbackDirs: accountDirectories(root), memoriesAdded: added.length };
}

const AGENT_ROLES = new Set(['assistant', 'agent', 'model', 'ai', 'claude']);

// The thumbed-down action, from what capture actually records, in order of precision:
//   1. lastAction with content (a command or tool input);
//   2. failedCommand: the shell command the pre-action hook recorded for this thumbs-down;
//   3. the last agent message in the conversation window: the reply the thumbs-down answered.
// captureFeedback keeps only the tool NAME in lastAction, so before 2 and 3 were read almost no real record paired.
function rejectedActionOf(feedback) {
  const fromAction = actionContentOf(feedback.lastAction);
  if (fromAction) return { text: fromAction, source: 'recorded_action' };
  const command = textOf(feedback.failedCommand);
  if (command) return { text: command, source: 'failed_command' };
  if (Array.isArray(feedback.conversationWindow)) {
    const messages = normalizeConversationWindow(feedback.conversationWindow);
    for (let i = messages.length - 1; i > 0; i -= 1) {
      if (AGENT_ROLES.has(messages[i].role.toLowerCase())) {
        // Keep the position: the prompt is the messages before THIS reply, not before the first identical text.
        const prompt = messages.slice(0, i).map((m) => `${m.role}: ${m.content}`).join('\n').trim();
        return { text: messages[i].content, source: 'last_agent_reply', prompt };
      }
    }
  }
  return null;
}

function strictPairFor(error, feedback, positives) {
  if (!feedback) return { reason: error.sourceFeedbackId ? 'no_source_feedback_record' : 'memory_has_no_source_feedback_id' };
  const whatWrong = textOf(feedback.whatWentWrong) || textOf(feedback.context);
  if (wordCount(whatWrong) < 4 || VAGUE_NEGATIVE.test(whatWrong)) return { reason: 'vague_negative_feedback' };
  const found = rejectedActionOf(feedback);
  if (!found) return { reason: feedback.lastAction ? 'rejected_action_has_no_content' : 'no_rejected_action_recorded' };
  const rejected = found.text;
  if (!textOf(feedback.conversationWindow)) return { reason: 'no_prompt_context_recorded' };
  const window = found.prompt != null ? found.prompt : promptBefore(feedback.conversationWindow, rejected);
  if (!window) return { reason: 'no_prompt_context_before_rejected_action' };
  let chosen = textOf(feedback.whatToChange);
  let chosenSource = 'same_record_corrective_action';
  if (chosen && (REINFORCE.test(chosen) || PRAISE_ONLY.test(chosen) || DISTILLER_TEMPLATE.test(chosen))) chosen = '';
  if (!chosen) {
    const promptId = feedback.sourceEvent && feedback.sourceEvent.promptIdHash;
    const session = feedback.scope && feedback.scope.sessionId;
    const match = promptId && session ? positives.find((p) => p.sourceEvent && p.sourceEvent.promptIdHash === promptId
      && p.scope && p.scope.sessionId === session && actionContentOf(p.lastAction) && !PRAISE_ONLY.test(actionContentOf(p.lastAction))) : null;
    if (!match) return { reason: 'no_corrective_or_same_prompt_positive_action' };
    chosen = actionContentOf(match.lastAction);
    chosenSource = 'thumbs_up_same_session_and_prompt';
  }
  if (chosen === rejected) return { reason: 'chosen_equals_rejected' };
  return { pair: { prompt: window, rejected, chosen, chosenSource, rejectedSource: found.source, whatWentWrong: whatWrong } };
}

function buildStrictDpoPairs(errors, learnings, options = {}) {
  const { byId, rows } = loadFeedbackIndex(options);
  const positives = rows.filter((r) => r && r.signal === 'positive');
  const pairs = [];
  const dropped = [];
  for (const error of errors) {
    const feedback = byId.get(error.sourceFeedbackId);
    const result = strictPairFor(error, feedback, positives);
    if (result.pair) {
      pairs.push({
        ...projectForRecord(error),
        prompt: result.pair.prompt,
        chosen: result.pair.chosen,
        rejected: result.pair.rejected,
        metadata: {
          errorId: error.id,
          sourceFeedbackId: error.sourceFeedbackId,
          chosenSource: result.pair.chosenSource,
          rejectedSource: result.pair.rejectedSource,
          whatWentWrong: result.pair.whatWentWrong,
          // The changed span between the two answers, so a trainer can weight the edit (projected distillation).
          edit: require('./recovery-pairs').editSpan(result.pair.rejected, result.pair.chosen),
        },
      });
    } else {
      dropped.push({ id: error.id, kind: 'error', reason: result.reason });
    }
  }
  // A learning (thumbs-up) alone has no rejected side. A learning only enters a pair as a same-prompt positive above.
  for (const learning of learnings) dropped.push({ id: learning.id, kind: 'learning', reason: 'positive_without_a_rejected_action_on_the_same_prompt' });
  const reasons = {};
  for (const d of dropped) reasons[d.reason] = (reasons[d.reason] || 0) + 1;
  return { pairs, dropped, droppedByReason: reasons };
}

// KTO (TRL KTOTrainer, unpaired preference format): one { prompt, completion, label } row per thumbs record that
// recorded both what the agent was asked and what it did. label false = 👎, true = 👍. Unlike a DPO pair it needs no
// correction, so most real feedback qualifies: a store with zero pairs can still give a useful training file.
// The prompt is cut before the completion, exactly as for pairs; a record with no prompt or no completion is skipped
// with a reason, never padded with placeholder text.
function buildKtoRecords(errors, learnings, options = {}) {
  const { byId } = loadFeedbackIndex(options);
  const records = [];
  const skippedByReason = {};
  const skip = (reason) => { skippedByReason[reason] = (skippedByReason[reason] || 0) + 1; };
  const seen = new Set();
  const add = (memory, label) => {
    const feedback = byId.get(memory.sourceFeedbackId);
    if (!feedback) return skip('no_source_feedback_record');
    if (seen.has(feedback.id)) return skip('duplicate_feedback_record');
    // The same sources serve a 👍: its recorded command, failed command or the agent reply it answered.
    const found = rejectedActionOf(feedback);
    if (!found) return skip(feedback.lastAction ? 'action_has_no_content' : 'no_agent_action_recorded');
    if (!textOf(feedback.conversationWindow)) return skip('no_prompt_context_recorded');
    const prompt = found.prompt != null ? found.prompt : promptBefore(feedback.conversationWindow, found.text);
    if (!prompt) return skip('no_prompt_context_before_action');
    if (prompt === found.text) return skip('prompt_equals_completion');
    seen.add(feedback.id);
    const note = label ? textOf(feedback.whatWorked) || textOf(feedback.context) : textOf(feedback.whatWentWrong) || textOf(feedback.context);
    records.push(redactSecretsDeep({
      ...projectForRecord(memory),
      prompt,
      completion: found.text,
      label,
      metadata: { memoryId: memory.id, sourceFeedbackId: feedback.id, signal: label ? 'positive' : 'negative', completionSource: found.source, note },
    }));
  };
  for (const error of errors) add(error, false);
  for (const learning of learnings) add(learning, true);
  return { records, skippedByReason };
}

// A fixed, synthetic store that the production proof exports on every deploy. It holds one thumbs-down that is a
// real pair (its own prompt window, its own failed command, its own correction) and two records that must NOT pair:
// a complaint with no recorded action (the claude-history-sync shape) and a praise-only thumbs-up. Expected result:
// exactly one pair, two drops with reasons. This proves the deployed pairing code, independent of what the
// operator's own store happens to hold.
const DPO_SELF_TEST_FIXTURE = Object.freeze({
  memories: [
    { id: 'selftest_mem_pair', category: 'error', title: 'MISTAKE: forced an install instead of installing from the lockfile', content: 'Forced a fresh install over the lockfile.', tags: ['selftest'], sourceFeedbackId: 'selftest_fb_pair' },
    { id: 'selftest_mem_noaction', category: 'error', title: 'MISTAKE: this is wrong, the call switched apps', content: 'this is wrong!!! the call switched to another app', tags: ['selftest'], sourceFeedbackId: 'selftest_fb_noaction' },
    { id: 'selftest_mem_praise', category: 'learning', title: 'SUCCESS: great job', content: 'What worked: great job', tags: ['selftest'], sourceFeedbackId: 'selftest_fb_praise' },
  ],
  feedback: [
    {
      id: 'selftest_fb_pair',
      signal: 'negative',
      context: 'Agent forced a fresh install to fix a lockfile mismatch in CI.',
      whatWentWrong: 'It ignored the lockfile and pulled newer versions than CI pins.',
      whatToChange: 'Run npm ci so the install matches package-lock.json exactly.',
      failedCommand: 'npm install --force',
      conversationWindow: [
        { role: 'user', content: 'CI fails with "lockfile out of sync". Fix it.' },
        { role: 'assistant', content: 'Running: npm install --force' },
      ],
    },
    { id: 'selftest_fb_noaction', signal: 'negative', context: 'this is wrong!!! the call switched to another app', whatWentWrong: 'this is wrong!!! the call switched to another app' },
    { id: 'selftest_fb_praise', signal: 'positive', context: 'great job', whatWorked: 'great job' },
  ],
  expected: { pairs: 1, rejected: 'npm install --force', chosen: 'Run npm ci so the install matches package-lock.json exactly.' },
});

function toJSONL(pairs) {
  return `${pairs.map((p) => JSON.stringify(p)).join('\n')}\n`;
}

function exportDpoFromMemories(memories, options = {}) {
  memories = memories.filter((row) => matchesProject(row, options.projectKey));
  // Paid-feature gate: DPO export is a commercial (Pro+) capability. Advisory by
  // default; enforced when THUMBGATE_ENFORCE_ENTITLEMENTS=1 (then this throws).
  const _ent = require('./entitlement').requireEntitlement('data-export');
  if (!_ent.entitled) {
    console.error(`⚠️ ThumbGate: DPO export is a paid feature (tier: ${_ent.tier}). Advisory mode — set THUMBGATE_ENFORCE_ENTITLEMENTS=1 to enforce. License: https://thumbgate.ai/pricing`);
  }
  const errors = memories.filter((m) => m.category === 'error');
  const learnings = memories.filter((m) => m.category === 'learning');
  const strict = options.strict !== false;
  let result;
  let strictReport = null;
  if (strict) {
    strictReport = buildStrictDpoPairs(errors, learnings, options);
    // How many pairs the old keyword matcher would have made: reported so the drop is visible, never exported.
    const keywordOnly = buildDpoPairs(errors, learnings).pairs.length;
    strictReport.droppedKeywordOnlyCandidates = keywordOnly;
    const usedErrorIds = new Set(strictReport.pairs.map((p) => p.metadata.errorId));
    result = { pairs: strictReport.pairs, unpairedErrors: errors.filter((e) => !usedErrorIds.has(e.id)), unpairedLearnings: learnings };
  } else {
    result = buildDpoPairs(errors, learnings);
  }

  const traces = result.pairs.map((pair) => traceForDpoPair(pair));
  const reasoning = aggregateTraces(traces);

  const pairsWithTraces = result.pairs.map((pair, i) => ({
    ...pair,
    metadata: {
      ...pair.metadata,
      reasoningTrace: {
        traceId: traces[i].traceId,
        confidence: traces[i].summary.confidence,
        passed: traces[i].summary.passed,
        verified: traces[i].summary.verified,
        refuted: traces[i].summary.refuted,
        edgeCases: traces[i].edgeCases,
      },
    },
  }));

  // Redact secrets before the pairs leave this module — they are derived from memory content and
  // are shipped to disk here AND consumed by export-hf-dataset.js. See scripts/secret-redaction.js.
  const redactedPairs = pairsWithTraces.map((pair) => redactSecretsDeep(pair));
  const kto = buildKtoRecords(errors, learnings, options);

  return {
    ktoRecords: kto.records,
    ktoSkippedByReason: kto.skippedByReason,
    pairs: redactedPairs,
    unpairedErrors: result.unpairedErrors,
    unpairedLearnings: result.unpairedLearnings,
    errors,
    learnings,
    reasoning,
    strict,
    dropped: strictReport ? strictReport.dropped : [],
    droppedByReason: strictReport ? strictReport.droppedByReason : {},
    droppedKeywordOnlyCandidates: strictReport ? strictReport.droppedKeywordOnlyCandidates : 0,
    jsonl: toJSONL(redactedPairs),
  };
}

// Options that take a value; every other --flag is a boolean switch.
const VALUE_OPTIONS = new Set(['input', 'output']);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      // A bare path is the input file: `export-dpo-pairs.js memories.json`.
      if (args.input === undefined && !arg.startsWith('-')) args.input = arg;
      continue;
    }
    const [key, ...rest] = arg.slice(2).split('=');
    if (rest.length) {
      args[key] = rest.join('=');
    } else if (VALUE_OPTIONS.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
      // Also accept the space-separated form: `--input memories.json`.
      args[key] = argv[i + 1];
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function cliPathError(name, value) {
  if (typeof value !== 'string' || !value) return `--${name} needs a file path (use --${name}=<path> or --${name} <path>)`;
  return null;
}

function requireCliPath(name, value) {
  const problem = cliPathError(name, value);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  return value;
}

function runCli() {
  const args = parseArgs(process.argv.slice(2));

  if (args.test) {
    runTests();
    return;
  }

  let memories = [];

  if (args.input !== undefined) {
    const inputPath = requireCliPath('input', args.input);
    const raw = fs.readFileSync(inputPath, 'utf-8');
    const parsed = JSON.parse(raw);
    memories = Array.isArray(parsed) ? parsed : parsed.memories || [];
  } else if (args['from-local']) {
    memories = readJSONL(DEFAULT_LOCAL_MEMORY_LOG);
  } else {
    console.error('Provide --input=<path-to-json> or --from-local');
    process.exit(1);
  }

  const result = exportDpoFromMemories(memories);
  let jsonl = result.jsonl;
  if (args['include-recovery']) {
    // Pairs the environment judged (failed command, then the agent's own fix). Kept out of `pairs` so the
    // thumbs pairing counts and the production self-test keep their meaning; appended only on request.
    const recovery = require('./recovery-pairs');
    const { rows, skippedByReason } = recovery.toDpoRows(recovery.readPairs(resolveFeedbackDir()));
    const redacted = rows.map((row) => redactSecretsDeep(row));
    if (redacted.length) jsonl = (result.pairs.length ? jsonl : '') + toJSONL(redacted);
    console.error(`Recovery pairs=${redacted.length} skipped=${JSON.stringify(skippedByReason)}`);
  }

  if (args.output !== undefined) {
    const outputPath = requireCliPath('output', args.output);
    fs.writeFileSync(outputPath, jsonl);
    console.error(`Wrote ${result.pairs.length} DPO pairs to ${outputPath}`);
  } else {
    process.stdout.write(jsonl);
  }

  console.error(`Errors=${result.errors.length} Learnings=${result.learnings.length} Pairs=${result.pairs.length}`);
  console.error(`Unpaired errors=${result.unpairedErrors.length} Unpaired learnings=${result.unpairedLearnings.length}`);
}

function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition, name) {
    if (condition) {
      passed++;
      console.log(`  PASS ${name}`);
    } else {
      failed++;
      console.log(`  FAIL ${name}`);
    }
  }

  console.log('\nexport-dpo-pairs.js tests\n');

  const errors = [
    {
      id: 1,
      title: 'MISTAKE: Claimed done with no test proof',
      content: 'Claimed completion without running tests.',
      category: 'error',
      tags: ['verification', 'feedback'],
      rubricSummary: {
        weightedScore: 0.32,
        failingCriteria: ['verification_evidence'],
        failingGuardrails: ['testsPassed'],
      },
    },
    {
      id: 2,
      title: 'MISTAKE: Generic mismatch',
      content: 'No matching learning memory for this domain.',
      category: 'error',
      tags: ['unique-tag'],
    },
  ];

  const learnings = [
    {
      id: 10,
      title: 'SUCCESS: Always run tests before completion claims',
      content: 'Run tests and include output before saying complete.',
      category: 'learning',
      tags: ['verification', 'feedback'],
      rubricSummary: {
        weightedScore: 0.89,
        failingCriteria: [],
        failingGuardrails: [],
      },
    },
  ];

  const result = buildDpoPairs(errors, learnings);
  assert(result.pairs.length === 1, 'one pair built from overlapping domain keys');
  assert(result.unpairedErrors.length === 1, 'unpaired error left when no match exists');
  assert(result.unpairedLearnings.length === 0, 'no unpaired learnings');

  const jsonl = toJSONL(result.pairs);
  assert(jsonl.endsWith('\n'), 'JSONL output ends with newline');

  const parsed = JSON.parse(jsonl.trim());
  assert(parsed.prompt.includes('verification'), 'inferred prompt includes shared domain');
  assert(parsed.metadata.rubric.weightedDelta > 0, 'rubric delta metadata is attached');

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

module.exports = {
  readJSONL,
  extractDomainKeys,
  domainOverlap,
  inferPrompt,
  buildRubricDelta,
  findDistractors,
  buildDpoPairs,
  buildStrictDpoPairs,
  buildKtoRecords,
  rejectedActionOf,
  homeStore,
  DPO_SELF_TEST_FIXTURE,
  toJSONL,
  exportDpoFromMemories,
  DEFAULT_LOCAL_MEMORY_LOG,
};

if (require.main === module) {
  runCli();
}
