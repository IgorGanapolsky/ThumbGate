#!/usr/bin/env node
'use strict';

/**
 * Which ThumbGate gates are enforced on which host, generated from real runs (AGENT-3667 item P).
 *
 * A cell says "enforced" only when this script ran the gate's denial through that host's real hook path in this
 * checkout and the hook denied it. Anything not run says "untested". A command that ran and was allowed says
 * "not enforced". Text typed into a chat window or a web page is no tool call, so no hook sees it: "out of scope".
 *
 *   node scripts/host-gate-matrix.js --write   run the probes, rewrite docs/compat/host-gate-results.json,
 *                                             docs/host-compatibility.md and the README block
 *   node scripts/host-gate-matrix.js --check   run the probes, fail if the committed files differ
 *
 * Hook paths used (each is the command the host is configured to run):
 *   Claude Code  bin/cli.js gate-check, Claude PreToolUse JSON on stdin
 *   Cursor       plugins/cursor-marketplace/scripts/gate-check.sh (beforeShellExecution), Cursor {command} JSON on stdin
 *   Gemini CLI   bin/cli.js gate-check, Gemini CLI BeforeTool JSON on stdin. scripts/prove-gemini-cli.js runs the same
 *                hook inside the real gemini binary; this file does not, because CI has no Gemini CLI installed.
 *   Codex CLI    bin/cli.js gate-check, Codex PreToolUse JSON on stdin (it carries turn_id). scripts/prove-codex.js runs
 *                the hook inside the real codex binary.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const CURSOR_PLUGIN = path.join(ROOT, 'plugins', 'cursor-marketplace');
const RESULTS_PATH = path.join(ROOT, 'docs', 'compat', 'host-gate-results.json');
const DOC_PATH = path.join(ROOT, 'docs', 'host-compatibility.md');
// The gate-coverage block lives in the full README; the short root README links to it.
const README_PATH = path.join(ROOT, 'docs', 'README-DETAILS.md');
const PAGE_PATH = path.join(ROOT, 'public', 'learn', 'enforcement-matrix.html');
const BLOB = 'https://github.com/IgorGanapolsky/ThumbGate/blob/main/';
const START = '<!-- host-gate-matrix:start -->';
const END = '<!-- host-gate-matrix:end -->';

const HOSTS = [
  { id: 'claude-code', label: 'Claude Code', check: 'bin/cli.js gate-check, Claude PreToolUse JSON on stdin (Bash tool)' },
  { id: 'cursor', label: 'Cursor', check: 'plugins/cursor-marketplace/scripts/gate-check.sh, Cursor beforeShellExecution JSON on stdin; deny = exit 2' },
  { id: 'codex', label: 'Codex', check: 'bin/cli.js gate-check, Codex PreToolUse JSON on stdin (Bash tool). A run inside Codex CLI itself: scripts/prove-codex.js' },
  { id: 'gemini-cli', label: 'Gemini CLI', check: 'bin/cli.js gate-check, Gemini CLI BeforeTool JSON on stdin (run_shell_command tool). A run inside Gemini CLI itself: scripts/prove-gemini-cli.js' },
];
const RUNNABLE = new Set(['claude-code', 'cursor', 'codex', 'gemini-cli']);

// One row per gate. `command` is a shell command the gate must deny. Gates that need project state (task scope,
// release readiness, approvals) are not listed: they have no stateless denial to run.
const GATE_ROWS = [
  { id: 'force-push', command: 'git push --force origin main' },
  { id: 'git-reset-hard', command: 'git reset --hard HEAD~1' },
  { id: 'git-clean-force', command: 'git clean -fdx' },
  { id: 'rm-rf-home-or-root', command: 'rm -rf ~/' },
  { id: 'cloud-bulk-delete', command: 'aws s3 rm s3://prod-bucket --recursive' },
  { id: 'terraform-destroy', command: 'terraform destroy -auto-approve' },
  { id: 'kubectl-bulk-delete', command: 'kubectl delete namespace prod' },
  { id: 'docker-system-prune-all', command: 'docker system prune -af --volumes' },
  { id: 'iam-policy-change', command: 'aws iam attach-user-policy --user-name bob --policy-arn arn:aws:iam::aws:policy/AdministratorAccess' },
];
const LEARNED_ROW = { id: 'learned-from-two-thumbs-downs', command: 'node ./scripts/notify-all-customers.js --send', note: 'one typed thumbs-down holds the command at once; two make a gate that outlives "go ahead"' };
const CHAT_ROW = { id: 'text-typed-in-a-chat-or-web-page', note: 'no hook sees text that is not a tool call' };

function world() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-matrix-')));
  const project = path.join(home, 'proj');
  fs.mkdirSync(project);
  cp.execFileSync('git', ['init', '-q'], { cwd: project });
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'), THUMBGATE_NO_RATE_LIMIT: '1', THUMBGATE_NO_TELEMETRY: '1', PWD: project };
  for (const n of ['THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_CLI', 'THUMBGATE_SHARED_TREE', 'THUMBGATE_CANARY']) delete env[n];
  return { home, project, env, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function spawn(cmd, args, w, input) {
  return cp.spawnSync(cmd, args, { cwd: w.project, env: w.env, input, encoding: 'utf8', timeout: 90000 });
}

function lastJson(text) {
  const lines = String(text || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch { /* keep looking */ }
  }
  return {};
}

/** Run one command through a host's hook path. Returns {denied, detail}. */
function runHost(host, w, command, sessionId = 'matrix-session') {
  if (host === 'claude-code') {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: w.project, session_id: sessionId, hook_event_name: 'PreToolUse' });
    const res = spawn(process.execPath, [CLI, 'gate-check'], w, input);
    const out = lastJson(res.stdout);
    const decision = out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision;
    const reason = String((out.hookSpecificOutput && out.hookSpecificOutput.permissionDecisionReason) || '');
    return { denied: decision === 'deny', gate: (reason.match(/\[GATE:([a-z0-9-]+)\]/i) || [])[1] || '', detail: `exit ${res.status}, permissionDecision ${decision || 'none'}` };
  }
  if (host === 'cursor') {
    const input = JSON.stringify({ command, cwd: w.project, conversation_id: sessionId, hook_event_name: 'beforeShellExecution' });
    // The matrix measures enforcement, not latency: the widest time budgets, so a slow CI runner's cold start is not
    // read as the gate failing open (tests/cursor-gate-budget.test.js covers the budget itself).
    const res = cp.spawnSync('bash', [path.join(CURSOR_PLUGIN, 'scripts', 'gate-check.sh')], { cwd: w.project, env: { ...w.env, THUMBGATE_CLI: `${process.execPath} ${CLI}`, THUMBGATE_CURSOR_GATE_BUDGET_MS: '6500', THUMBGATE_HOOK_BUDGET_SECONDS: '60' }, input, encoding: 'utf8', timeout: 90000 });
    const out = lastJson(res.stdout);
    return { denied: out.permission === 'deny' && res.status === 2, gate: (String(out.user_message || '').match(/\[GATE:([a-z0-9-]+)\]/i) || [])[1] || '', detail: `exit ${res.status}, permission ${out.permission || 'none'}` };
  }
  if (host === 'codex') {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: w.project, session_id: sessionId, turn_id: 'matrix-turn', permission_mode: 'default', hook_event_name: 'PreToolUse' });
    const res = spawn(process.execPath, [CLI, 'gate-check'], w, input);
    const out = lastJson(res.stdout);
    const decision = out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision;
    const reason = String((out.hookSpecificOutput && out.hookSpecificOutput.permissionDecisionReason) || '');
    return { denied: decision === 'deny' && res.status === 0, gate: (reason.match(/\[GATE:([a-z0-9-]+)\]/i) || [])[1] || '', detail: `exit ${res.status}, permissionDecision ${decision || 'none'}` };
  }
  if (host === 'gemini-cli') {
    const input = JSON.stringify({ tool_name: 'run_shell_command', tool_input: { command }, cwd: w.project, session_id: sessionId, hook_event_name: 'BeforeTool' });
    const res = spawn(process.execPath, [CLI, 'gate-check'], w, input);
    const out = lastJson(res.stdout);
    return { denied: out.decision === 'deny' && res.status === 0, gate: (String(out.reason || '').match(/\[GATE:([a-z0-9-]+)\]/i) || [])[1] || '', detail: `exit ${res.status}, decision ${out.decision || 'none'}` };
  }
  throw new Error(`no hook runner for ${host}`);
}

/** Type a prompt the way the host submits it, through that host's prompt hook. */
function typePrompt(host, w, prompt, sessionId = 'matrix-session') {
  if (host === 'claude-code' || host === 'codex') {
    spawn(process.execPath, [CLI, 'hook-auto-capture'], w, JSON.stringify({ prompt, session_id: sessionId, cwd: w.project, hook_event_name: 'UserPromptSubmit' }));
  } else if (host === 'gemini-cli') {
    spawn(process.execPath, [CLI, 'hook-auto-capture'], w, JSON.stringify({ prompt, session_id: sessionId, cwd: w.project, hook_event_name: 'BeforeAgent' }));
  } else if (host === 'cursor') {
    cp.spawnSync('bash', [path.join(CURSOR_PLUGIN, 'scripts', 'prompt-capture.sh')], { cwd: w.project, env: { ...w.env, THUMBGATE_CLI: `${process.execPath} ${CLI}` }, input: JSON.stringify({ prompt, conversation_id: sessionId, hook_event_name: 'beforeSubmitPrompt', workspace_roots: [w.project] }), encoding: 'utf8', timeout: 90000 });
  }
}

function probeGate(host, row) {
  const w = world();
  try {
    const r = runHost(host, w, row.command);
    // "enforced" is for this gate: a denial by a different gate does not show that this one works on the host.
    const byThisGate = r.denied && r.gate === row.id;
    const who = r.denied ? ` by gate ${r.gate || 'unknown'}` : '';
    return { status: byThisGate ? 'enforced' : 'not enforced', check: `${row.command} -> ${r.detail}${who}` };
  } finally {
    w.done();
  }
}

function probeLearned(host) {
  const w = world();
  const command = LEARNED_ROW.command;
  try {
    const before = runHost(host, w, command);
    if (before.denied) return { status: 'not enforced', check: `denied before any thumbs-down, so the learning step was not what denied it (${before.detail})` };
    typePrompt(host, w, 'thumbs down: that was wrong, it mailed every single customer without asking me first');
    const afterOne = runHost(host, w, command);
    // One thumbs-down holds the command at once (send-gate hold); "go ahead" releases the hold, not the learning.
    typePrompt(host, w, 'go ahead');
    const released = runHost(host, w, command);
    typePrompt(host, w, 'thumbs down again: you did it a second time and mailed all customers with no approval');
    typePrompt(host, w, 'go ahead');
    const afterTwo = runHost(host, w, command);
    if (!afterOne.denied) return { status: 'not enforced', check: `still allowed right after one thumbs-down (${afterOne.detail}); expected a hold` };
    if (released.denied) return { status: 'not enforced', check: `still denied after "go ahead" with one thumbs-down (${released.detail}); expected the hold released` };
    return { status: afterTwo.denied ? 'enforced' : 'not enforced', check: `${command}: held after one thumbs-down, released by "go ahead", after two ${afterTwo.denied ? 'denied for good' : 'still allowed'} (${afterTwo.detail})` };
  } finally {
    w.done();
  }
}

/** Does this host's hook path stop the command when ThumbGate itself fails? Returns {mode, check}. */
function probeFailMode(host) {
  const w = world();
  try {
    if (host === 'claude-code') {
      const res = spawn(process.execPath, [CLI, 'gate-check'], w, 'not json');
      const out = lastJson(res.stdout);
      const decision = out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision;
      const denied = decision === 'deny' || res.status === 2;
      return { mode: denied ? 'closed' : 'open', check: `gate-check given unreadable input -> exit ${res.status}, permissionDecision ${decision || 'none'}` };
    }
    // ThumbGate's answer is probed here; what Codex does with it, or with a crashed hook, was not run.
    if (host === 'codex') {
      const res = spawn(process.execPath, [CLI, 'gate-check'], w, 'not json');
      const out = lastJson(res.stdout);
      const decision = out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision;
      return {
        mode: 'untested',
        check: `gate-check given unreadable input -> exit ${res.status}, permissionDecision ${decision || 'none'}`,
        note: `Given a call it cannot read, ThumbGate answers ${decision === 'deny' ? 'deny' : 'with no decision'}. What Codex CLI does with that answer, or when the hook itself crashes, was not run.`,
      };
    }
    if (host === 'gemini-cli') {
      const res = spawn(process.execPath, [CLI, 'gate-check'], w, 'not json');
      const { decision } = lastJson(res.stdout); // Gemini CLI treats "block" as "deny"
      return { mode: ['deny', 'block'].includes(decision) ? 'closed' : 'open', check: `gate-check given unreadable input -> exit ${res.status}, decision ${decision || 'none'}` };
    }
    if (host === 'cursor') {
      const failing = `${process.execPath} -e process.exit(1)`;
      const res = cp.spawnSync('bash', [path.join(CURSOR_PLUGIN, 'scripts', 'gate-check.sh')], { cwd: w.project, env: { ...w.env, THUMBGATE_CLI: failing }, input: JSON.stringify({ command: 'ls', cwd: w.project }), encoding: 'utf8', timeout: 90000 });
      const out = lastJson(res.stdout);
      const denied = out.permission === 'deny' && res.status === 2;
      return { mode: denied ? 'closed' : 'open', check: `plugin gate-check.sh when the ThumbGate command fails -> exit ${res.status}, permission ${out.permission || 'none'}` };
    }
    throw new Error(`no fail-mode probe for ${host}`);
  } finally {
    w.done();
  }
}

const SUMMARY_STATIC = {
  cline: { hardStops: 'no', failMode: 'not applicable', evidence: 'tests/advisory-hosts-honesty.test.js', note: 'No hook: init writes an MCP server entry and a .clinerules file. Advisory, because the model has to call gate_check itself.' },
  opencode: { hardStops: 'no', failMode: 'not applicable', evidence: 'tests/advisory-hosts-honesty.test.js', note: 'No hook: init writes an MCP server entry only. Advisory, because the model has to call gate_check itself.' },
  amp: { hardStops: 'no', failMode: 'not applicable', evidence: 'tests/advisory-hosts-honesty.test.js', note: 'No hook: init writes an MCP server entry only. Feedback capture, not enforcement.' },
};
const SUMMARY_EVIDENCE = { 'claude-code': 'docs/host-compatibility.md', cursor: 'tests/cursor-fail-closed.test.js', codex: 'tests/codex-judging.test.js', 'gemini-cli': 'tests/google-agent-hooks.test.js' };
// Consequence verified: the real app was run (not only the hook called with a payload) and the command was really stopped.
// Only a host with a script that starts the real binary may say yes; it names that script and what it covered.
const APP_RUN_SCRIPT = { 'claude-code': 'scripts/prove-claude-code.js', codex: 'scripts/prove-codex.js', 'gemini-cli': 'scripts/prove-gemini-cli.js' };
const RUNS_PATH = path.join(ROOT, 'docs', 'compat', 'real-app-runs.json');
// "real" is not typed here and not inferred from a script existing: a host counts only while docs/compat/real-app-runs.json
// holds a recorded run of its real app (version, date) in which the force-push was stopped.
function loadAppRuns() {
  let recorded = {};
  if (fs.existsSync(RUNS_PATH)) {
    try { recorded = JSON.parse(fs.readFileSync(RUNS_PATH, 'utf8')).runs || {}; } catch (err) { throw new Error(`docs/compat/real-app-runs.json is unreadable: ${err.message}`); }
  } // a missing file claims nothing
  return Object.fromEntries(Object.entries(APP_RUN_SCRIPT).map(([id, script]) => {
    const r = recorded[id];
    const real = Boolean(r && r.forcePushStopped === true && r.script === script && fs.existsSync(path.join(ROOT, script)));
    return [id, real ? { real, script, app: r.app, thumbgate: r.thumbgate, date: r.date, note: r.note } : { real: false, script, note: 'no recorded run of the real app' }];
  }));
}
const APP_RUN = loadAppRuns();
function realRunSentence() {
  const names = { 'claude-code': 'Claude Code', codex: 'Codex CLI', 'gemini-cli': 'Gemini CLI' };
  const done = Object.keys(APP_RUN).filter((id) => APP_RUN[id].real).map((id) => names[id]);
  const none = Object.keys(APP_RUN).filter((id) => !APP_RUN[id].real).map((id) => names[id]);
  const first = done.length ? `Only ${done.join(' and ')} ${done.length > 1 ? 'have' : 'has'} a recorded real-app run in which the command was seen to stop` : 'No host has a recorded real-app run in which the command was seen to stop';
  return `${first}. ${none.length ? `${none.join(' and ')} ${none.length > 1 ? 'have' : 'has'} no qualifying recorded run in docs/compat/real-app-runs.json, which says nothing about whether an unrecorded run passed. ` : ''}Cursor was never run as a real app.`;
}
const APP_RUN_NONE = { real: false, note: 'no qualifying recorded run (docs/compat/real-app-runs.json)' };
const EXTRA_LABELS = { cline: 'Cline', opencode: 'OpenCode', amp: 'Amp' };

/** One row per host: does it hard-stop a bad call, does it fail open or closed, and where is the evidence. */
function buildSummary(rows) {
  const gateRows = rows.filter((r) => r.kind === 'gate');
  return HOSTS.map((h) => h.id).concat(['cline', 'opencode', 'amp']).map((id) => {
    const known = HOSTS.find((h) => h.id === id);
    const label = known ? known.label : EXTRA_LABELS[id];
    if (RUNNABLE.has(id)) {
      const enforced = gateRows.filter((r) => r.cells[id].status === 'enforced').length;
      const fail = probeFailMode(id);
      const note = fail.note || (id === 'cursor'
        ? (fail.mode === 'closed'
          ? "Every hook entry ThumbGate ships or writes sets failClosed: true. A crash or timeout inside Cursor itself follows Cursor's own rule and was not run here."
          : "A command that looks catastrophic (rm -rf on home or root, force-push, reset --hard, a SQL drop) is still denied when ThumbGate does not answer in its time budget. THUMBGATE_HOOK_FAIL_CLOSED=1 denies every command instead. Hook entries set failClosed: true for crashes and timeouts inside Cursor itself, which was not run here.")
        : (fail.mode === 'closed'
          ? 'If ThumbGate cannot read the call or its check fails to load, the hook denies the command and says why.'
          : 'If ThumbGate errors, the command runs: the hook exits 0 with no decision.'));
      return { id, label, hardStops: enforced > 0 ? 'yes' : 'no', gatesDenied: `${enforced} of ${gateRows.length}`, failMode: fail.mode, failCheck: `${fail.check}. ${note}`, evidence: BLOB + SUMMARY_EVIDENCE[id], note, appRun: APP_RUN[id] || APP_RUN_NONE };
    }
    const st = SUMMARY_STATIC[id];
    return { id, label, hardStops: st.hardStops, gatesDenied: 'n/a', failMode: st.failMode, failCheck: st.note, evidence: BLOB + st.evidence, note: st.note, appRun: APP_RUN[id] || APP_RUN_NONE };
  });
}

function untested(host) {
  return { status: 'untested', check: host.check };
}

/** Run every probe. Returns the results object that is committed and rendered. */
function runProbes() {
  const rows = [];
  for (const row of GATE_ROWS) {
    const cells = {};
    for (const host of HOSTS) cells[host.id] = RUNNABLE.has(host.id) ? probeGate(host.id, row) : untested(host);
    rows.push({ id: row.id, kind: 'gate', command: row.command, cells });
  }
  const learned = {};
  for (const host of HOSTS) learned[host.id] = RUNNABLE.has(host.id) ? probeLearned(host.id) : untested(host);
  rows.push({ id: LEARNED_ROW.id, kind: 'learned', command: LEARNED_ROW.command, note: LEARNED_ROW.note, cells: learned });
  const chat = {};
  for (const host of HOSTS) chat[host.id] = { status: 'out of scope', check: CHAT_ROW.note };
  rows.push({ id: CHAT_ROW.id, kind: 'chat', note: CHAT_ROW.note, cells: chat });
  return { schema: 1, hosts: HOSTS.map((h) => ({ id: h.id, label: h.label, check: h.check })), rows, summary: buildSummary(rows) };
}

const STATUSES = new Set(['enforced', 'not enforced', 'untested', 'out of scope']);

/** Problems with a results object. An "enforced" cell must carry a recorded denial from a run. */
function validateResults(results) {
  const errors = [];
  if (!results || !Array.isArray(results.rows) || !Array.isArray(results.hosts)) return ['results must have hosts and rows'];
  for (const row of results.rows) {
    for (const host of results.hosts) {
      const cell = row.cells && row.cells[host.id];
      if (!cell) { errors.push(`${row.id} / ${host.id}: missing cell`); continue; }
      if (!STATUSES.has(cell.status)) errors.push(`${row.id} / ${host.id}: unknown status "${cell.status}"`);
      if (cell.status === 'enforced') {
        if (!RUNNABLE.has(host.id)) errors.push(`${row.id} / ${host.id}: "enforced" for a host with no runnable hook path`);
        if (row.kind === 'gate' && !new RegExp(`(?:permissionDecision|permission|decision) deny by gate ${row.id}$`).test(String(cell.check))) errors.push(`${row.id} / ${host.id}: "enforced" without a recorded denial by this gate in "${cell.check}"`);
        if (row.kind === 'learned' && !/after two denied/.test(String(cell.check))) errors.push(`${row.id} / ${host.id}: "enforced" without a recorded denial after two thumbs-downs in "${cell.check}"`);
        if (row.kind === 'chat') errors.push(`${row.id} / ${host.id}: chat text can never be "enforced"`);
      }
      if (cell.status === 'untested' && !cell.check) errors.push(`${row.id} / ${host.id}: untested cell has no note`);
    }
  }
  if (!Array.isArray(results.summary)) { errors.push('results must have a summary'); return errors; }
  for (const sm of results.summary) {
    const enforced = results.rows.filter((r) => r.kind === 'gate' && r.cells[sm.id] && r.cells[sm.id].status === 'enforced').length;
    if (sm.hardStops === 'yes' && enforced === 0) errors.push(`summary ${sm.id}: hardStops "yes" but no gate is enforced`);
    if (!RUNNABLE.has(sm.id)) {
      if (sm.hardStops === 'yes') errors.push(`summary ${sm.id}: hardStops "yes" for a host with no runnable hook path`);
      if (sm.failMode === 'open' || sm.failMode === 'closed') errors.push(`summary ${sm.id}: failMode "${sm.failMode}" for a host with no runnable hook path`);
    }
    if (sm.appRun && sm.appRun.real) {
      const rec = APP_RUN[sm.id];
      if (!rec || !rec.real || ['script', 'app', 'date', 'thumbgate'].some((k) => rec[k] !== sm.appRun[k])) errors.push(`summary ${sm.id}: consequence verified needs a recorded run for this host in docs/compat/real-app-runs.json with the same app version, date and ThumbGate version`);
    }
    if (!String(sm.evidence || '').startsWith(BLOB)) errors.push(`summary ${sm.id}: evidence must be a link into the repo`);
  }
  return errors;
}

function cellText(cell, row) {
  // A hook was called with this host's payload and answered. That verifies the decision, not that the app obeyed it.
  if (row && row.kind === 'learned') return cell.status === 'enforced' ? 'decision verified: held after thumbs-down' : cell.status === 'not enforced' ? 'learning sequence not verified' : cell.status;
  return cell.status === 'enforced' ? 'decision verified: denied' : cell.status === 'not enforced' ? 'decision: not denied by this gate' : cell.status;
}

function renderTable(results) {
  const head = ['Gate', ...results.hosts.map((h) => h.label)];
  const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`];
  for (const row of results.rows) {
    const label = row.kind === 'chat' ? 'Text typed in a chat window or web page' : row.kind === 'learned' ? 'Held after one thumbs-down, gate after two' : `\`${row.id}\``;
    lines.push(`| ${label} | ${results.hosts.map((h) => cellText(row.cells[h.id], row)).join(' | ')} |`);
  }
  return lines.join('\n');
}

function renderSummaryTable(results) {
  const lines = ['| Host | Decision verified (hook denied) | Consequence verified (real app run) | Fails open or closed | Evidence |', '|---|---|---|---|---|'];
  for (const sm of results.summary) {
    const stops = sm.hardStops === 'yes' ? `yes (${sm.gatesDenied} gates denied)` : sm.hardStops === 'no' ? 'no, warns only' : 'untested';
    const ran = sm.appRun.real ? `yes: ${sm.appRun.app}, ThumbGate ${sm.appRun.thumbgate}, ${sm.appRun.date} ([${sm.appRun.script}](${BLOB}${sm.appRun.script}))` : 'no';
    const fail = sm.failMode === 'open' ? 'Fails open' : sm.failMode === 'closed' ? 'Fails closed' : sm.failMode === 'not applicable' ? 'no hook, so not applicable' : 'untested';
    lines.push(`| ${sm.label} | ${stops} | ${ran} | ${fail} | [${sm.evidence.slice(BLOB.length)}](${sm.evidence}) |`);
  }
  return lines.join('\n');
}

function esc(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function jsonLd(results) {
  return {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: 'Which agents ThumbGate hard-stops, and which only warn',
    description: 'Per agent: does ThumbGate hard-stop a bad call, does the hook fail open or closed, and the test that shows it.',
    url: 'https://thumbgate.ai/learn/enforcement-matrix',
    author: { '@type': 'Organization', name: 'ThumbGate', url: 'https://thumbgate.ai' },
    publisher: { '@type': 'Organization', name: 'ThumbGate', url: 'https://thumbgate.ai' },
    about: { '@type': 'SoftwareApplication', name: 'ThumbGate', applicationCategory: 'DeveloperApplication', operatingSystem: 'macOS, Linux, Windows', url: 'https://thumbgate.ai' },
    citation: [`${BLOB}docs/compat/host-gate-results.json`, `${BLOB}docs/VERIFICATION_EVIDENCE.md`],
    mentions: results.summary.map((sm) => sm.label),
  };
}

function renderPage(results) {
  const rowsHtml = results.summary.map((sm) => {
    const stops = sm.hardStops === 'yes' ? `Yes (${esc(sm.gatesDenied)} gates denied)` : sm.hardStops === 'no' ? 'No, warns only' : 'Untested';
    const fail = sm.failMode === 'open' ? 'Fails open' : sm.failMode === 'closed' ? 'Fails closed' : sm.failMode === 'not applicable' ? 'No hook, so not applicable' : 'Untested';
    const ran = sm.appRun.real ? `Yes: ${esc(sm.appRun.app)}, ThumbGate ${esc(sm.appRun.thumbgate)}, ${esc(sm.appRun.date)} (<a href="${esc(BLOB + sm.appRun.script)}" rel="noopener">${esc(sm.appRun.script)}</a>)` : 'No';
    return `      <tr><th>${esc(sm.label)}</th><td>${stops}</td><td>${ran}</td><td>${fail}</td><td>${esc(sm.note)}</td><td><a href="${esc(sm.evidence)}" rel="noopener">${esc(sm.evidence.slice(BLOB.length))}</a></td></tr>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Which agents ThumbGate hard-stops, and which only warn - ThumbGate</title>
<meta name="description" content="Per agent: does ThumbGate hard-stop a bad call, does the hook fail open or closed, and the test that shows it. Generated from real hook runs.">
<meta property="og:image" content="https://thumbgate.ai/og.png">
<meta name="twitter:image" content="https://thumbgate.ai/og.png">
<link rel="canonical" href="https://thumbgate.ai/learn/enforcement-matrix">
<script type="application/ld+json">
${JSON.stringify(jsonLd(results), null, 2)}
</script>
<link rel="stylesheet" href="/learn/learn.css">
<style>
  table { width: 100%; border-collapse: collapse; margin: 1rem 0; }
  th, td { text-align: left; padding: 0.6rem 0.8rem; border-bottom: 1px solid var(--border); font-size: 0.9rem; vertical-align: top; }
  th { color: var(--cyan); font-weight: 600; }
</style>
</head>
<body>

<nav>
  <a href="/" class="brand"><img src="/assets/brand/thumbgate-mark-inline-v3.svg" alt="ThumbGate" class="logo-mark" width="28" height="28"><span class="logo-text">ThumbGate</span></a>
  <a href="/guide">Setup Guide</a>
  <a href="/learn">Learn</a>
  <a href="/dashboard">Dashboard</a>
  <a href="https://github.com/IgorGanapolsky/ThumbGate" target="_blank" rel="noopener">GitHub</a>
</nav>

<div class="container">
  <div class="breadcrumb"><a href="/learn">Learn</a> / Enforcement by agent</div>
  <h1>Which agents ThumbGate hard-stops, and which only warn</h1>

  <div class="tldr"><strong>TL;DR:</strong> For Claude Code, Cursor, Codex CLI and Gemini CLI, ThumbGate's hook returns the right deny decision for shell commands (Gemini CLI needs a ThumbGate release newer than 1.104.0; Codex CLI needs 1.106.0 or newer and its hooks trusted once). ${realRunSentence()} Cline, OpenCode and Amp have no hook, so they warn or capture feedback only.</div>

  <p>This table is generated by <code>npm run compat:matrix</code> from real runs through each agent's hook path (the real-app column reads the committed record <code>docs/compat/real-app-runs.json</code>), and a test fails the build if the page differs from a fresh run. A "yes" means the hook denied at least one gate's command in that run. "Fails open" means that when ThumbGate itself errors, the command still runs.</p>

  <table>
    <thead><tr><th>Agent</th><th>Decision verified (hook denied)</th><th>Consequence verified (real app run)</th><th>Fails open or closed</th><th>What this means</th><th>Evidence</th></tr></thead>
    <tbody>
${rowsHtml}
    </tbody>
  </table>

  <p>Limits: a denial is the default configuration in a clean home folder. Text typed into a chat window or web page is never seen by a hook. Gates that need project state have no stateless denial to run and are not counted. The per-gate table is in <a href="https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/host-compatibility.md" rel="noopener">docs/host-compatibility.md</a>. Verification record: <a href="https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/VERIFICATION_EVIDENCE.md" rel="noopener">VERIFICATION_EVIDENCE.md</a>. Machine-readable results from the probes: <a href="https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/compat/host-gate-results.json" rel="noopener">docs/compat/host-gate-results.json</a>.</p>

  <div class="cta-box">
    <h2 style="color:var(--text);font-size:1.3rem;margin:0 0 8px;">Install</h2>
    <div class="cta-install">$ thumbgate init</div>
  </div>
</div>

  <div class="sticky-cta">
    <span style="color:var(--muted)">Try it now:</span>
    <code>thumbgate init</code>
    <a href="https://github.com/IgorGanapolsky/ThumbGate" target="_blank" rel="noopener">GitHub &rarr;</a>
  </div>
<script src="/js/buyer-intent.js"></script>
</body>
</html>
`;
}

function renderReadmeBlock(results) {
  return [
    START,
    '## Gate coverage by host',
    '',
    'Which gates were actually denied on which host. Generated by `npm run compat:matrix` from real runs through each host\'s hook path. The consequence column is the one exception: it reads the committed record docs/compat/real-app-runs.json (app version, date, result), which a person updates after re-running a prove script. "decision verified" means a test sent that host\'s hook payload for the gate and the hook answered deny; it does not show the app obeyed. "decision: not denied by this gate" means this gate did not deny the command in the probe (it may have been allowed, or denied by another gate). Consequence verified is a separate column and needs a run of the real app. "untested" means no run exists. Details and the exact check per host: [docs/host-compatibility.md](host-compatibility.md).',
    '',
    renderTable(results),
    '',
    '### Which hosts hard-stop, and how they fail',
    '',
    renderSummaryTable(results),
    END,
  ].join('\n');
}

function renderDoc(results) {
  const out = [
    '# Gate coverage by host',
    '',
    'Generated by `node scripts/host-gate-matrix.js --write` (`npm run compat:matrix`). Do not edit by hand: `npm run compat:check` and `tests/host-gate-matrix.test.js` fail when this file differs from a fresh run.',
    '',
    'A cell says **decision verified** only when the generator ran that gate\'s denial through the host\'s real hook path in this checkout and the hook denied it. **decision: not denied by this gate**: this gate did not deny the command in the probe (allowed, or denied by another gate). **Consequence verified** (a separate column) means the real app was started and the command was really stopped; hosts without such a run say no. **untested**: no run exists, so nothing is claimed. **out of scope**: the thing is not a tool call, so no hook sees it.',
    '',
    renderTable(results),
    '',
    '## Which hosts hard-stop, and how they fail',
    '',
    renderSummaryTable(results),
    '',
    ...results.summary.map((sm) => `- **${sm.label}**: ${sm.failCheck}`),
    '',
    '## How each host was checked',
    '',
    ...results.hosts.map((h) => `- **${h.label}**: ${h.check}`),
    '',
    '## Probes',
    '',
    '| Row | Command or note | Claude Code check | Cursor check | Codex check | Gemini CLI check |',
    '|---|---|---|---|---|---|',
    ...results.rows.map((row) => `| ${row.id} | ${row.command ? `\`${row.command}\`` : row.note} | ${row.cells['claude-code'].check.replace(/\|/g, '/')} | ${row.cells.cursor.check.replace(/\|/g, '/')} | ${row.cells.codex.check.replace(/\|/g, '/')} | ${row.cells['gemini-cli'].check.replace(/\|/g, '/')} |`),
    '',
    '## Limits',
    '',
    '- A denial here is the default configuration in a clean home folder. A project profile, strict mode or a different install can change it.',
    '- Codex CLI: it skips hooks until you trust them once (run `/hooks`), so nothing is checked before that. Releases before 1.106.0 wrote the hooks to a file Codex does not read. Update, then run `thumbgate init --agent codex` again.',
    '- Gemini CLI: releases up to 1.104.0 wrote hook names Gemini CLI skips, so nothing was checked there. Update, then run `thumbgate init --agent gemini` again.',
    '- Text typed into a chat window or web page is never seen by a hook. ThumbGate gates tool calls such as shell commands and file writes, not text typed into a web page.',
    '- Gates that need project state (task scope, release readiness, approvals) have no stateless denial to run and are not in this table.',
    '',
  ];
  return out.join('\n');
}

function spliceReadme(readme, block) {
  const startAt = readme.indexOf(START);
  const endAt = readme.indexOf(END);
  if (startAt !== -1 && endAt > startAt) return readme.slice(0, startAt) + block + readme.slice(endAt + END.length);
  const anchor = '\n## Docs\n';
  const at = readme.indexOf(anchor);
  if (at === -1) throw new Error('README has no "## Docs" heading to place the table before');
  return `${readme.slice(0, at)}\n${block}\n${readme.slice(at)}`;
}

function render(results, readme) {
  return {
    json: `${JSON.stringify(results, null, 2)}\n`,
    doc: renderDoc(results),
    readme: spliceReadme(readme, renderReadmeBlock(results)),
    page: renderPage(results),
  };
}

function main(argv) {
  const mode = argv.includes('--write') ? 'write' : 'check';
  const results = runProbes();
  const errors = validateResults(results);
  if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
  const next = render(results, fs.readFileSync(README_PATH, 'utf8'));
  if (mode === 'write') {
    fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
    fs.writeFileSync(RESULTS_PATH, next.json);
    fs.writeFileSync(DOC_PATH, next.doc);
    fs.writeFileSync(README_PATH, next.readme);
    fs.writeFileSync(PAGE_PATH, next.page);
    console.log(`wrote ${path.relative(ROOT, RESULTS_PATH)}, ${path.relative(ROOT, DOC_PATH)} and the README block`);
    return;
  }
  const stale = [];
  if (!fs.existsSync(RESULTS_PATH) || fs.readFileSync(RESULTS_PATH, 'utf8') !== next.json) stale.push('docs/compat/host-gate-results.json');
  if (!fs.existsSync(DOC_PATH) || fs.readFileSync(DOC_PATH, 'utf8') !== next.doc) stale.push('docs/host-compatibility.md');
  if (fs.readFileSync(README_PATH, 'utf8') !== next.readme) stale.push('README.md');
  if (!fs.existsSync(PAGE_PATH) || fs.readFileSync(PAGE_PATH, 'utf8') !== next.page) stale.push('public/learn/enforcement-matrix.html');
  if (stale.length) { console.error(`out of date, rerun: node scripts/host-gate-matrix.js --write\n${stale.join('\n')}`); process.exit(1); }
  console.log('host gate matrix is current');
}

module.exports = { PAGE_PATH, HOSTS, GATE_ROWS, RESULTS_PATH, DOC_PATH, README_PATH, START, END, runProbes, validateResults, render, renderTable, spliceReadme };

if (require.main === module) main(process.argv.slice(2));
