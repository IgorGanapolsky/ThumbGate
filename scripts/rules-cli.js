'use strict';

/**
 * thumbgate rules list|show|add|edit|delete|disable|enable|preview
 * Rules a person writes ahead of time (scripts/user-rules.js). Reading is open to anyone; changing is for the
 * person at their own terminal: an agent shell is refused (exit 2), and the hook denies the command text too.
 * Design: docs/designs/2026-12-16-user-managed-gates.md
 */

const SUBCOMMANDS = ['list', 'show', 'add', 'edit', 'delete', 'disable', 'enable', 'preview'];
const MUTATING = new Set(['add', 'edit', 'delete', 'disable', 'enable']);

const USAGE = [
  'Usage: npx thumbgate rules <list|show|add|edit|delete|disable|enable|preview> [options]',
  '',
  '  list [--json]                                        Your rules for this project',
  '  show <id>                                            One rule in full',
  '  preview --pattern "<regex>" [--tool Bash]            Replay a pattern over your history first',
  '  add --pattern "<regex>" [--name ...] [--message ...] [--action warn|block] [--tool Bash]',
  '  edit <id> [--pattern ...] [--name ...] [--message ...] [--action warn|block] [--tool Bash]',
  '  delete <id> | disable <id> | enable <id>',
  '',
  'A rule warns by default; --action block refuses the call and asks you to type BLOCK. Rules apply to this project on the',
  'agent\'s next command. Changing rules needs your own terminal (an agent shell is refused). Bare `thumbgate rules`',
  'still writes prevention-rules.md.',
].join('\n');

function positional(argv) {
  const rest = argv.slice(1);
  return rest.find((a) => !a.startsWith('--')) || '';
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) { out[arg.slice(2, eq)] = arg.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { out[arg.slice(2)] = next; i += 1; } else out[arg.slice(2)] = true;
  }
  return out;
}

function line(rule) {
  return `${rule.id}  ${rule.action}${rule.disabled ? ' (off)' : ''}  /${rule.pattern}/  ${(rule.toolNames || []).join(',')}${rule.name ? `  "${rule.name}"` : ''}`;
}

function askBlock(io) {
  return new Promise((resolve) => {
    const readline = require('readline');
    const rl = readline.createInterface({ input: io.stdin, output: io.stdout });
    rl.question('A block rule refuses matching calls. Type BLOCK to confirm: ', (answer) => { rl.close(); resolve(String(answer).trim() === 'BLOCK'); });
  });
}

function previewLine(result) {
  if (!result || !result.ok) return null;
  const rough = result.incomplete ? ` (${result.incomplete} rows were cut or redacted, so this is approximate)` : ' (approximate: no command canonicalisation)';
  return `Preview: would have matched ${result.matched} of ${result.scanned} past calls; you had allowed ${result.alreadyAllowed}${rough}.`;
}

async function run(argv, ctx = {}) {
  const io = { stdin: ctx.stdin || process.stdin, stdout: ctx.stdout || process.stdout, env: ctx.env || process.env };
  const log = ctx.log || ((m) => io.stdout.write(`${m}\n`));
  const err = ctx.err || ((m) => process.stderr.write(`${m}\n`));
  const cwd = ctx.cwd || process.cwd();
  const sub = argv[0];
  if (!sub || sub === 'help' || sub === '--help') { log(USAGE); return 0; }
  if (!SUBCOMMANDS.includes(sub)) { err(`Unknown rules command "${sub}".\n${USAGE}`); return 1; }
  const rules = require('./user-rules');
  const opts = { cwd, env: io.env };
  const f = flags(argv.slice(1));
  const id = positional(argv);
  const json = Boolean(f.json);

  if (MUTATING.has(sub)) {
    const { shellCallerLooksLikeAgent } = require('./person-approval');
    const asPerson = io.env.THUMBGATE_RULES_AS_PERSON === '1';
    if (!asPerson && shellCallerLooksLikeAgent(io.env, io.stdin, io.stdout)) {
      err('ThumbGate: only the person changes rules. Run `npx thumbgate rules ' + sub + '` in your own terminal, or use `thumbgate dashboard --open`. An agent that needs a rule should say what it wants and let the person add it.');
      return 2;
    }
  }

  if (sub === 'list') {
    const mine = rules.list(opts);
    if (json) { log(JSON.stringify(mine, null, 2)); return mine.error ? 1 : 0; }
    if (mine.error) { err(`Could not read your rules: ${mine.error}`); return 1; }
    log(mine.rules.length ? mine.rules.map(line).join('\n') : 'No rules of your own yet. Add one: npx thumbgate rules add --pattern "terraform\\s+apply"');
    return 0;
  }
  if (sub === 'show') {
    const rule = rules.get(id, opts);
    if (!rule) { err(`No rule with id ${id || '(none given)'}.`); return 1; }
    log(JSON.stringify(rule, null, 2));
    return 0;
  }
  if (sub === 'preview') {
    const result = rules.preview({ pattern: f.pattern, tool: typeof f.tool === 'string' ? f.tool : undefined });
    if (json) { log(JSON.stringify(result, null, 2)); return result.ok ? 0 : 1; }
    if (!result.ok) { err(result.error); return 1; }
    log(previewLine(result));
    return 0;
  }

  const author = { ...opts, actor: 'person-cli' };
  let result;
  if (sub === 'add') {
    const fields = { name: f.name, pattern: f.pattern, action: f.action, message: f.message, toolNames: f.tool };
    const checked = rules.validate(fields);
    if (!checked.ok) { err(checked.error); return 1; }
    const shown = previewLine(rules.preview({ pattern: f.pattern, tool: typeof f.tool === 'string' ? f.tool : undefined }));
    if (shown) log(shown);
    if (checked.value.action === 'block') {
      if (!io.stdin.isTTY) { err('A block rule needs you at a terminal to type BLOCK. Add it as a warn rule, or run this in your own terminal.'); return 1; }
      if (!(await askBlock(io))) { err('Not confirmed. No rule added.'); return 1; }
    }
    result = rules.create(fields, author);
  } else if (sub === 'edit') {
    if (!id) { err('Name the rule: thumbgate rules edit <id> --pattern ...'); return 1; }
    const patch = {};
    for (const [flag, field] of [['name', 'name'], ['pattern', 'pattern'], ['message', 'message'], ['action', 'action'], ['tool', 'toolNames']]) if (f[flag] !== undefined) patch[field] = f[flag];
    if (!Object.keys(patch).length) { err('Nothing to change: give --pattern, --action, --message, --name or --tool.'); return 1; }
    if (patch.action === 'block') {
      if (!io.stdin.isTTY) { err('Making a rule block needs you at a terminal to type BLOCK.'); return 1; }
      if (!(await askBlock(io))) { err('Not confirmed. Rule unchanged.'); return 1; }
    }
    result = rules.update(id, patch, author);
  } else if (sub === 'delete') result = rules.remove(id, author);
  else if (sub === 'disable') result = rules.setDisabled(id, true, author);
  else result = rules.setDisabled(id, false, author);

  if (json) { log(JSON.stringify(result, null, 2)); return result.ok ? 0 : 1; }
  if (!result.ok) { err(result.error); return result.refused ? 2 : 1; }
  log(`${sub === 'add' ? 'Added' : sub === 'edit' ? 'Updated' : sub === 'delete' ? 'Deleted' : sub === 'disable' ? 'Disabled' : 'Enabled'}: ${line(result.rule)}`);
  log('The agent sees it on its next command.');
  return 0;
}

module.exports = { run, SUBCOMMANDS, USAGE };
