---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-warm-gate-daemon.md
doc_sha256: 61a94d80970b39d601886c7bfd08d432b965228cc70de95b49f617d3fa5d9fb0
reviewer_run: subagent:a2c5e3441a65480a0
verdict: GO
blockers: 0
---

# Adversarial design review (Goldfish)

Persona `vendor/elephant-goldfish-model/agents/design_critic.md`, standard `resources/document_standards/feature-spec-standard.md`. Each round is a new subagent of type `egm-design`, given the doc, the persona, the standard and the linked code, and told to disregard injected project instructions. The front matter records round 2.

## Round 2: GO (0 Blockers, 5 Majors, 6 Nits) on revision 2 (doc_sha256 61a94d80…)

A new subagent of type `egm-design`, given the doc, persona, standard, the round 1 report and the linked code. On prior findings it judged: B1 resolved for the default run dir, partly for a custom one; M1 partly; M2 partly (the `clearLocalProjectCache` fix is real); M3 mostly; M4 not really; M5 partly; M6 resolved; M7 resolved in wording. It found no realistic path to a looser allow/deny verdict on the default configuration, and checked as sound: same-uid trust under the default run dir, fail-open parity of the error path with the cold path, context-key coverage of the state-dir inputs, `PROVEN_LESSON_GATE_IDS` stricter-only, gate configs re-read per call, non-object replies falling back cold, and the bench/diff served-count assertions.

All five Majors concern the daemon. Because the repository's 1,000-line PR cap also forced a split, the daemon moves to part 2 and these Majors are recorded in revision 3 under "Accepted trade-offs: open for part 2"; part 2 must fix them and pass a fresh round before merging. Part 1 ships no daemon and changes no hook path.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Major | Trust check does not cover parent directories; a run dir under a shared non-sticky parent can be swapped between check and connect. | Deferred to part 2 (daemon not in part 1); ancestor walk planned, recorded in revision 3. |
| 2 | Major | 4.5 s is not above the engine's slowest synchronous waits (gh 5 s, cloud CLI 8 s, Sonar 5+10 s, un-timed git); bursts can double-evaluate; cancellation rarely fires. | Deferred to part 2; recorded with the planned fix. |
| 3 | Major | A CPU-bound daemon never exits; the cap counts socket files, not live daemons. | Deferred to part 2; recorded with the planned fix. |
| 4 | Major | Module-state audit misses `cachedSonarInstalled`, out-of-package `readOnlyToolCache`, `project-scope` `CWD_CACHE` and two notice flags. | Deferred to part 2; in part 1 the warm path is used only by the diff harness. Recorded. |
| 5 | Major | Tests do not interleave different cwd or unkeyed env, and do not cover cancellation. | Deferred to part 2's test file. Recorded. |
| N1-N6 | Nit | Freshness throttle and load/record order; inode-only comparison; silent run-dir refusal; failed chdir; leftover async callbacks; low-value freshness test. | Folded into part 2. Recorded. |

## Round 1: NO-GO (1 Blocker, 7 Majors, 8 Nits) on revision 1 (doc_sha256 c065f302…)

Reviewer's summary: on the corpus the cold-vs-warm parity looks sound; outside it there are concrete ways the warm path can differ, and the client trusts whatever listens on the socket.

| # | Severity | Finding | Resolution (revision 2 and code) |
| --- | --- | --- | --- |
| B1 | Blocker | The client trusts whatever listens at the socket path; only the daemon checks the run dir's owner. With `THUMBGATE_RUN_DIR` under a shared parent, another user can pre-create the dir or a symlink, listen on the predictable name, forge allow verdicts, collect the hook's full env, and make `stopDaemon` signal a chosen pid. | Fixed. `gate-daemon-client.js`: `runDirTrusted`/`socketTrusted` `lstat` the run dir (real dir, own uid, no group/other bits) and the socket (socket, own uid) before every connect and before `stopDaemon` signals a pid; on failure answer cold and start nothing. `gate-daemon.js` `prepareRunDir` uses `lstat` and refuses symlinks. Tests: open (0755) and symlinked run dirs. Threat model now in Risks and Mitigations; env filtering not adopted because the socket is now verified same-uid and same-uid processes are a non-goal. |
| M1 | Major | Post-send timeout causes double evaluation; queued abandoned requests still run; a wedged daemon is never recycled (3 s timeout equals the engine's metric timeout). | Fixed: timeout 4.5 s; on post-send timeout the client removes the socket name (inode-checked) so the next call starts a fresh daemon; the daemon drops queued requests whose connection closed (`isCancelled`). Residual double effects for an in-flight evaluation recorded under Accepted trade-offs. Test: never-replying socket. |
| M2 | Major | Module state not fully audited; `resolveLocalProject`'s in-memory cache ignores global git config and `GIT_CONFIG_*`, so a project-scoped gate can be skipped (looser). Also `readOnlyToolCache`, `AGENT_IDENTITY_WARNED`. | Fixed: Module state section audits each; `clearLocalProjectCache()` (new export in `scripts/project-identity.js`) runs before every warm request; `readOnlyToolCache` covered by the freshness check; `AGENT_IDENTITY_WARNED` recorded as audit-only. |
| M3 | Major | codeStamp covers 7 files; the idle timer resets on every request, so an old daemon can serve stale logic all session. | Fixed: the daemon stats every file in `require.cache` plus `config/*.json` and `config/gates/*.json` (at most once a second) and exits on any change, answering `stale code`. Test: changed loaded module detected. Doc wording corrected. |
| M4 | Major | Daemon count and memory unbounded (cwd and `THUMBGATE_*` in the key). | Fixed: RSS measured (~68 MB); at most 8 daemon sockets per run dir; keying trade-off recorded. |
| M5 | Major | Parity evidence misses interleaved contexts, concurrency, timeouts, foreign sockets, out-of-stamp changes; no shadow comparison. | Fixed in part: tests for concurrency (6 parallel), foreign/symlinked dirs, stuck socket, changed module; other-HOME refusal already tested. Shadow mode needs a side-effect-free engine flag: recorded as follow-up before the default flip. |
| M6 | Major | No Risks and Mitigations / threat model. | Fixed: Risks and Mitigations table with mitigation and test per risk; kill switch and diagnosis listed. |
| M7 | Major | "Byte-identical" overstated against known differences. | Fixed: goal restated (byte-identical on the corpus after sandbox-root placeholders; outside it, known differences stricter or audit-only, listed). |
| N1 | Nit | TMPDIR/TMP/TEMP not in the context key. | Fixed. |
| N2 | Nit | Daemon stderr discarded. | Fixed: appended to `<runDir>/daemon.log` (0600). |
| N3 | Nit | Daemon unlinks the socket name without checking it still owns it. | Fixed: inode recorded at listen and compared before unlink. |
| N4 | Nit | Bench can report cold fallbacks as daemon numbers. | Fixed: bench fails unless the daemon started and served every measured call. |
| N5 | Nit | Inconsistent warm-logic numbers in comments. | Fixed: about 9 ms everywhere. |
| N6 | Nit | "Its own sandbox" per call is wrong. | Fixed: one sandbox per side. |
| N7 | Nit | Alternatives missing: non-Node client, socket activation. | Fixed: added as alternatives 4 and 5. |
| N8 | Nit | Daemon spawned before the cold answer. | Fixed: spawned after printing. |
