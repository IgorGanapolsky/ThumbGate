---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-warm-gate-daemon.md
doc_sha256: 6d272e1eb67dc73682f1f610e4198b710f909d5a8574517f2b16f7f86111094f
reviewer_run: subagent:a594b786d1d12c26e
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish), revision 4

## Summary

**What this proposes.** Today every Claude Code PreToolUse hook starts a new Node process to run `thumbgate gate-check`. About 94% of the ~141 ms p50 goes to process start-up, not to gate logic. The design keeps the gate engine loaded in a warm process, so the cost of reloading on every call goes away. A cold-vs-warm verdict diff harness proves the warm path gives byte-identical verdicts on a 39-call corpus. The faster path is an opt-in, per-context Unix-socket daemon that falls back to the cold path on any failure. A bench measures the gain.

The work ships in three PRs. Part 1 (merged) added the harness, the warm evaluator and the bench. Part 2a (this change) changes only the warm evaluator:
- per-request cache resets, through three new reset exports in `gates-engine`, `secret-scanner` and `project-scope`
- a mechanical audit test that finds module-level mutable state and requires each item to be classified
- a `setImmediate` yield before the cancellation check
- refusal of a request whose cwd cannot be entered

Part 2a changes no hook path. Part 2b adds the daemon, the client, the `bin/cli.js` fast path, the trust checks, the stuck-daemon kill, the daemon count cap, the `--against=daemon` mode and the bench's daemon row.

**How it is verified.** For 2a: 7 tests across `tests/gate-verdict-diff.test.js` and `tests/gate-warm-state.test.js`, a 39/39 corpus diff, and the existing suites for the touched modules. For 2b: daemon tests and `--against=daemon` at 39/39.

**How the existing system works, per this document.** `gate-check` prints one JSON verdict line. Lesson checks can become "proven" gates, and their ids are kept in module-level sets. `gates-engine.js` fixes its state directory once, when the module loads. Bookkeeping (timing, auto-update) runs after the verdict and does not feed it.

**Checks against the code.** I could paraphrase every section. I compared the 2a claims with the code:
- `scripts/gate-check-warm.js` has `PROCESS_CACHE_RESETS` with 4 modules, resets after the env and cwd swap, the `setImmediate` yield, and an `enterCwd` that throws.
- The three reset exports exist and clear what the doc says.
- `package.json`'s `test:gate-verdict-diff` includes the new test.
- The test count is 5 + 2 = 7.

They match, apart from the findings below. None of them blocks understanding.

## Findings

**Minor 1: the "reset per request" count is wrong.** Section: Module state, first bullet.
- The doc says "5 entries in 4 modules", but it names six: `localProjectCache`, `CWD_CACHE`, `diskCache`, `diskCacheLoaded`, `cachedSonarInstalled` and `readOnlyToolCache`.
- `MODULE_STATE` in `tests/gate-warm-state.test.js` also marks 6 entries "reset per request".
- The "Never in the verdict" count is 17. By the classes the test assigns it is 16, so the class counts add to 32 only by accident.
- A reader who checks the arithmetic loses trust in the "32 entries" claim.
- Fix: change the first class to "6 entries in 4 modules" and the last to 16, or re-derive every count from `MODULE_STATE`.

**Minor 2: one class in the test is missing from the doc.** Section: Module state, "Never in the verdict" bullet.
- The test has a "diagnostic, never in the verdict" entry (`vector-store.js:_lastEmbeddingProfile`) that none of the doc's listed sub-kinds covers.
- Fix: add "a diagnostic value (`_lastEmbeddingProfile`)" to that bullet.

**Minor 3: in 2a, the "Only from watched files" class relies on a mechanism that ships in 2b.** Section: Module state, third bullet, and Accepted trade-offs.
- The bullet justifies `PROVEN_LESSON_GATE_IDS` and `HARD_DENY_GATE_KEYS` by "the daemon's freshness check".
- In 2a there is no daemon, and the warm worker in the diff harness has no freshness check.
- A reader cannot tell whether 2a's warm path is safe for this class. The "stricter, never looser" argument does cover it, but only in Accepted trade-offs.
- Fix: add one sentence to the bullet. In 2a the warm evaluator is used only by the harness, and growth is stricter anyway; the freshness check arrives with the daemon in 2b.

**Minor 4: the audit is described more broadly than it works.** Section: Module state, first paragraph.
- The doc says the audit catches "module-level `const` Maps, Sets, objects and arrays that the file mutates".
- The regex in the test only matches declarations at column 0. For `const`, it only matches `new Map/Set/WeakMap` and empty `{}`/`[]` literals.
- A `const X = { a: 1 }` that is mutated later, or a module-level variable declared with indentation, is not caught.
- Fix: describe what the scan actually matches, so readers know its limits, or list those limits as an accepted gap.

**Nit 1: the yield is conditional in the code but unconditional in the doc.** Section: Warm evaluation.
- The doc says a request "first yields once (`setImmediate`)" when it reaches the front of the queue.
- In the code, the yield and the check run only when an `isCancelled` callback is passed. The harness passes none.
- Fix: write "if an `isCancelled` callback is supplied, it first yields once…".

**Nit 2: the Overview leaves out project-identity.** Section: Overview.
- The Overview names three modules that gain a reset export. `PROCESS_CACHE_RESETS` has four; `project-identity`'s `clearLocalProjectCache` came in part 1.
- Fix: add "(a fourth, `project-identity`, was added in part 1)".

**Nit 3: some project terms are used without a definition.**
- "Sonar check" and "Sonar scan": which tool is this, and when does the engine call it?
- "the metric-gate race" (Reply timeout).
- "shadow-agent audit event" (Accepted trade-offs).
- "proof-scorecard": named, but its role is not explained.
- Fix: add a few words of definition inline for each.

**Nit 4: the Goals do not say which goal each part satisfies.** Section: Goals.
- The Goals are written for the finished feature, and most of them, such as the daemon latency and fallback, only apply after 2b.
- Fix: mark each goal 2a or 2b. For 2a only, the warm path parity goal and the unchanged default behaviour apply.

**Nit 5: the status line is hard to follow.** Section: Status line.
- "adversarial round 2's five Majors and six Nits" only makes sense after reading Accepted trade-offs.
- Fix: add a short forward link ("listed under Accepted trade-offs").
