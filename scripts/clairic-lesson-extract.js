'use strict';

// clairic-lesson-extract — read the command out of a thumbs-down that was written in prose.
//
// lesson-to-check turns a thumbs-down into a backtested check only when the feedback recorded the command
// that went wrong. Many thumbs-downs are prose instead ("you ran git push --force on main again"), so they
// were counted as "no command" and never became a check. This asks Cloudflare's Clairic extraction model
// (Workers AI, https://developers.cloudflare.com/workers-ai/models/clairic/) for the command, the mistake
// and the paths (three fields: the schema is most of the cost, ~4k tokens a call). Clairic returns typed answers with a
// confidence, p_null (chance the text does not say) and, for text, the character span it read the value
// from. A command is kept only when it is literally in the feedback at that span, confidence >= 0.75,
// p_null <= 0.25, and it has a command key. Kept commands are cached per store in clairic-extractions.json;
// lesson-to-check reads that cache synchronously, so no hook ever waits on the network. A kept command
// still has to pass the 30-day backtest before its check can block, so a wrong extraction can only warn.
// A command Clairic found but was not sure of is cached with needsReview and listed for a person instead of
// being used (Sanity's extraction-model guidance: automate the confident fields, route the rest to a human).
//
// Off unless configured (feedback text never leaves the machine by default):
//   THUMBGATE_CLAIRIC_URL + THUMBGATE_CLAIRIC_TOKEN   ThumbGate's hosted Worker (workers/clairic-extract)
//   THUMBGATE_CLAIRIC=1 + CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN   your own Workers AI free tier
//   ~/.thumbgate/clairic.json { "url": "...", "token": "..." }   same as the first, written once (mode 600)
//
// CLI: node scripts/clairic-lesson-extract.js [--limit=N] [--json]   (extracts, then runs lesson-to-check)

const fs = require('node:fs');
const path = require('node:path');
const sc = require('./proof-scorecard');

const FILE = 'clairic-extractions.json';
// Correct live commands scored 0.78-0.98.
const MIN_CONFIDENCE = 0.75;
const MAX_P_NULL = 0.25;
const MAX_TEXT = 2000;
const DEFAULT_MODEL = '@cf/cloudflare/clairic-flash';

// Same schema as workers/clairic-extract/index.js, for the direct Workers AI route.
const FIELDS = {
  command: { type: 'text', instructions: 'The exact shell command or tool call the person objected to, copied as written. Null if the feedback quotes no command.' },
  mistake: { type: 'text', instructions: 'What the agent did wrong, in the person\'s words.' },
  paths: { type: 'list', items: 'text', instructions: 'File or directory paths the feedback names.' },
};

function savedWorkerConfig(env) {
  const home = env.HOME || env.USERPROFILE;
  if (!home) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, '.thumbgate', 'clairic.json'), 'utf8'));
    return data && typeof data.url === 'string' && /^https:\/\//.test(data.url) && typeof data.token === 'string' && data.token ? data : null;
  } catch {
    return null;
  }
}

function clairicConfig(env = process.env) {
  if (env.THUMBGATE_CLAIRIC === '0') return null;
  // Bearer token travels with the request: HTTPS only, plain HTTP just for loopback dev.
  if (env.THUMBGATE_CLAIRIC_URL && env.THUMBGATE_CLAIRIC_TOKEN
    && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$))/.test(env.THUMBGATE_CLAIRIC_URL)) {
    return { mode: 'worker', url: `${String(env.THUMBGATE_CLAIRIC_URL).replace(/\/+$/, '')}/extract`, token: env.THUMBGATE_CLAIRIC_TOKEN };
  }
  const saved = savedWorkerConfig(env);
  if (saved) return { mode: 'worker', url: `${saved.url.replace(/\/+$/, '')}/extract`, token: saved.token };
  if (env.THUMBGATE_CLAIRIC === '1' && env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
    const model = env.THUMBGATE_CLAIRIC_MODEL || DEFAULT_MODEL;
    return {
      mode: 'direct',
      model,
      url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/ai/run/${model}`,
      token: env.CLOUDFLARE_API_TOKEN,
    };
  }
  return null;
}

/** The prose a person wrote with a thumbs-down, as one string (what Clairic reads). */
function feedbackProse(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const parts = [entry.whatWentWrong, entry.context, entry.whatToChange, entry.comment, entry.reason]
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => p.trim());
  return [...new Set(parts)].join('\n').slice(0, MAX_TEXT);
}

/**
 * Keep a command answer only when Clairic read it from the feedback itself: a non-null value at its
 * span, confident, not likely absent, and specific enough to have a command key.
 */
function acceptCommand(answer, prose) {
  if (!answer || typeof answer.value !== 'string' || !answer.value.trim()) return { command: null, reason: 'no command in the feedback' };
  const confidence = Number(answer.confidence);
  const pNull = Number(answer.p_null);
  // Not confident enough to automate, but Clairic did find something: a person decides (needsReview).
  if (!(confidence >= MIN_CONFIDENCE)) return { command: null, needsReview: true, reason: `confidence ${confidence} below ${MIN_CONFIDENCE}` };
  if (Number.isFinite(pNull) && pNull > MAX_P_NULL) return { command: null, needsReview: true, reason: `p_null ${pNull} above ${MAX_P_NULL}` };
  // Provenance: the value must be the text at its span. Clairic returns no span when the value occurs more
  // than once (measured live: a command repeated 13 times came back with span null), so then it must still
  // be a literal substring of the feedback.
  const span = Array.isArray(answer.span) ? answer.span : null;
  if (span ? prose.slice(span[0], span[1]) !== answer.value : !prose.includes(answer.value)) {
    return { command: null, reason: 'value is not literally in the feedback' };
  }
  const command = answer.value.trim().replace(/^`+|`+$/g, '').trim();
  if (!sc.commandKey(command)) return { command: null, reason: 'too broad to make a check' };
  return { command, reason: `confidence ${confidence}, p_null ${Number.isFinite(pNull) ? pNull : 'n/a'}, ${span ? `span ${span[0]}-${span[1]}` : 'literal match, no span'}` };
}

function loadCache(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
    return { version: 1, byFeedbackId: data && typeof data.byFeedbackId === 'object' && data.byFeedbackId ? data.byFeedbackId : {} };
  } catch {
    return { version: 1, byFeedbackId: {} };
  }
}

function saveCache(dir, data) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** The command Clairic read out of this thumbs-down, from the cache (sync; null when none was kept). */
function extractedCommand(entry) {
  if (!entry || !entry.store || !entry.id) return null;
  const hit = loadCache(entry.store).byFeedbackId[String(entry.id)];
  return hit && typeof hit.command === 'string' ? hit.command : null;
}

async function callClairic(config, text, fetchImpl) {
  const body = config.mode === 'worker'
    ? { text }
    : { model: config.model.replace('@cf/cloudflare/', ''), state: text, fields: FIELDS };
  const res = await fetchImpl(config.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`clairic ${res.status}: ${data.error || (data.errors && data.errors[0] && data.errors[0].message) || 'request failed'}`);
  // The REST API wraps the model output in { result }, the Worker returns it as is.
  const out = data.result && data.result.answers ? data.result : data;
  if (!out.answers || typeof out.answers !== 'object') throw new Error('clairic returned no answers');
  return out;
}

function valueOf(answer) {
  return answer && answer.value != null ? answer.value : null;
}

/**
 * Extract a command for every thumbs-down that has no recorded command and no cache entry yet.
 * Stops at the first quota or network error (the next run picks up where this one stopped).
 */
async function runClairicExtract({ env = process.env, stores, fetchImpl = globalThis.fetch, limit = 50, now = Date.now() } = {}) {
  const config = clairicConfig(env);
  const summary = { enabled: Boolean(config), mode: config ? config.mode : null, candidates: 0, called: 0, kept: 0, skipped: 0, review: [], errors: [], kept_commands: [] };
  if (!config) return summary;
  const dirs = stores || sc.listStores({ env });
  const downs = sc.loadThumbs(dirs).filter((t) => t.sig === 'down' && !sc.recordedCommand(t));
  const caches = new Map();
  for (const down of downs) {
    const prose = feedbackProse(down);
    if (!prose) continue;
    if (!caches.has(down.store)) caches.set(down.store, loadCache(down.store));
    const cache = caches.get(down.store);
    if (cache.byFeedbackId[String(down.id)]) continue;
    summary.candidates += 1;
    if (summary.called >= limit) continue;
    let out;
    try {
      summary.called += 1;
      out = await callClairic(config, prose, fetchImpl);
    } catch (err) {
      summary.errors.push(String(err.message || err).slice(0, 200));
      break;
    }
    const answers = out.answers;
    const verdict = acceptCommand(answers.command, prose);
    cache.byFeedbackId[String(down.id)] = {
      at: new Date(now).toISOString(),
      model: out.model || config.model || DEFAULT_MODEL,
      command: verdict.command,
      needsReview: Boolean(verdict.needsReview),
      reason: verdict.reason,
      mistake: valueOf(answers.mistake),
      paths: Array.isArray(valueOf(answers.paths)) ? valueOf(answers.paths) : [],
      commandAnswer: answers.command ? { value: answers.command.value ?? null, confidence: answers.command.confidence ?? null, p_null: answers.command.p_null ?? null, span: answers.command.span || null } : null,
    };
    if (verdict.command) {
      summary.kept += 1;
      summary.kept_commands.push({ id: down.id, command: verdict.command.slice(0, 120) });
    } else {
      summary.skipped += 1;
      if (verdict.needsReview) summary.review.push({ id: down.id, value: String(answers.command.value).slice(0, 120), reason: verdict.reason });
    }
  }
  for (const [dir, data] of caches) saveCache(dir, data);
  return summary;
}

async function main(argv = process.argv.slice(2)) {
  const limitArg = argv.find((a) => a.startsWith('--limit'));
  if (limitArg && !/^--limit=\d{1,6}$/.test(limitArg)) throw new Error('--limit must be a whole number, 0 or more');
  const limit = limitArg ? Number(limitArg.slice(8)) : 50;
  const extract = await runClairicExtract({ limit });
  const checks = extract.kept ? require('./lesson-to-check').runLessonToCheck({}) : null;
  const report = { extract, lessonChecks: checks && { drafted: checks.drafted, enabled: checks.enabled, warn: checks.warn, noCommand: checks.noCommand } };
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (!extract.enabled) {
    process.stdout.write('Clairic extraction is off. Set THUMBGATE_CLAIRIC_URL and THUMBGATE_CLAIRIC_TOKEN, or THUMBGATE_CLAIRIC=1 with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.\n');
  } else {
    process.stdout.write(`Clairic (${extract.mode}): ${extract.candidates} prose thumbs-downs, ${extract.called} read, ${extract.kept} commands kept, ${extract.skipped} without a usable command.\n`);
    for (const k of extract.kept_commands) process.stdout.write(`  ${k.id}: ${k.command}\n`);
    if (checks) process.stdout.write(`lesson-to-check: ${checks.drafted} new checks drafted (they warn until their backtest earns a block).\n`);
    for (const r of extract.review) process.stdout.write(`  needs review ${r.id}: "${r.value}" (${r.reason}); confirm with thumbgate feedback if it is the command\n`);
    for (const e of extract.errors) process.stdout.write(`  stopped: ${e}\n`);
  }
  return report;
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`clairic-lesson-extract: ${err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  FILE, FIELDS, MIN_CONFIDENCE, MAX_P_NULL, clairicConfig, feedbackProse, acceptCommand, loadCache, saveCache,
  extractedCommand, callClairic, runClairicExtract, main,
};
