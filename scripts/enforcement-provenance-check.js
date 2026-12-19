#!/usr/bin/env node
'use strict';

/**
 * Enforcement provenance check.
 *
 * Every registered hook that can DENY a tool call is security control code.
 * For recognized script references, compare on-disk bytes against a pinned
 * revision of the default branch. This is not live enforcement evidence.
 *
 * Why this exists (2026-08-03):
 *   A guard was installed into the user runtime from a pull request that had
 *   been CLOSED WITHOUT MERGING. It was registered with a match-everything
 *   pattern, so it hard-denied tool calls in every project on the machine. Its
 *   tests never ran in CI, it was absent from the published package, and it was
 *   hand-edited afterwards. Nothing detected any of that for two days.
 *
 * The invariant: enforcement code that is not on the default branch has not
 * been reviewed, and unreviewed enforcement code must not be enforcing.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'Stop', 'SessionStart', 'UserPromptSubmit'];
const SETTINGS_DIR = '.claude';
const SETTINGS_FILES = ['settings.json', 'settings.local.json'];

function settingsCandidates(repoRoot, home) {
  return [
    path.join(home, SETTINGS_DIR, SETTINGS_FILES[0]),
    ...SETTINGS_FILES.map((f) => path.join(repoRoot, SETTINGS_DIR, f)),
  ];
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Pull every script path referenced by a hook command string. */
function scriptPathsFrom(command) {
  const out = [];
  // Paths may be bare or wrapped in single/double quotes — a quoted path is the
  // common form and missing it would blind this check to the very case it exists for.
  const re = /(?:^|[\s"'])((?:[\w./~$-]|\\ )+\.(?:js|mjs|cjs|sh))(?=[\s"']|$)/g;
  let m;
  while ((m = re.exec(String(command || '')))) out.push(m[1].replace(/^["']|["']$/g, ''));
  return out;
}

function resolvePath(p, repoRoot, home = os.homedir()) {
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  if (path.isAbsolute(p)) return p;
  return path.join(repoRoot, p);
}

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;

function git(repoRoot, args) {
  return execFileSync('/usr/bin/git', args, {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin' }, timeout: 5000, maxBuffer: MAX_SCRIPT_BYTES,
  });
}

function resolveRevision(repoRoot, ref) {
  try {
    return git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
  } catch {
    return null;
  }
}

function verifyScript(repoRoot, absolute, revision) {
  const rel = path.relative(repoRoot, absolute);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return 'not a regular in-repository file';
  }
  try {
    const stat = fs.lstatSync(absolute);
    const real = fs.realpathSync(absolute);
    if (!stat.isFile() || !real.startsWith(fs.realpathSync(repoRoot) + path.sep)) {
      return 'not a regular in-repository file';
    }
    if (stat.size > MAX_SCRIPT_BYTES) return 'script exceeds audit size limit';
    const treePath = rel.split(path.sep).join('/');
    const entry = git(repoRoot, ['ls-tree', '-z', revision, '--', `:(literal)${treePath}`]).toString('utf8');
    const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
    if (!blob) return 'no regular-file blob at the reference revision';
    if (!fs.readFileSync(real).equals(git(repoRoot, ['cat-file', 'blob', blob]))) {
      return 'on-disk script differs from the reference revision';
    }
    return null;
  } catch (error) {
    return error.code === 'ENOENT' ? 'registered hook script does not exist' : 'script or reference blob could not be read';
  }
}

function trackedOnDefaultBranch(repoRoot, absolute, defaultBranch) {
  const revision = resolveRevision(repoRoot, defaultBranch);
  return Boolean(revision && !verifyScript(repoRoot, absolute, revision));
}

function collectHooks(settings) {
  const found = [];
  const hooks = (settings && settings.hooks) || {};
  for (const event of HOOK_EVENTS) {
    for (const group of hooks[event] || []) {
      for (const hook of group.hooks || []) {
        if (hook && hook.command) {
          found.push({ event, matcher: group.matcher || '(any)', command: hook.command });
        }
      }
    }
  }
  return found;
}

function audit(repoRoot, defaultBranch, { home = os.homedir() } = {}) {
  const revision = resolveRevision(repoRoot, defaultBranch);
  const problems = [];
  let checked = 0;
  let verified = 0;
  if (!revision) return { revision, checked, verified, problems };
  for (const file of new Set(settingsCandidates(repoRoot, home))) {
    const settings = readJson(file);
    if (!settings) continue;
    for (const hook of collectHooks(settings)) {
      for (const raw of scriptPathsFrom(hook.command)) {
        checked += 1;
        const why = verifyScript(repoRoot, resolvePath(raw, repoRoot, home), revision);
        if (why) problems.push({ event: hook.event, matcher: hook.matcher, file, script: raw, why });
        else verified += 1;
      }
    }
  }
  return { revision, checked, verified, problems };
}

function main() {
  const repoRoot = process.cwd();
  const defaultBranch = process.env.THUMBGATE_DEFAULT_BRANCH || 'origin/main';
  const { revision, checked, verified, problems } = audit(repoRoot, defaultBranch);
  if (!revision) {
    console.error('Enforcement provenance unverified: could not resolve the reference revision.');
    return 1;
  }
  if (!checked) {
    console.error('Enforcement provenance unverified: no script references found.');
    return 1;
  }
  if (problems.length === 0) {
    console.log(`Enforcement provenance: ${verified} recognized reference(s) match ${revision} byte-for-byte. Hook invocation not tested.`);
    return 0;
  }

  console.error(`Enforcement provenance failed: ${problems.length} of ${checked} reference(s) unverified against ${revision}.`);
  for (const p of problems) {
    console.error(`  ${p.event}: ${p.script} in ${p.file}: ${p.why}`);
  }
  return 1;
}

if (path.resolve(process.argv[1] || '') === path.resolve(__filename)) {
  process.exit(main());
}

module.exports = { scriptPathsFrom, collectHooks, trackedOnDefaultBranch, resolvePath, audit };
