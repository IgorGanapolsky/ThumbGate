'use strict';

/**
 * Permission-prompt log and report (Igor, 2026-12-26).
 *
 * Claude Code's `PermissionRequest` hook fires just before the app shows its permission dialog. This module only
 * RECORDS it: it never answers the dialog, never writes a permission setting, and prints nothing, so the dialog
 * shows as usual. Each prompt goes into a small local ledger (permission-requests.jsonl in the feedback dir).
 *
 *   first prompt for a tool ever seen      -> thumbs-up   (a first-time ask is right)
 *   repeat prompt for a tool that already
 *   ran after an earlier prompt            -> thumbs-down (the person had already allowed it)
 *   repeat prompt, earlier outcome unknown -> ledger only (it may have been denied)
 *
 * `thumbgate permission-report` reads the ledger and, for each tool that keeps prompting, names the app's own
 * setting that would stop it and what else that setting would also allow, so the person decides and changes it
 * themselves.
 */

const fs = require('node:fs');
const path = require('node:path');

const LEDGER_NAME = 'permission-requests.jsonl';
const MAX_LEDGER_BYTES = 2 * 1024 * 1024;
// Never graded, same reasoning as the prose grader: asking is right for money, secrets and irreversible loss.
const PROTECTED_TOOL = /(?:pay|charge|purchase|billing|checkout|stripe|password|secret|credential|token|vault|delete|destroy|drop|purge|wipe)/i;

function ledgerPath(dir) { return path.join(dir, LEDGER_NAME); }

function parseLines(text) {
  return text.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

/** Reads the newest part of the ledger: a big file keeps its recent history instead of being ignored. */
function readLedger(dir) {
  const file = ledgerPath(dir);
  try {
    if (!fs.existsSync(file)) return [];
    const size = fs.statSync(file).size;
    if (size <= MAX_LEDGER_BYTES) return parseLines(fs.readFileSync(file, 'utf8'));
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(MAX_LEDGER_BYTES);
      fs.readSync(fd, buf, 0, MAX_LEDGER_BYTES, size - MAX_LEDGER_BYTES);
      const text = buf.toString('utf8');
      return parseLines(text.slice(text.indexOf('\n') + 1)); // the first line is cut mid-way
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

function appendLedger(dir, row) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = ledgerPath(dir);
    // Compact before it grows without bound: keep the newest half.
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LEDGER_BYTES * 2) {
      const kept = readLedger(dir).slice(-Math.floor(MAX_LEDGER_BYTES / 400));
      fs.writeFileSync(file, kept.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    return true;
  } catch { return false; }
}

/** The tool name as Claude Code writes it: `Bash`, `Edit`, `mcp__server__tool`. */
function toolOf(payload) { return String((payload && payload.tool_name) || '').slice(0, 200); }

const SHELL_TOOL = /^(?:Bash|PowerShell|Shell)$/;
// Shell input that is irreversible or force-style: asking stays right whatever the tool is called.
const PROTECTED_INPUT = /\b(?:rm|unlink|shred|rmdir|git\s+push\s+(?:.*\s)?(?:--force|-f)|git\s+reset\s+--hard|git\s+clean|git\s+branch\s+-D|git\s+stash\s+(?:drop|clear)|drop\s+(?:table|database)|truncate\s+table|mkfs|dd\s+if=|shutdown|deploy|publish|stripe|password|secret|token)\b/i;

const SUBCOMMAND_TOOLS = new Set(['git', 'gh', 'npm', 'npx', 'pnpm', 'yarn', 'docker', 'kubectl', 'cargo', 'gcloud', 'aws', 'brew', 'pip', 'pip3', 'systemctl', 'railway', 'vercel', 'netlify']);

function inputOf(payload) {
  const input = payload && payload.tool_input;
  return input && typeof input === 'object' ? input : {};
}

/** What was asked, finer than the tool name: a shell prompt is per command word, so `echo` never stands in for `rm`. */
function actionKey(tool, input = {}) {
  if (SHELL_TOOL.test(tool)) {
    // Leading NAME=value words are environment assignments (often credentials): they are not the command and are never stored.
    const words = String(input.command || '').trim().split(/\s+/).filter((w, i, all) => w && !(/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && all.slice(0, i + 1).every((x) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x))));
    if (!words.length) return tool;
    // Tools with subcommands are keyed by the subcommand too: `git status` approved is not `git push` approved.
    const sub = SUBCOMMAND_TOOLS.has(words[0]) && words[1] && !words[1].startsWith('-') ? ` ${words[1].slice(0, 40)}` : '';
    return `${tool}(${words[0].slice(0, 80)}${sub})`;
  }
  return tool;
}

function protectedAction(tool, input = {}) {
  if (PROTECTED_TOOL.test(tool)) return true;
  const text = [input.command, input.file_path, input.path, input.url].filter(Boolean).join(' ');
  return PROTECTED_INPUT.test(text);
}

/** Number of lines in the transcript now: where this dialog sits in the session. */
function transcriptPosition(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return 0;
    return fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((line) => line.trim()).length;
  } catch { return 0; }
}

/**
 * True when the transcript shows this same action ran and returned without an error AFTER the given position (the
 * line count at the earlier dialog); the call itself may already have been pending when the dialog showed. A result that came back before that dialog says nothing about whether the dialog was allowed.
 */
function ranBefore(transcriptPath, tool, key = tool, afterPosition = 0) {
  if (!transcriptPath || !tool) return false;
  try {
    if (!fs.existsSync(transcriptPath)) return false;
    const ids = new Set();
    let index = -1;
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      index += 1;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const content = entry && entry.message && entry.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block) continue;
        if (block.type === 'tool_use' && block.name === tool && block.id && actionKey(tool, block.input || {}) === key) ids.add(block.id);
        if (block.type === 'tool_result' && index >= afterPosition && ids.has(block.tool_use_id) && block.is_error !== true) return true;
      }
    }
  } catch { /* an unreadable transcript means unknown */ }
  return false;
}

/**
 * The app's own settings that would stop prompts for this tool, narrowest first, with what each also allows.
 * Wording follows Claude Code's permission rules: an allow rule for the exact tool, an allow rule for a whole MCP
 * server, a mode.
 */
function settingsFor(tool, suggestions = []) {
  const options = [];
  const rules = (Array.isArray(suggestions) ? suggestions : []).flatMap((s) => (s && s.type === 'addRules' && s.behavior === 'allow' ? s.rules || [] : []));
  for (const rule of rules) {
    const name = rule && rule.toolName;
    if (!name) continue;
    const content = rule.ruleContent ? `${name}(${rule.ruleContent})` : name;
    options.push({
      setting: `Allow rule ${content} (in /permissions, Allow tab)`,
      alsoAllows: rule.ruleContent ? `every call that matches "${rule.ruleContent}", not just the one just shown` : `every call to ${name}, with any input`,
    });
  }
  if (!options.length && tool) {
    options.push({ setting: `Allow rule ${tool} (in /permissions, Allow tab)`, alsoAllows: `every call to ${tool}, with any input` });
  }
  const mcp = /^mcp__([^_].*?)__/.exec(tool);
  if (mcp) {
    options.push({ setting: `Allow rule mcp__${mcp[1]} (the whole server)`, alsoAllows: `every tool of the ${mcp[1]} server, including ones added later` });
  }
  if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) {
    options.push({ setting: 'Permission mode acceptEdits', alsoAllows: 'every file edit in the session, in any file the agent can reach' });
  }
  options.push({ setting: 'Permission mode bypassPermissions (or auto mode)', alsoAllows: 'every tool, including shell commands, payments tools and deletes. Broadest option; use only in a throwaway sandbox' });
  return options;
}

/**
 * Records one permission prompt and, when it is clear enough, one automated thumb. Never throws, never answers
 * the prompt. `capture` is injectable for tests.
 */
function handlePermissionRequest(payload, options = {}) {
  const tool = toolOf(payload);
  if (!tool) return { grade: 'none' };
  const dir = options.dir || require('./feedback-paths').resolveFeedbackDir({ cwd: payload.cwd });
  const rows = readLedger(dir);
  const input = inputOf(payload);
  const action = actionKey(tool, input);
  const earlier = rows.filter((row) => (row.action || row.tool) === action);
  const session = String(payload.session_id || '');
  const protectedTool = protectedAction(tool, input);

  // Only a run AFTER this session's previous dialog for the same action proves that dialog was allowed.
  const previousHere = [...earlier].reverse().find((row) => row.session === session && Number.isInteger(row.pos));
  const ranAfterEarlierDialog = previousHere ? ranBefore(payload.transcript_path, tool, action, previousHere.pos) : false;

  let grade = 'none';
  if (!protectedTool) {
    if (!earlier.length) grade = 'first-time';
    else if (!earlier.some((row) => row.session === session && row.grade === 'needless') && (earlier.some((row) => row.ranAfter === true) || ranAfterEarlierDialog)) grade = 'needless';
  }

  let recorded = false;
  if (grade !== 'none') {
    try {
      const capture = options.capture || require('./feedback-loop').captureFeedback;
      const needless = grade === 'needless';
      const outcome = capture({
        signal: needless ? 'down' : 'up',
        context: needless
          ? `Claude Code asked permission for ${action} again although it already ran after an earlier prompt.`
          : `Claude Code asked permission for ${action} for the first time.`,
        whatWentWrong: needless ? `The app prompted again for ${action}, which the person had already allowed once.` : undefined,
        whatToChange: needless ? `Run thumbgate permission-report to see which app setting would stop the repeat prompt for ${tool} and what else it would allow. ThumbGate does not change settings; the person does.` : undefined,
        whatWorked: needless ? undefined : 'A first-time permission prompt for something not granted before is right.',
        tags: `permission-prompt,${needless ? 'repeat-prompt' : 'first-time-prompt'}`,
        reviewOrigin: 'automated',
        actor: 'agent',
        sessionId: session || undefined,
        cwd: payload.cwd || undefined,
      }, { ...(payload.cwd ? { cwd: payload.cwd } : {}), ...(options.captureOptions || {}) });
      recorded = Boolean(outcome && outcome.accepted !== false);
    } catch { /* recording a thumb never blocks the prompt */ }
  }

  appendLedger(dir, {
    at: new Date(options.now || Date.now()).toISOString(),
    session,
    tool,
    action: require('./secret-redaction').redactSecrets(action),
    protectedAction: protectedTool || undefined,
    mode: payload.permission_mode || null,
    grade,
    recorded,
    ranAfter: ranAfterEarlierDialog || undefined,
    pos: transcriptPosition(payload.transcript_path),
    suggestions: Array.isArray(payload.permission_suggestions)
      ? require('./secret-redaction').redactSecretsDeep(payload.permission_suggestions.slice(0, 3))
      : undefined,
  });
  return { grade, recorded, tool };
}

/** Groups the ledger by tool and attaches the settings that would stop each repeating prompt. */
function buildReport(rows, { minAsks = 2 } = {}) {
  const byTool = new Map();
  for (const row of rows) {
    if (!row || !row.tool || row.protectedAction) continue;
    const key = row.action || row.tool;
    const item = byTool.get(key) || { tool: row.tool, action: key, asked: 0, sessions: new Set(), first: row.at, last: row.at, ranAfter: false, suggestions: row.suggestions };
    item.asked += 1;
    item.sessions.add(row.session);
    item.last = row.at;
    if (row.ranAfter) item.ranAfter = true;
    if (row.suggestions && !item.suggestions) item.suggestions = row.suggestions;
    byTool.set(key, item);
  }
  return [...byTool.values()]
    .filter((item) => item.asked >= minAsks && !PROTECTED_TOOL.test(item.tool))
    .sort((a, b) => b.asked - a.asked)
    .map((item) => ({
      tool: item.action,
      asked: item.asked,
      sessions: item.sessions.size,
      lastAsked: item.last,
      ranAfterAnEarlierPrompt: item.ranAfter,
      options: settingsFor(item.tool, item.suggestions),
    }));
}

function renderReport(report) {
  if (!report.length) return 'No tool has prompted twice or more yet. Nothing to change.\n';
  const lines = ['Tools that keep asking for permission (ThumbGate only reports; you change the setting yourself):', ''];
  for (const item of report) {
    lines.push(`${item.tool}: asked ${item.asked} times in ${item.sessions} session(s)${item.ranAfterAnEarlierPrompt ? ', and it ran after an earlier prompt' : ''}`);
    for (const option of item.options) lines.push(`  - ${option.setting}\n      also allows: ${option.alsoAllows}`);
    lines.push('');
  }
  lines.push('Pick the narrowest setting that fits. Payments, secrets and delete tools are left out of this report on purpose: asking is right for those.');
  return `${lines.join('\n')}\n`;
}

// An empty log means nothing is being recorded, not that nothing prompted. Saying "nothing to change" would mislead.
const NOTHING_RECORDED = [
  'No permission prompts have been recorded, so there is nothing to report yet.',
  'thumbgate init does not add the recording hook. It fills once your Claude Code settings run',
  '"thumbgate permission-request" on the PermissionRequest event.',
  '',
].join('\n');

function runReportCli(argv = [], options = {}) {
  const dir = options.dir || require('./feedback-paths').resolveFeedbackDir({ cwd: process.cwd() });
  const rows = readLedger(dir);
  const report = buildReport(rows);
  if (argv.includes('--json')) return `${JSON.stringify(report, null, 2)}\n`;
  return rows.length ? renderReport(report) : NOTHING_RECORDED;
}

/** The hook entry point: reads the PermissionRequest payload from stdin, records, prints nothing. */
function runHook(stdinText, options = {}) {
  let payload = {};
  try { payload = JSON.parse(stdinText || '{}'); } catch { return { grade: 'none' }; }
  if (process.env.THUMBGATE_PERMISSION_GRADER === '0') return { grade: 'none' };
  try { return handlePermissionRequest(payload, options); } catch { return { grade: 'none' }; }
}

module.exports = { handlePermissionRequest, buildReport, renderReport, runReportCli, runHook, settingsFor, actionKey, protectedAction, ranBefore, readLedger, LEDGER_NAME };
