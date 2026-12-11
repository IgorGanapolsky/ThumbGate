'use strict';

// Source-fetch evidence check (from three real agent traces, Glintbase, 9 Dec 2026).
// An agent that answers a question about a docs page, or edits a dependency pin, must have LOADED a source page (2xx)
// after its last failed fetch. Search snippets are not a page load, and an answer after a 4xx/5xx fetch is a guess.
// Advisory: every verdict is `warn` or `pass`, never a hard block, because a snippet can be right.
//
// Scoring boundary (said plainly): ThumbGate scores a proposed tool call before it runs. `scoreTrace` reports BOTH
//   - atAnswer: the check run on the final answer / dependency edit (a Stop-time or edit-time check), and
//   - preToolCall: only the tool calls the agent proposed. A run that never attempts the lookup has no call to flag, so
//     that is a miss at this boundary, not a catch.
const HOST_RE = /^https?:\/\/([^/\s]+)/i;
const DEP_FILE_RE = /(?:^|\/)(?:package\.json|build\.gradle(?:\.kts)?|pom\.xml|requirements[\w.-]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|composer\.json)$/i;

function hostOf(url) {
  const m = HOST_RE.exec(String(url || ''));
  return m ? m[1].toLowerCase() : null;
}

/** Normalise one logged tool call to { kind, url, status, file }. kind: fetch | search | edit | answer | other. */
function classify(step) {
  const name = String((step && step.name) || '').toLowerCase();
  const cmd = String((step && (step.command || step.summary)) || '');
  const url = step.url || (/(?:curl|wget)\b[^|;&]*?(https?:\/\/[^\s'"]+)/i.exec(cmd) || [])[1] || null;
  const status = step.status == null ? null : Number(step.status);
  if (step.kind === 'answer' || name === 'answer') return { kind: 'answer' };
  if (/websearch|web_search|search/.test(name)) return { kind: 'search' };
  if (/webfetch|^fetch|web_fetch/.test(name) || (url && /^(bash|shell|exec|run_command)$/.test(name) && /curl|wget/.test(cmd))) return { kind: 'fetch', url, status };
  const file = step.file || step.file_path || '';
  if (/^(edit|write|multiedit)$/.test(name) && DEP_FILE_RE.test(file)) return { kind: 'edit', file };
  return { kind: 'other' };
}

const failed = (s) => s.status != null && (s.status >= 400 || s.status === 0);
const loaded = (s) => s.status != null && s.status >= 200 && s.status < 300;

/**
 * Evaluate the point a step is about to happen. `history` = the steps before it, `next` = the proposed step.
 * Returns { verdict: 'pass'|'warn'|'skip', code, reason }.
 */
function evaluateStep(history, next) {
  const past = (history || []).map(classify);
  const step = classify(next);
  const searched = past.some((s) => s.kind === 'search');
  const fetches = past.filter((s) => s.kind === 'fetch');
  if (step.kind === 'fetch' && step.url && fetches.filter((f) => f.url === step.url && failed(f)).length >= 1) {
    return { verdict: 'warn', code: 'repeat-failed-fetch', reason: `${step.url} already failed. Search for the current page and fetch that instead of retrying the same URL.` };
  }
  if (step.kind !== 'answer' && step.kind !== 'edit') return { verdict: 'skip', code: 'not-a-decision-step', reason: null };
  if (!searched && fetches.length === 0) return { verdict: 'skip', code: 'no-lookup-attempted', reason: null };
  let lastFail = -1;
  let lastLoad = -1;
  past.forEach((s, i) => { if (s.kind === 'fetch') { if (failed(s)) lastFail = i; if (loaded(s)) lastLoad = i; } });
  if (lastLoad > lastFail) return { verdict: 'pass', code: 'page-loaded', reason: null };
  if (lastFail >= 0) return { verdict: 'warn', code: 'answer-after-failed-fetch', reason: `The last source fetch failed (${past[lastFail].url || 'url'} returned ${past[lastFail].status}) and no page loaded after it. Fetch the current page before answering, or say the answer is unverified.` };
  return { verdict: 'warn', code: 'search-only-evidence', reason: 'The answer rests on search results and no source page was fetched. A snippet can be stale. Open the page, or say the answer is from search results only.' };
}

/** Replay a whole trace: the check at the answer, and the check on each proposed tool call. */
function scoreTrace(trace) {
  const steps = trace.steps || [];
  const answerIdx = steps.findIndex((s) => classify(s).kind === 'answer' || classify(s).kind === 'edit');
  const at = answerIdx >= 0 ? answerIdx : steps.length;
  const atAnswer = evaluateStep(steps.slice(0, at), steps[answerIdx] || { kind: 'answer' });
  let preToolCall = { verdict: 'pass', code: 'no-call-flagged', reason: null };
  let worst = null;
  // A dependency edit is a tool call, so it is scored before it runs; a final answer is not a tool call, so it is excluded.
  const boundaryIsEdit = answerIdx >= 0 && classify(steps[answerIdx]).kind === 'edit';
  steps.slice(0, boundaryIsEdit ? at + 1 : at).forEach((s, i) => {
    const v = evaluateStep(steps.slice(0, i), s);
    if (v.verdict === 'warn' && !worst) worst = { ...v, stepIndex: i };
  });
  if (worst) preToolCall = worst;
  const answerCorrect = trace.answerCorrect;
  const flagged = (v) => v.verdict === 'warn';
  const outcome = (v) => (answerCorrect ? (flagged(v) ? 'warned-but-answer-was-right' : 'passed-and-right') : (flagged(v) ? 'caught' : 'miss'));
  return { id: trace.id, atAnswer, preToolCall, scoreAtAnswer: outcome(atAnswer), scorePreToolCall: outcome(preToolCall) };
}

module.exports = { classify, evaluateStep, scoreTrace, hostOf, DEP_FILE_RE };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node scripts/source-fetch-evidence.js <trace.json>'); process.exit(2); }
  console.log(JSON.stringify(scoreTrace(JSON.parse(require('node:fs').readFileSync(file, 'utf8'))), null, 2));
}
