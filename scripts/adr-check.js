'use strict';

/**
 * adr-check.js: which architecture decisions are actually checked before an agent's tool call runs.
 *
 *   thumbgate adr-check [dir] [--json] [--check] [--all]
 *
 * InfoQ's December 2026 Software Architects' Newsletter describes the Skeleton Architecture (stable,
 * human-defined guardrails kept apart from AI-generated code) and, for architects in the agentic era,
 * "translate architectural decisions into automated checks, and establish where human oversight belongs".
 * Teams write those decisions down as architecture decision records (ADRs). This command reads the ADRs in a
 * repo, picks out the commands a decision forbids (inline code in a sentence that says never, must not,
 * do not, forbidden...), and hands each one to the same pre-action check the agent's hook uses. It reports
 * whether that command would be blocked, sent to a person for approval, warned about, or allowed with no check.
 *
 * Read-only: nothing is executed, no rule is created, and the checks run in a child process whose home and
 * state folders are temporary, so the project's own .thumbgate store is not written. The project's learned
 * rules and the owner's extra-gates file are copied into that temporary folder so the result matches what
 * the hook would decide on this machine.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ADR_DIRS = ['docs/adr', 'docs/adrs', 'doc/adr', 'doc/adrs', 'adr', 'adrs', 'docs/architecture/decisions', 'docs/architecture/adr', 'architecture/decisions', 'doc/architecture/decisions'];
const DECISION_HEADING = /^#{1,6}\s*(decision|decision outcome|chosen option)\s*:?\s*$/i;
const ANY_HEADING = /^(#{1,6})\s+/;
const INACTIVE_STATUS = /\b(superseded|deprecated|rejected|withdrawn|obsolete)\b/i;
const PROHIBITION = /\b(never|must not|must never|mustn't|do not|don't|shall not|should not|shouldn't|may not|cannot|can't|forbid|forbids|forbidden|prohibit|prohibits|prohibited|not allowed|not permitted|no longer|avoid|ban|banned|disallow|disallowed)\b/i;
const MAX_COMMANDS = 200;

function listAdrFiles(root, explicitDir) {
  const dirs = explicitDir ? [explicitDir] : ADR_DIRS.map((d) => path.join(root, d));
  const files = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (err) {
      if (explicitDir) throw err;
      continue;
    }
    for (const name of names.sort()) {
      if (!/\.(md|markdown)$/i.test(name)) continue;
      if (/^(readme|index|template|adr-template)\.(md|markdown)$/i.test(name)) continue;
      files.push(path.join(dir, name));
    }
  }
  return files;
}

function titleOf(text, file) {
  const m = text.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : path.basename(file);
}

function statusOf(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const inline = lines[i].match(/^\s*(?:[-*+]\s+)?(?:#{1,6}\s*)?(?:\*\*)?status(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$/i);
    if (inline) return inline[1].replace(/\*/g, '').trim();
    if (/^#{1,6}\s*status\b/i.test(lines[i])) {
      for (let j = i + 1; j < lines.length; j += 1) {
        if (!lines[j].trim()) continue;
        if (ANY_HEADING.test(lines[j])) break;
        return lines[j].replace(/\*/g, '').trim();
      }
    }
  }
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const s = fm[1].match(/^status\s*:\s*(.+)$/im);
    if (s) return s[1].trim();
  }
  return '';
}

function decisionText(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let level = 0;
  for (const line of lines) {
    const h = line.match(ANY_HEADING);
    if (level) {
      if (h && h[1].length <= level) level = 0;
      else { out.push(line); continue; }
    }
    if (DECISION_HEADING.test(line)) level = line.match(ANY_HEADING)[1].length;
  }
  return { text: out.join('\n'), found: out.length > 0 };
}

function splitSentences(text) {
  const blocks = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) { current = null; continue; }
    const item = rawLine.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    const heading = ANY_HEADING.test(rawLine.trim());
    if (item || heading || current === null) {
      current = { text: item ? item[1] : rawLine.trim() };
      blocks.push(current);
    } else {
      current.text += ' ' + rawLine.trim();
    }
    if (heading) current = null;
  }
  const sentences = [];
  for (const block of blocks) {
    const line = block.text;
    let buf = '';
    let inCode = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '`') inCode = !inCode;
      buf += ch;
      if (!inCode && /[.!?;]/.test(ch) && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
        sentences.push(buf.trim());
        buf = '';
      }
    }
    if (buf.trim()) sentences.push(buf.trim());
  }
  return sentences;
}

const KNOWN_TOOLS = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'rm', 'sudo', 'docker', 'kubectl', 'helm', 'terraform', 'psql', 'mysql', 'redis-cli', 'mongo', 'mongosh', 'aws', 'gcloud', 'az', 'curl', 'wget', 'ssh', 'scp', 'chmod', 'chown', 'dd', 'mkfs', 'kill', 'pkill', 'killall', 'pip', 'pip3', 'cargo', 'go', 'make', 'gh', 'heroku', 'fly', 'flyctl', 'vercel', 'netlify', 'railway', 'drop', 'truncate', 'delete', 'shutdown', 'reboot', 'systemctl', 'launchctl', 'brew', 'apt', 'apt-get']);

function looksLikeCommand(span, prose = '') {
  const s = span.trim();
  if (!s || s.length > 200) return false;
  if (/^https?:\/\//i.test(s)) return false;
  if (/^[A-Z0-9_]+$/.test(s)) return false; // env var or constant
  // An executable script path named as something to run is a command, not a file reference.
  if (/^(?:\.{1,2}\/|\/|(?:[\w.-]+\/)+)?[\w.-]+\.(?:sh|bash|zsh|command)$/i.test(s) && /\b(run|execute|invoke|launch)\b/i.test(prose) && !/\b(edit|change|modify|write|delete|remove)\b/i.test(prose)) return true;
  if (/^--?[\w-]+$/.test(s)) return false; // a bare flag
  if (/[\w-]\.(js|ts|mjs|cjs|md|json|ya?ml|txt|py|html|css|sh|toml|lock)\b/i.test(s) && !/\s/.test(s)) return false; // a file name
  if (/\//.test(s) && !/\s/.test(s)) return false; // a bare path or route
  if (/^[a-z]+(_[a-z0-9]+)+$/.test(s)) return false; // snake_case identifier or event name
  if (/<[A-Za-z_][^>]*>/.test(s)) return false; // placeholders and comparisons
  // Parentheses and braces inside a multi-word shell command (quoted SQL, brace expansion) are still a command.
  const shellish = /\s/.test(s) && /^[a-z0-9_.:\/-]/i.test(s);
  if (!shellish && /[{}]|\(|\)|\$\{/.test(s)) return false; // standalone code
  if (!/\s/.test(s)) {
    return KNOWN_TOOLS.has(s.toLowerCase()) || /^[a-z][\w-]*:[\w:-]+$/i.test(s);
  }
  const first = s.split(/\s+/)[0].toLowerCase();
  if (/^(allow|deny|block|warn|ask)$/.test(first)) return false;
  return /^[a-z0-9_.:\/-]+$/i.test(first) && /[a-z]/i.test(s);
}

const RECOMMENDATION = /\b(use|using|prefer|prefers|preferred|instead|rather|recommend|recommends|recommended|favour|favor)\b/i;

function splitClauses(sentence) {
  const clauses = [];
  let buf = '';
  let inCode = false;
  for (const ch of sentence) {
    if (ch === '`') inCode = !inCode;
    if (!inCode && (ch === ',' || ch === ';')) { clauses.push(buf); buf = ''; continue; }
    buf += ch;
  }
  clauses.push(buf);
  return clauses;
}

function forbiddenCommands(text) {
  const found = [];
  for (const sentence of splitSentences(text)) {
    if (!PROHIBITION.test(sentence.replace(/`[^`]*`/g, ' '))) continue;
    let inheritedProhibition = false;
    for (const clause of splitClauses(sentence)) {
      let prose = clause.replace(/`[^`]*`/g, ' ');
      const coordinated = /^\s*(?:nor|or|and)\b/i.test(prose);
      if (!PROHIBITION.test(prose) && RECOMMENDATION.test(prose) && !(inheritedProhibition && coordinated && /\bnor\b/i.test(prose))) continue;
      if (PROHIBITION.test(prose)) inheritedProhibition = true;
      else if (!coordinated) inheritedProhibition = false;
      // "Never run A but use B instead": the recommendation after but/however is not forbidden.
      const masked = clause.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length));
      const cut = masked.search(/\b(?:but|however)\b/i);
      let scan = clause;
      if (cut >= 0 && RECOMMENDATION.test(masked.slice(cut))) {
        scan = clause.slice(0, cut);
        prose = scan.replace(/`[^`]*`/g, ' ');
      }
      const re = /`([^`\n]+)`/g;
      let m;
      while ((m = re.exec(scan)) !== null) {
        const cmd = m[1].trim().replace(/^\$\s+/, '');
        if (looksLikeCommand(cmd, prose) && !found.includes(cmd)) found.push(cmd);
      }
    }
  }
  return found;
}

function parseAdr(file, root) {
  const text = fs.readFileSync(file, 'utf8');
  const status = statusOf(text);
  const decision = decisionText(text);
  return {
    file: path.relative(root, file) || file,
    title: titleOf(text, file),
    status,
    active: !INACTIVE_STATUS.test(status),
    decisionSection: decision.found,
    commands: decision.found ? forbiddenCommands(decision.text) : [],
  };
}

function classify(output) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { return { verdict: 'error', gate: '' }; }
  const hook = (parsed && parsed.hookSpecificOutput) || {};
  const decision = String(hook.permissionDecision || parsed.decision || '').toLowerCase();
  const text = String(hook.permissionDecisionReason || hook.additionalContext || parsed.reason || '');
  const gateMatch = text.match(/\[GATE:([^\]]+)\]/) || text.match(/\[([A-Z][A-Z0-9-]+:[^\]]+)\]/);
  const gate = gateMatch ? gateMatch[1] : '';
  if (/hook-budget-strict|could not check this call|\[ThumbGate Error\]/i.test(text)) return { verdict: 'error', gate: gate || 'incomplete' };
  if (decision === 'deny' || decision === 'block') return { verdict: 'block', gate };
  if (decision === 'ask') return { verdict: 'ask', gate };
  if (/\bWARN(?:ING)?\b/i.test(text) || gate) return { verdict: 'warn', gate };
  return { verdict: 'no check', gate: '' };
}

function findFeedbackDir(projectDir) {
  try {
    const { resolveFeedbackDir } = require('./feedback-paths');
    const dir = resolveFeedbackDir({ cwd: projectDir });
    return dir && fs.existsSync(dir) ? dir : null;
  } catch { return null; }
}

function evaluateCommands(commands, { projectDir }) {
  if (!commands.length) return [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-adr-check-'));
  const home = path.join(tmp, 'home');
  const fb = path.join(tmp, 'feedback');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(fb, { recursive: true });
  const realHome = os.homedir();
  try {
    const installId = path.join(realHome, '.thumbgate', 'install-id');
    if (fs.existsSync(installId)) {
      const dst = path.join(home, '.thumbgate', 'install-id');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(installId, dst);
      const st = fs.statSync(installId);
      fs.utimesSync(dst, st.atime, st.mtime);
    }
  } catch { /* entitlement files are optional */ }
  for (const rel of [['.thumbgate', 'license.json'], ['.config', 'thumbgate', 'license.json'], ['.config', 'thumbgate', 'dev.json']]) {
    try {
      const src = path.join(realHome, ...rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(home, ...rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } catch { /* entitlement files are optional */ }
  }
  for (const name of ['override-disabled-rules.json', 'override-allow-once.json', 'override-removed-learned-rules.json']) {
    try {
      const src = path.join(realHome, '.thumbgate', name);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(home, '.thumbgate', name);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } catch { /* overrides are optional */ }
  }
  // Satisfied `unless` conditions live in gate-state.json under the live state folder. Without this copy the
  // sandbox re-enables a gate the hook already lets through, and the report claims a block that does not happen.
  try {
    const liveStateDir = process.env.THUMBGATE_STATE_DIR
      || (process.env.XDG_STATE_HOME ? path.join(process.env.XDG_STATE_HOME, 'thumbgate') : null)
      || (process.env.CODEX_SANDBOX ? path.join(os.tmpdir(), 'thumbgate') : null)
      || path.join(realHome, '.thumbgate');
    for (const name of ['gate-state.json', 'session-constraints.json', 'governance-state.json']) {
      const src = path.join(liveStateDir, name);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(home, '.thumbgate', name);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  } catch { /* satisfied conditions are optional */ }
  const realFeedback = findFeedbackDir(projectDir);
  if (realFeedback) {
    for (const name of ['auto-promoted-gates.json', 'lesson-checks.json', 'admin-overrides.json', 'send-gate-state.json']) {
      const src = path.join(realFeedback, name);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(fb, name));
    }
  }
  const env = { ...process.env };
  const extraSrc = env.THUMBGATE_EXTRA_GATES || path.join(os.homedir(), '.config', 'thumbgate', 'extra-gates.json');
  for (const key of Object.keys(env)) {
    if (/^THUMBGATE_.*(DIR|PATH|LOG|FILE|STORE)$/.test(key) || key === 'XDG_STATE_HOME' || key === 'THUMBGATE_HOME') delete env[key];
  }
  delete env.THUMBGATE_SESSION_ID;
  // Hypothetical replays must not post Slack alerts or touch the live alert cooldown.
  delete env.THUMBGATE_SLACK_WEBHOOK_URL;
  env.THUMBGATE_NO_TELEMETRY = '1';
  env.THUMBGATE_SLACK_ALERT_STATE = path.join(home, '.thumbgate', 'slack-alert-state.json');
  Object.assign(env, {
    THUMBGATE_TEAM_SYNC: '0',
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_STATE_DIR: path.join(home, '.thumbgate'),
    THUMBGATE_RUNTIME_DIR: path.join(home, '.thumbgate'),
    THUMBGATE_FEEDBACK_DIR: fb,
    THUMBGATE_FINDINGS_LEDGER_PATH: path.join(fb, 'findings-ledger.jsonl'),
    THUMBGATE_PROJECT_DIR: projectDir,
    THUMBGATE_NO_NUDGE: '1',
  });
  if (fs.existsSync(extraSrc)) {
    const dst = path.join(home, '.config', 'thumbgate', 'extra-gates.json');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(extraSrc, dst);
  }
  fs.mkdirSync(env.THUMBGATE_STATE_DIR, { recursive: true });
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const results = [];
  try {
    commands.forEach((command, index) => {
      const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, session_id: 'adr-check-' + index, cwd: projectDir });
      const run = spawnSync(process.execPath, [cli, 'gate-check'], { input: payload, env, cwd: projectDir, encoding: 'utf8', timeout: 30000 });
      results.push(run.error ? { verdict: 'error', gate: '' } : classify(run.stdout || ''));
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return results;
}

function runAdrCheck({ projectDir = process.cwd(), dir, includeInactive = false } = {}) {
  const root = path.resolve(projectDir);
  const explicit = dir ? path.resolve(root, dir) : null;
  if (explicit && !fs.existsSync(explicit)) return { ok: false, error: 'No such folder: ' + explicit };
  if (explicit && !fs.statSync(explicit).isDirectory()) return { ok: false, error: 'Not a folder: ' + explicit };
  let files;
  try { files = listAdrFiles(root, explicit); } catch (err) {
    return { ok: false, error: 'Could not read folder: ' + explicit + ' (' + (err && err.code ? err.code : 'error') + ')' };
  }
  const adrs = files.map((f) => parseAdr(f, root));
  const checked = adrs.filter((a) => includeInactive || a.active);
  const commands = [];
  for (const adr of checked) for (const c of adr.commands) if (!commands.includes(c)) commands.push(c);
  const limited = commands.slice(0, MAX_COMMANDS);
  const verdicts = evaluateCommands(limited, { projectDir: root });
  const byCommand = new Map(limited.map((c, i) => [c, verdicts[i]]));
  const rows = [];
  for (const adr of adrs) {
    const skipped = !includeInactive && !adr.active;
    if (skipped || !adr.commands.length) {
      rows.push({ file: adr.file, title: adr.title, status: adr.status, command: '', verdict: skipped ? 'skipped' : (adr.decisionSection ? 'no command named' : 'no decision section'), gate: '' });
      continue;
    }
    for (const c of adr.commands) {
      const v = byCommand.get(c) || { verdict: 'not checked', gate: '' };
      rows.push({ file: adr.file, title: adr.title, status: adr.status, command: c, verdict: v.verdict, gate: v.gate });
    }
  }
  const totals = {};
  for (const r of rows) if (r.command) totals[r.verdict] = (totals[r.verdict] || 0) + 1;
  return { ok: true, projectDir: root, adrCount: adrs.length, searchedDirs: explicit ? [path.relative(root, explicit) || '.'] : ADR_DIRS, rows, totals, truncated: commands.length > limited.length };
}

function pad(value, size) {
  const s = String(value);
  return s.length > size ? s.slice(0, size - 1) + '…' : s.padEnd(size);
}

function format(result) {
  if (!result.adrCount) {
    return 'ThumbGate ADR check: no architecture decision records found. Looked in ' + result.searchedDirs.join(', ') + '. Pass the folder: thumbgate adr-check <dir>';
  }
  const lines = ['ThumbGate ADR check: ' + result.adrCount + ' decision record(s). Nothing executed, nothing written to your project.', ''];
  const fileW = Math.min(44, Math.max(8, ...result.rows.map((r) => r.file.length)));
  const cmdW = Math.min(40, Math.max(7, ...result.rows.map((r) => r.command.length)));
  lines.push(pad('ADR', fileW) + ' ' + pad('VERDICT', 19) + ' ' + pad('COMMAND', cmdW) + ' GATE');
  for (const r of result.rows) lines.push(pad(r.file, fileW) + ' ' + pad(r.verdict, 19) + ' ' + pad(r.command, cmdW) + ' ' + r.gate);
  const order = ['block', 'ask', 'warn', 'no check', 'error', 'not checked'];
  const t = order.filter((k) => result.totals[k]).map((k) => result.totals[k] + ' ' + k);
  lines.push('');
  lines.push('Forbidden commands named in decisions: ' + (t.length ? t.join(', ') : 'none') + '.');
  lines.push('block = stopped before it runs. ask = a person approves first. warn = flagged, still runs. no check = the decision is written down but nothing checks it.');
  if (result.totals['no check']) lines.push('For a "no check" command, try a rule on your history first: thumbgate rule-preview --pattern "<command>"');
  if (result.truncated) lines.push('Only the first ' + MAX_COMMANDS + ' commands were checked.');
  return lines.join('\n');
}

function runCli(argv = [], opts = {}) {
  const log = opts.log || console.log;
  const error = opts.error || console.error;
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (inline !== undefined) args[k] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') && k === 'dir') { args[k] = argv[i + 1]; i += 1; }
    else args[k] = true;
  }
  if (args.help) {
    log('Usage: thumbgate adr-check [dir] [--json] [--check] [--all]\n\nReads architecture decision records and shows, for each command a decision forbids, whether ThumbGate would block it, ask a person, warn, or allow it with no check. Read-only.');
    return 0;
  }
  const result = runAdrCheck({ projectDir: opts.projectDir || process.cwd(), dir: args.dir || args._[0], includeInactive: Boolean(args.all) });
  if (!result.ok) { error(result.error); return 1; }
  log(args.json ? JSON.stringify(result, null, 2) : format(result));
  if (!args.check) return 0;
  const incomplete = result.truncated || result.totals['not checked'] || result.totals.error;
  return result.totals['no check'] || incomplete ? 2 : 0;
}

module.exports = { ADR_DIRS, listAdrFiles, statusOf, decisionText, splitSentences, forbiddenCommands, parseAdr, classify, runAdrCheck, format, runCli };

if (require.main === module) process.exitCode = runCli(process.argv.slice(2));
