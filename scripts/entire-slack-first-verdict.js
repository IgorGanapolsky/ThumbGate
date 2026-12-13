#!/usr/bin/env node
'use strict';

// Decides whether one finished "Entire Gates" check run should post to Slack #entire.
//
// Entire opens several check runs with the same external_id for one commit (PR #6225 had three
// within two seconds), and the "Entire to Slack" workflow used to post every one. Only the
// earliest completed run per commit and verdict posts now; later copies with the same verdict
// are dropped. A different verdict on the same commit (failure, then success) still posts.
//
// Usage: gh api "repos/OWNER/REPO/commits/SHA/check-runs?per_page=100" | \
//          CHECK_ID=123 CHECK_NAME="Entire Gates" CONCLUSION=success node scripts/entire-slack-first-verdict.js
// Prints "post" or "skip".

function shouldPost({ checkRuns, id, name, conclusion }) {
  const self = Number(id);
  if (!Number.isFinite(self) || self <= 0) return true; // cannot tell: post rather than lose a verdict
  const earlier = (Array.isArray(checkRuns) ? checkRuns : []).some((run) => (
    run && run.name === name
    && run.status === 'completed'
    && run.conclusion === conclusion
    && Number(run.id) < self
  ));
  return !earlier;
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    let checkRuns = [];
    try { checkRuns = JSON.parse(raw).check_runs || []; } catch { /* unreadable list: fall through and post */ }
    const { CHECK_ID, CHECK_NAME, CONCLUSION } = process.env;
    process.stdout.write(shouldPost({ checkRuns, id: CHECK_ID, name: CHECK_NAME, conclusion: CONCLUSION }) ? 'post' : 'skip');
  });
}

if (require.main === module) main();

module.exports = { shouldPost };
