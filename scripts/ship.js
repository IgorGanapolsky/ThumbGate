#!/usr/bin/env node
'use strict';

/**
 * /ship: branch -> PR -> wait for the ship gate -> merged, in one command.
 *
 *   npm run ship -- [--title "..."] [--body-file f.md] [--agent-owner alias] [--no-wait] [--timeout-min 30]
 *
 * Run it with your work committed. From main it moves your unpushed commits
 * onto a ship/<slug> branch (local main goes back to origin/main; nothing is
 * lost). It opens or reuses the PR (never a draft), then waits for
 * .github/workflows/ship-gate.yml to test, review and merge it.
 *
 * Exit codes (for a red check after merge, open a follow-up PR from the updated base):
 *   0 merged          1 checks red or review threads open
 *   2 nothing to ship / uncommitted work      3 review or hold, PR owner follows through
 *   4 conflict with main                      5 timed out waiting
 *
 * Direct push to main is still allowed (Igor, 2026-11-24). /ship is the default.
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { loadPolicy, summarizeChecks } = require('./ship-policy');

const EXIT = { merged: 0, red: 1, nothing: 2, human: 3, conflict: 4, timeout: 5 };

// Same rule as pr-manager.js buildGhEnv (AGENTS.md): honor GH_TOKEN, fall back to GH_PAT.
function ghEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (!env.GH_TOKEN && !env.GITHUB_TOKEN && env.GH_PAT) env.GH_TOKEN = env.GH_PAT;
  return env;
}

function run(cmd, args, { allowFail = false } = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: ghEnv() });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

function slugify(text = '') {
  const slug = String(text).toLowerCase()
    .replace(/^[a-z]+(\([^)]*\))?!?:\s*/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'change';
}

function branchNameFor(subject, now = new Date()) {
  const stamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `ship/${slugify(subject)}-${stamp}`;
}

/** Decide what the PR's current state means for the shipper. Pure. */
function classifyPrState(view = {}, policy = loadPolicy()) {
  const labels = new Set((view.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
  const state = String(view.state || '').toUpperCase();
  // Entire is optional for auto-merge. Its findings still require owner follow-up in this CLI.
  const checks = summarizeChecks(view.statusCheckRollup || [], {
    ...policy, optionalChecks: (policy.optionalChecks || []).filter((name) => name !== 'Entire Gates'),
  });
  if (state === 'MERGED') {
    const merged = view.mergeCommit?.oid ? `Merged as ${view.mergeCommit.oid}.` : 'Merged.';
    const head = `${view.url} at head ${view.headRefOid}`;
    if (checks.failing.includes('Entire Gates')) {
      return {
        done: true, code: EXIT.red, failing: checks.failing,
        message: `${merged} Entire Gates failed for ${head}. The PR owner must inspect the findings and open a follow-up PR from the updated base.`,
      };
    }
    if (checks.pending.includes('Entire Gates')) {
      return { done: false, message: `${merged} Waiting for Entire Gates on ${head}.` };
    }
    return { done: true, code: EXIT.merged, message: merged };
  }
  if (state === 'CLOSED') {
    return { done: true, code: EXIT.red, message: 'PR was closed without merging.' };
  }
  if (labels.has(policy.labels.hold)) {
    return { done: true, code: EXIT.human, message: `On hold (\`${policy.labels.hold}\`). Igor decides.` };
  }
  if (policy.labels.ownerReview && labels.has(policy.labels.ownerReview)) {
    return { done: true, code: EXIT.human, message: 'Igor requested review. The PR owner must track it and address feedback without bypassing review.' };
  }
  const mergeState = String(view.mergeStateStatus || '').toUpperCase();
  if (mergeState === 'DIRTY') {
    return { done: true, code: EXIT.conflict, message: 'Conflicts with main. Merge origin/main, resolve, commit, and run ship again.' };
  }
  if (checks.state === 'red') {
    return { done: true, code: EXIT.red, message: `Failing: ${checks.failing.join(', ')}. Fix, commit, and run ship again.`, failing: checks.failing };
  }
  const review = String(view.reviewDecision || '').toUpperCase();
  if (review === 'CHANGES_REQUESTED') {
    return { done: true, code: EXIT.red, message: 'Changes requested. The PR owner must address the feedback and run ship again.' };
  }
  // A fresh push can still carry labels from the previous head.
  if ((!mergeState || mergeState === 'UNKNOWN') && labels.has('needs-rebase')) {
    return { done: false, message: 'Waiting for GitHub to confirm mergeability after the latest push.' };
  }
  if (!(view.statusCheckRollup || []).length) {
    return { done: false, message: 'Waiting for checks to start.' };
  }
  if (checks.state === 'pending') {
    return { done: false, message: `Waiting on: ${checks.pending.join(', ')}` };
  }
  if (labels.has(policy.labels.needsFix)) {
    return { done: true, code: EXIT.red, message: 'Checks are green but the PR needs fixes. Inspect the review threads and gate comment, address the findings, and run ship again.' };
  }
  if (review === 'REVIEW_REQUIRED') {
    return { done: true, code: EXIT.human, message: 'GitHub requires approval. The PR owner must track the review and address feedback without bypassing approval.' };
  }
  if (labels.has(policy.labels.needsHuman)) {
    return { done: true, code: EXIT.human, message: 'The PR owner must check the ship-gate comment, address any remaining issues and follow through until merge or closure. Respect all required reviews.' };
  }
  return { done: false, message: 'Waiting for the ship gate to merge.' };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    if (a.startsWith('--agent-owner=')) {
      out['agent-owner'] = a.slice('--agent-owner='.length);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return out;
}

function normalizeAgentOwner(alias) {
  if (typeof alias !== 'string') return null;
  const owner = alias.trim().toLowerCase();
  if (owner === 'unclaimed' || owner.length > 32 || /^(?:sk-|xox[baprs]-)/.test(owner)) return null;
  return /^[a-z]{1,16}(?:-[a-z]{1,16})*(?:-?\d{1,2})?$/.test(owner) ? owner : null;
}

// Only publish an explicit short alias or a fixed host name. Never copy session IDs or local paths.
function agentOwner(args, env) {
  const alias = args['agent-owner'] ?? env.THUMBGATE_PR_OWNER;
  if (alias !== undefined) return normalizeAgentOwner(alias) ?? 'unclaimed';
  const hosts = [];
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX) hosts.push('codex');
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) hosts.push('claude-code');
  if (env.CURSOR_AGENT === '1') hosts.push('cursor');
  if (env.GEMINI_CLI === '1' || env.GEMINI_CLI === 'true') hosts.push('gemini');
  return hosts.length === 1 ? hosts[0] : 'unclaimed';
}

function withAgentOwner(body, args = {}, env = process.env) {
  if (/^Agent-Owner:[ \t]*\S/im.test(body)) return body;
  const line = `Agent-Owner: ${agentOwner(args, env)}`;
  if (/^Agent-Owner:[ \t]*$/im.test(body)) return body.replace(/^Agent-Owner:[ \t]*$/im, line);
  return body ? `${body.trimEnd()}\n\n${line}\n` : `${line}\n`;
}

function verificationReceipt(base, wrap = false) {
  try {
    const r = require('./pr-receipt');
    const text = r.receiptForBranch(base);
    return wrap ? r.wrapReceipt(text) : text;
  } catch { return '## Verification\n\nSee commit messages.'; }
}

// Preserve a declared owner, including across a handoff. Only an explicit alias can claim a reused PR.
function refreshedPrBody(body, receipt, args = {}, env = process.env) {
  const next = require('./pr-receipt').refreshReceipt(body, receipt) ?? body;
  const owner = normalizeAgentOwner(args['agent-owner'] ?? env.THUMBGATE_PR_OWNER);
  if (!owner) return next;
  const lines = next.split(/\r?\n/).filter(line => /^Agent-Owner:/i.test(line));
  if (!lines.length) return withAgentOwner(next, { 'agent-owner': owner });
  if (lines.length === 1 && /^Agent-Owner:[ \t]*(?:unclaimed)?[ \t]*$/i.test(lines[0])) {
    return next.replace(/^Agent-Owner:[^\r\n]*/im, 'Agent-Owner: ' + owner);
  }
  return next;
}

function refreshPrReceipt(number, base, args) {
  try {
    const body = JSON.parse(run('gh', ['pr', 'view', String(number), '--json', 'body']).out).body || '';
    const next = refreshedPrBody(body, verificationReceipt(base), args);
    if (next !== body) run('gh', ['pr', 'edit', String(number), '--body', next]);
  } catch {
    console.warn('[ship] Could not refresh the PR owner and verification receipt. Check the PR description.');
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ship(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const policy = loadPolicy();
  const log = (m) => console.log(`[ship] ${m}`);

  if (run('git', ['status', '--porcelain']).out) {
    log('Uncommitted changes. Commit them first (one topic per PR).');
    return EXIT.nothing;
  }
  run('git', ['fetch', 'origin', policy.base]);
  const base = `origin/${policy.base}`;
  const ahead = Number(run('git', ['rev-list', '--count', `${base}..HEAD`]).out);
  if (!ahead) {
    log(`Nothing to ship: HEAD has no commits beyond ${base}.`);
    return EXIT.nothing;
  }

  let branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).out;
  if (branch === policy.base || branch === 'HEAD') {
    const subject = run('git', ['log', '-1', '--format=%s']).out;
    const fromMain = branch === policy.base;
    branch = branchNameFor(subject);
    run('git', ['checkout', '-b', branch]);
    if (fromMain) run('git', ['branch', '-f', policy.base, base]);
    log(`Moved ${ahead} commit(s) to ${branch}.`);
  }

  const onRemote = run('git', ['ls-remote', '--exit-code', '--heads', 'origin', branch], { allowFail: true }).ok;
  const behind = Number(run('git', ['rev-list', '--count', `HEAD..${base}`]).out);
  if (behind) {
    // Rebase a new branch; merge into one already pushed so no force-push is needed.
    const step = onRemote ? ['merge', '--no-edit', base] : ['rebase', base];
    if (!run('git', step, { allowFail: true }).ok) {
      run('git', [onRemote ? 'merge' : 'rebase', '--abort'], { allowFail: true });
      log(`Conflict with ${base}. Resolve it by hand (git ${step.join(' ')}), commit, and run ship again.`);
      return EXIT.conflict;
    }
  }

  run('git', ['push', '-u', 'origin', branch]);

  let pr = JSON.parse(run('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,isDraft']).out || '[]')[0];
  if (!pr) {
    const title = args.title || run('git', ['log', '-1', '--format=%s']).out;
    const body = args['body-file']
      ? fs.readFileSync(args['body-file'], 'utf8')
      : `## What Changed\n\n${run('git', ['log', '--format=- %s', `${base}..HEAD`]).out}\n\n${verificationReceipt(base, true)}\n\nShipped with \`npm run ship\`; the ship gate runs the matching tests.\n`;
    const url = run('gh', ['pr', 'create', '--base', policy.base, '--head', branch, '--title', title, '--body', withAgentOwner(body, args)]).out.split('\n').pop();
    pr = { url, number: Number(url.split('/').pop()), isDraft: false };
    log(`Opened ${url}`);
  } else {
    if (pr.isDraft) run('gh', ['pr', 'ready', String(pr.number)]);
    // ship-gate clears needs-fix itself on synchronize. Removing it here would
    // fire an unlabeled event that cancels the gate run for the new commits.
    refreshPrReceipt(pr.number, base, args);
    log(`Updated ${pr.url}`);
  }

  if (args['no-wait']) return EXIT.merged;

  const timeoutMs = Number(args['timeout-min'] || 30) * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    sleep(20000);
    const view = JSON.parse(run('gh', ['pr', 'view', String(pr.number), '--json', 'state,url,headRefOid,mergeCommit,labels,statusCheckRollup,mergeStateStatus,reviewDecision']).out);
    const verdict = classifyPrState(view, policy);
    if (verdict.message !== last) { log(verdict.message); last = verdict.message; }
    if (verdict.done) {
      if (verdict.code === EXIT.merged) {
        run('git', ['fetch', 'origin', policy.base]);
        run('git', ['checkout', policy.base], { allowFail: true });
        run('git', ['merge', '--ff-only', base], { allowFail: true });
      } else if (verdict.failing) {
        const checks = run('gh', ['pr', 'checks', String(pr.number)], { allowFail: true });
        console.log(checks.out);
      }
      return verdict.code;
    }
  }
  log(`Timed out after ${timeoutMs / 60000} min waiting on ${pr.url}. ${last}`);
  return EXIT.timeout;
}

if (require.main === module) {
  try {
    process.exit(ship());
  } catch (err) {
    console.error(`[ship] ${err.message}`);
    process.exit(1);
  }
}

module.exports = { EXIT, branchNameFor, classifyPrState, ghEnv, normalizeAgentOwner, parseArgs, refreshedPrBody, slugify, withAgentOwner };
