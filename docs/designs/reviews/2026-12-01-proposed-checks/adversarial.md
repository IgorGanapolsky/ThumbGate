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
