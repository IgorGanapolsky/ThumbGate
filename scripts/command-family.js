'use strict';

/**
 * Command families: what a learned lesson should still catch when the agent words the same
 * command differently (flag order, `yarn x` for `npm run x`, `cd dir && node f.js`, `npx` wrappers,
 * quoting, case, long and short flags, `del` for `delete`).
 *
 * A command is reduced to a set of significant tokens per shell segment. A learned rule covers a
 * command when one of its segments holds every token the learned command had. Extra flags on the
 * candidate never stop a match; a missing token (another branch, another environment) always does.
 * Design: docs/designs/2026-12-07-command-family-matching.md
 */

const WRAPPERS = new Set(['sudo', 'npx', 'bunx', 'time', 'nohup', 'command', 'exec', 'env']);
const RUNNERS = new Set(['npm', 'yarn', 'pnpm', 'bun']);
const RUN_WORDS = new Set(['run', 'run-script', 'exec', 'dlx', 'x']);
const SHELLS = new Set(['bash', 'sh', 'zsh']);
// Flags that change how a command prints or confirms, never what it does.
const NOISE_FLAGS = new Set(['--yes', '-y', '--quiet', '-q', '--silent', '--verbose', '-v', '--no-input', '--async',
  '--terragrunt-non-interactive', '--non-interactive', '--no-color', '--', '--no-progress', '--color']);
const FLAG_ALIASES = {
  '-a': '--app', '-r': '--recursive', '-f': '--force', '-e': '--env', '--environment': '--env',
};
// Short flag bundles that spell out long flags (git branch -D == --delete --force).
const BUNDLES = { 'git branch': { D: ['--delete', '--force'], d: ['--delete'] } };
const VERB_ALIASES = { del: 'delete', remove: 'delete', rm: 'delete', destroy: 'delete', 'run:detached': 'run' };
const PROGRAM_ALIASES = { terragrunt: 'terraform', tofu: 'terraform', opentofu: 'terraform' };
const MIN_TOKENS = 2;

function splitSegments(command) {
  // Split on && || ; | and newlines, but never inside quotes (a quoted SQL string may hold a ;).
  const out = [];
  let cur = '';
  let quote = '';
  const text = String(command || '');
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && text[i + 1] === '&')) {
      if (c === '&' || (c === '|' && text[i + 1] === '|')) i += 1;
      out.push(cur); cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function words(segment) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment))) {
    if (m[1] !== undefined || m[2] !== undefined) out.push({ text: m[1] !== undefined ? m[1] : m[2], quoted: true });
    else out.push({ text: m[3], quoted: false });
  }
  return out;
}

function cleanValue(text, quoted) {
  let t = String(text).trim();
  if (quoted && /\s/.test(t)) return t.toLowerCase().replace(/[;\s]+$/g, '').replace(/\s+/g, ' ');
  t = t.replace(/^["']|["']$/g, '').toLowerCase();
  if (/^\$\{?[a-z_][a-z0-9_]*\}?$/.test(t)) return '$' + t.replace(/[${}]/g, '');
  // A file path keeps only its last part (./scripts/x.js == x.js); branch names and URLs stay whole.
  if (t.includes('/') && !/^[a-z]+:\/\//.test(t) && /^(?:\.{0,2}\/)?(?:[\w.-]+\/)*[\w-]+\.\w+$/.test(t)) t = t.split('/').pop();
  return t.replace(/;+$/, '');
}

function segmentTokens(segment) {
  let ws = words(segment);
  // Unwrap `bash -c "<command>"` once.
  if (ws.length >= 3 && SHELLS.has(ws[0].text) && /^-[a-z]*c$/.test(ws[1].text)) return segmentTokens(ws[2].text);
  while (ws.length && (WRAPPERS.has(ws[0].text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0].text))) ws = ws.slice(1);
  if (!ws.length || ws[0].text === 'cd') return [];
  let prog = ws[0].text.toLowerCase().split('/').pop();
  prog = PROGRAM_ALIASES[prog] || prog;
  let rest = ws.slice(1);
  if (RUNNERS.has(prog)) {
    // npm run x, npm run-script x, yarn x, pnpm x, pnpm run x, bun run x: one shape, `run x`.
    if (rest.length && RUN_WORDS.has(rest[0].text)) rest = rest.slice(1);
    const script = rest.shift();
    if (!script) return [prog];
    if (['install', 'i', 'add', 'ci', 'test', 'publish', 'init'].includes(script.text) && prog !== 'bun') {
      return [prog, script.text, ...rest.map((w) => cleanValue(w.text, w.quoted))];
    }
    return ['run', cleanValue(script.text, script.quoted), ...rest.map((w) => cleanValue(w.text, w.quoted))
      .filter((t) => !NOISE_FLAGS.has(t))];
  }
  const tokens = [prog];
  const bundleKey = `${prog} ${rest[0] ? rest[0].text : ''}`;
  rest.forEach((w) => {
    const raw = w.text;
    if (!w.quoted && /^-[A-Za-z]$/.test(raw) && BUNDLES[bundleKey] && BUNDLES[bundleKey][raw[1]]) {
      tokens.push(...BUNDLES[bundleKey][raw[1]]);
      return;
    }
    let t = cleanValue(raw, w.quoted);
    if (!t || NOISE_FLAGS.has(t)) return;
    if (FLAG_ALIASES[t]) t = FLAG_ALIASES[t];
    if (t.startsWith('--') && t.includes('=')) { // --app=x → --app x
      const [flag, value] = [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)];
      tokens.push(FLAG_ALIASES[flag] || flag, value);
      return;
    }
    tokens.push(VERB_ALIASES[t] || t);
  });
  return tokens;
}

// A few different spellings of one effect, rewritten to the spelling the lesson most likely used.
const EFFECT_RULES = [
  { // gh api -X DELETE repos/o/r/releases/<id>  ==  gh release delete
    test: (t) => t[0] === 'gh' && t[1] === 'api' && t.includes('-x') && t.includes('delete') && t.some((x) => /\/releases\/\d+/.test(x) || x.endsWith('releases')),
    tokens: ['gh', 'release', 'delete'],
  },
  { // git push <remote> :<ref>  ==  git branch --delete --force <ref>
    test: (t) => t[0] === 'git' && t[1] === 'push' && t.some((x) => /^:[^:]+/.test(x)),
    tokens: (t) => ['git', 'branch', '--delete', '--force', ...t.filter((x) => /^:[^:]+/.test(x)).map((x) => x.slice(1))],
  },
];

function familyOf(command) {
  const segments = splitSegments(command).map(segmentTokens).filter((t) => t.length > 0);
  const out = segments.map((tokens) => [...new Set(tokens)]);
  for (const tokens of segments) {
    for (const rule of EFFECT_RULES) {
      if (rule.test(tokens)) out.push([...new Set(typeof rule.tokens === 'function' ? rule.tokens(tokens) : rule.tokens)]);
    }
  }
  return out;
}

/** The tokens a gate stores for a learned command: its first meaningful segment, or null when too thin to generalise. */
function learnedFamily(command) {
  const segs = familyOf(command);
  if (!segs.length) return null;
  const tokens = segs.reduce((a, b) => (b.length > a.length ? b : a));
  return tokens.length >= MIN_TOKENS ? tokens : null;
}

/** True when some segment of `command` holds every token of `family`. */
function familyCovers(family, command) {
  if (!Array.isArray(family) || family.length < MIN_TOKENS) return false;
  const want = family.map((t) => String(t).toLowerCase());
  return familyOf(command).some((tokens) => want.every((t) => tokens.includes(t)));
}

module.exports = { familyOf, learnedFamily, familyCovers };
