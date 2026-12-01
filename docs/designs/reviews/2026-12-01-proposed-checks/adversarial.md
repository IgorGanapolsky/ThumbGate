---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-proposed-checks.md
doc_sha256: b8bb3d4452956c6bf3e96f935a67a7dfd1019c9d9b22a8ced998b16e765f2e14
reviewer_run: a96e00641d1611537
verdict: NO-GO
blockers: 3
---

# Adversarial review, round 1 (draft 1)

The reviewer's findings, condensed, followed by how draft 2 resolves each one.

## Blockers

- **B1.** A tail warning returned from `evaluateGates` hides other warnings:
  - The security-scan warning becomes an unrendered `securityWarnings` attachment.
  - Hard-floor advisories are appended after the tail message and cut off by `clipWarning` at 300 characters.
  - The `[GATE:]` id changes to the proposed id.
  - *Resolved:* no result from `evaluateGates`. `withProposedNotes` appends a note to the final hook output. It leaves deny and prompt outputs untouched, and the note goes after the clip.
- **B2.** The tail has no total time budget, the 20-check cap is applied only at proposal time, and the tail runs before the lesson-context and financial denies.
  - *Resolved:* the note runs after the output is final, under a 100 ms total budget. It reads the first 20 active records, from a file of at most 64 KB, and re-validates each one on load.
- **B3.** `THUMBGATE_TRANSCRIPTS_DIR` or `THUMBGATE_AGGREGATE_ROOTS` with a fake corpus activates any check. Zero matches also activate.
  - *Resolved:* the run refuses when a corpus override is set or `HOME` differs from the real home directory. It requires at least 1 match. The "can't skip" goal is narrowed, and forged files are listed under Risks with a bounded impact.

## Majors

- **M1.** Decisions change: a security-scan-only call now runs the lesson and financial checks.
  - *Resolved:* by the B1 move. The output is unchanged except for appended text.
- **M2.** Notes are a persistent prompt-injection channel.
  - *Resolved:* the message charset is restricted, with no URLs or shell metacharacters. Each note is labelled as agent-proposed and unreviewed. Activation is announced at session start.
- **M3.** A proposed id can collide with a code-defined gate id.
  - *Resolved:* every id must start with `proposed-`.
- **M4.** The tail ignores `configPath`, the sandbox and the evals.
  - *Resolved:* notes exist only in the `run` and `runAsync` wrappers, and are skipped under `THUMBGATE_SANDBOX_EVAL=1`.
- **M5.** The backtest denominator, the global corpus and denied calls were wrong.
  - *Resolved:* the noise rate is defined over the store-scoped corpus, excluding denied calls. A minimum of 1 match is required. It is stated as a noise bar.
- **M6.** The function name was wrong, and activation happened in propose mode.
  - *Resolved:* the function is `runSelfImprovement`. Draft 2 explains why activation runs in every mode.

## Nits

- **N1.** Fixed: the CUJ 2 example is now `npx\s+jest\b`.
- **N2.** Fixed: the double `[GATE:]` tag is gone, and the note has its own format.
- **N3.** Fixed: `?` is allowed on a group with no quantifier inside, and `{n,m}` with `m > 16` counts as unbounded.
- **N4.** Fixed: hook timeouts are recorded in the audit trail and reject the check.
- **N5.** Fixed: a lock file plus re-read-and-merge keeps concurrent proposals.
- **N6.** Fixed: the hook store is added to the run's stores. The protection gap for custom paths is listed under Risks.
- **N7.** Fixed: a note adds a `log` audit row, and the decision row is unchanged.
- **N8.** Fixed: `evaluateGatesAsync` never returns a note.

VERDICT: NO-GO. BLOCKERS: 3.

---

# Adversarial review, round 2 (draft 2, sha256 15851bed28a0be6ef32c97a825f9daaf0d3b4cc60b8ae238c5bc16da1de5862c, reviewer run a084280b7e25b252c)

VERDICT: NO-GO. BLOCKERS: 2. The findings, condensed, with how draft 3 resolves each. Draft 3 narrows the design: no free-text message and no agent-written regex.

## Blockers

- **B1.** A forged record's message and id reached `additionalContext` unchecked. Extra `[GATE:x] WARNING` lines could exhaust the warn budget (8 per session) and flip the MCP `gate_check` verdict. Self-protect misses `cd .thumbgate && cat > proposed-checks.json`.
  - *Resolved:* there is no message. The hook rebuilds the note from a fixed sentence plus an id it re-checks against `ID_RE` (no `[`, no newline). Notes are appended after `applyWarnBudget`, and only in `gate-check`, not in `runAsync`, so the MCP, Pax and SDK paths are unchanged. The `cd` route is listed under Risks, with its bounded impact.
- **B2.** The hook ran sample regexes without a time limit. `x{0,16}`×6 backtracks exponentially. A FIFO store blocks the read. A fractional `vm` timeout throws and blames innocent checks.
  - *Resolved:* patterns are built only from literal words joined by `\s+`, so there is no catastrophic backtracking (measured 0.07 ms on a 4,000-character adversarial input) and no `vm` timeout is needed. The store is opened with `O_NOFOLLOW | O_NONBLOCK` and must be a regular file of at most 32 KB.

## Majors

- **M1.** Injection through the message charset, with no person-visible announcement.
  - *Resolved:* there is no message. Announcements go through the SessionStart `systemMessage`, which the person sees.
- **M2.** On-demand activations were never announced, and the announcement could name another store's checks.
  - *Resolved:* a per-store events file plus a per-store announce mark.
- **M3.** The evidence was self-made: the proposal command and the proposing session counted.
  - *Resolved:* the corpus drops `thumbgate propose-check`/`checks` calls and keeps only `tool === 'Bash'`. Matches must come from 2 or more sessions other than `proposedSession`.
- **M4.** There was no total noise cap.
  - *Resolved:* a union noise cap under 2% per store, and at most 5 live checks.
- **M5.** The caller list was wrong (MCP, Pax and SDK see `runAsync`).
  - *Resolved:* notes live only at the end of `evaluateGateCheck`, and the caller list is corrected.
- **M6.** The stale-lock timeout was shorter than a run.
  - *Resolved:* the run step is capped at 120 s, the lock is stale after 10 minutes and refreshed per store, and `propose` fails with `busy` after retries.
- **M7.** The store could grow past 64 KB, and examples copied raw commands.
  - *Resolved:* retired ids are kept as an id-only list, `propose` refuses past 32 KB, and the backtest stores counts only (no examples).

## Nits

- **N1.** Fixed: the HOME check is skipped when HOME is unset, and compares realpaths.
- **N2.** Fixed: the registry route is listed under Risks. Thumbs-downs no longer affect the noise rate.
- **N3.** Fixed: the order of steps in `gate-check` is stated.
- **N4.** Moot: there are no quantifier rules anymore.
- **N5.** Fixed: `block` and `continue: false` are skipped.
- **N6.** Moot: there are no timeout rows anymore.
- **N7.** Fixed: no `vm` context and no audit rows.
- **N8.** Fixed: the tail-only read is listed under Accepted trade-offs.

---

# Adversarial review, round 3 (draft 3, sha256 d30516141e2fa390104bdf3aea2d2454fdc28d26d7d8f1103f0ff1758bd849be, reviewer run ab965913459f0f20f)

VERDICT: NO-GO. BLOCKERS: 2. These findings are open. Per the design-review skill, a third NO-GO is escalated to the coordinator instead of looping.

## Blockers

- **B1.** `proposedSession` comes from `CLAUDE_SESSION_ID`, which the CLI never sets for itself. The real variable is `CLAUDE_CODE_SESSION_ID`, and either one can be forged. So the proposing session's own runs count as "other" sessions.
  - *Proposed fix:* find the proposing sessions in the corpus by their `thumbgate propose-check --id=<id>` call, exclude them, and refuse to activate when that call isn't found.
- **B2.** An announcement is marked as seen once printed, so a headless `claude -p` session start uses it up. The mark file in `~/.thumbgate/cache` isn't protected.
  - *Proposed fix:* repeat each event at every session start for 7 days and in the status line, keep the mark in the store under a protected name, and only advance it on interactive startup.

## Majors

- **M1.** For `~/.thumbgate/projects/<name>` stores, the backtest scope is wider than the calls that get notes, which dilutes the noise rate.
- **M2.** `getAutoGatesPath()` reads `process.cwd()`, not `input.cwd`, and the hook-cost line understates the cost.
- **M3.** Unsetting `HOME` and setting `USERPROFILE` gets past the override refusal.
  - *Proposed fix:* build the corpus environment from `os.userInfo().homedir` only.
- **M4.** `touch` keeps the lock fresh forever, so withdraw fails and the run is blocked.
  - *Proposed fix:* write the pid into the lock; withdraw merges after its retries.
- **M5.** The id is still free text the agent chooses. List it in Risks and allow at most 4 segments.
- **M6.** An exception in `withProposedNotes` outside `notesFor` replaces the hook output.
  - *Proposed fix:* wrap the whole function.
- **M7.** Event rows aren't re-validated before they are announced.

## Nits

- N1: the caller list.
- N2: SessionStart output when there are no reminders.
- N3: the `inject` route through scripts.
- N4: Windows open flags.
- N5: the stale-lock race.
- N6: the `DENIED_RESULT` bias.
- N7: the pattern-safety claim is stronger than stated (it holds).
- N8: the CUJ 4 wording.

---

# Adversarial review, round 4 (draft 4, sha256 0e707f873316dd3885b626de3fffcaef4be85c2488cbc2645275ed14804d3586, reviewer run a791cc0ac43054c2a)

VERDICT: NO-GO. BLOCKERS: 1. The design is **parked** by the coordinator's rule: a NO-GO on draft 4 parks it with no further escalation.

## What holds

- Claim 1: the note never changes a decision, gate id, text or the warning budget.
- Claim 2: matching can't stall the hook, and the store read can't block.
- Round 3's announcement, lock, exception, re-validation and id-length fixes.

## Blocker

**B1.** `storeFor` reads the caller's environment. `resolveProjectDir` prefers `THUMBGATE_PROJECT_DIR`, `CLAUDE_PROJECT_DIR` and `INIT_CWD` over `options.cwd`, and `THUMBGATE_FEEDBACK_DIR` and the fallback/legacy dirs come before everything.

- **In default use:** the background run inherits `CLAUDE_PROJECT_DIR`, so every call on the machine maps to the current project's store.
- **As a bypass:** `THUMBGATE_PROJECT_DIR=$PWD npx thumbgate improve` chooses the corpus.
- **Other mismatches:**
  - cwd-only resolution doesn't find the git root;
  - `listStores` returns realpaths but `storeFor` doesn't.
- **Fix:** add one environment-independent `scopeFor(cwd)` (git root, realpath, `HOME` from the user record), and use it in the hook, the run and SessionStart.

## Majors

- **M1.** Announcements expire after 7 days, unseen if the person opens no interactive session in that project.
- **M2.** Withdrawals of dummy checks can push a real activation out of the 5-line view.
- **M3.** Active checks die once the proposing session's transcript ages past 30 days.
  - *Fix:* store the proposer session ids on the first activation.
- **M4.** The proposing-session regex misses quoted ids and `thumbgate@latest`, and a decoy `echo` can be taken for the proposer.
- **M5.** The noise denominator can be padded with no-op calls.
  - *Fix:* use a per-session rate, or count each distinct command once per session.
- **M6.** Stores outside `listStores` discovery are never evaluated.
  - *Fix:* register the store on `propose`.

## Nits

- N1: a racing run can lose a withdraw.
- N2: `retiredIds` grows without limit.
- N3: the `deactivated` line has the wrong reason.
- N4: no Bash protection test.
- N5: the `CLAUDE_CONFIG_DIR` trade-off.
- N6: the latency figure isn't measured.
- N7: case sensitivity isn't stated.
