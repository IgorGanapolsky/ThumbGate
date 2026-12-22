---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-kiro-hooks.md
doc_sha256: 1c979395bfd317282e3e424ee80bdc53c543f0de7e4f861d1d15ab297462f55b
reviewer_run: a3e43be2e73364910
verdict: GO
blockers: 0
---

The reviewer's final message, copied as delivered. It read the doc at the hash above (revision 1c97939). After it reported, code and README were changed to match claims it flagged (a release phrase prints nothing, invalid-JSON and missing-tool-name blocks are counted, a quote before `rm` no longer bypasses self-protect, the README tells people to confirm with `thumbgate compass`); the doc text was not edited.

# Implementation readiness review: Kiro hooks design doc

Target: `/home/user/ThumbGate/docs/designs/2026-12-22-kiro-hooks.md`. I read the persona, the standard, the doc, `scripts/kiro-hook-gate.js`, `scripts/pax-hook-gate.js`, the `kiro-*` cases and `init`/`setupKiro` in `bin/cli.js`, `tests/kiro-hooks.test.js`, `scripts/kiro-thumbs-loop.js`, `scripts/uninstall.js`, `src/pipeline-compass.js`, `adapters/kiro/README.md`, and the hold code in `scripts/send-gate.js` and `bin/cli.js` (`applyThumbHold`, `hookAutoCapture`). I did not run anything.

## Blockers
None.

## Major

1. **The doc and the code disagree on what a release phrase prints.**
   - Doc (line 36): a hold-release phrase "is forwarded too ... it prints nothing."
   - Code (`kiro-hook-gate.js:179`): `stdout: child.status===0 && child.stdout ? String(child.stdout) : ''`. When a hold is released, `hook-auto-capture` prints "ThumbGate: N hold(s) released by the person." (`cli.js:4195-4201`), so the hook prints that line and is not silent. Anything else the child prints (prompt-guard JSON, approval messages) is also passed through unbounded.
   - Fix: pick one behaviour and state it in the doc.

2. **The set of forwarded "release phrases" is wider than the doc says.**
   - Doc: "go ahead", "continue".
   - `isReleasePrompt` (`send-gate.js:575-582`) also matches proceed, carry on, resume, unblock, release, "you can ...", and any prompt starting with "fix" or "repair" (including "please fix ...").
   - So every prompt like "fix the login bug" spawns a child process in Kiro and releases holds. The doc does not say this.

3. **Holds in Kiro are weaker than the doc implies.**
   - Doc: a placed hold "is enforced by the same `runAsync` call."
   - The hold gate warns by default (`cli.js:4166`: "Since 4 Dec 2026 the hold warns unless THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold or strict mode").
   - In `kiro-gate` a warning is exit 0 with text on stdout. The doc cites stdout-to-context only for Prompt Submit (line 42), so a PreToolUse warning may never reach the agent.
   - On a thumbs down, the child's hold message is discarded (`kiro-hook-gate.js:180-188` checks only the exit status), so the agent is not told a hold exists.
   - With no Kiro transcript, `placeHold` falls back to the latest action in the window, which is per session only when a session id arrives.
   - The doc should say that a hold in Kiro is advisory by default and say what it relies on.

4. **The typed-override path that block messages advertise does not work in Kiro.**
   - Engine block messages tell the agent about `override <id> for 1h` and "go ahead" (`send-gate.js:446`; CLAUDE.md "When ThumbGate Blocks You").
   - `kiro-capture` forwards only thumbs and release-style prompts (`kiro-hook-gate.js:176`). A typed `override <id> ...` or `break glass: ...` is dropped, and the doc is silent on it.
   - Goal 1 promises that Kiro "shows the reason," but the reason's remedy can fail for non-catastrophic denies, such as learned `auto-*` gates.
   - Fix: document that these phrases are unsupported in Kiro, or forward them.

5. **`kiro-capture` reads stdin even when `USER_PROMPT` is set, and the doc does not say so.**
   - Code (`cli.js:5675`): `if (!promptText || !kiroSession) readFileSync(0)`. `KIRO_SESSION_ID` is probably unset in the common case, so the hook blocks on stdin on every prompt.
   - If Kiro leaves stdin open instead of closing it, each prompt stalls until the 20 s timeout.
   - Doc line 36 says stdin is only a "fallback" for the prompt. Nothing documents the hang risk or a TTY/EOF guard.
   - A crash in `runKiroCapture` also exits 1 on a hook whose non-zero behaviour is undocumented.

6. **The doc says some failures are "counted as a block," but the code does not count them.**
   - Doc (line 34): "Bad or empty JSON, a payload with no `tool_name`, or an engine error fails closed (exit 2) and is counted as a block."
   - Code: the invalid-JSON and no-`tool_name` returns (`kiro-hook-gate.js:125,128`) never call `recordHostEvent`. Only self-protect denials and engine errors are recorded (lines 133, 148).
   - Risks line 93 says "including self-protect and engine-error blocks," which contradicts the Plan. An implementer cannot tell which is the spec.

7. **The README and `init` mitigations the doc relies on do not exist.**
   - Doc lines 77-78: "the README tells people to check `thumbgate compass`" and "`init` and the README say to confirm with `thumbgate compass`."
   - `cli.js:1032` prints only "Restart Kiro to load them. Needs `thumbgate` on PATH." `adapters/kiro/README.md` never mentions compass.
   - README line 27 states as fact that "a Kiro that cannot find it skips them." The doc says that behaviour was not verified.
   - These are the stated reasons for accepting both the unverified Kiro contract and the missing-binary risk, so the acceptance rests on controls that are absent.
   - The adversarial review's M3 recommendation (have `init` say "unverified until compass shows a Kiro gate check") is therefore not implemented.

8. **The Detailed Plan does not cover several files listed under Files.**
   - Steps 1-5 omit these files:
     - `scripts/uninstall.js`
     - `package.json` (files list and test script)
     - the three boundary and ratchet tests ("file-count and size ceilings," with no numbers)
     - `adapters/kiro/README.md`
     - `.changeset/...`
     - `docs/CLI-REFERENCE.md`
   - Step 3 ("add `kiro` to the report and one output line") does not give the compass line text. The test expects exactly `Kiro: 1 thumbs captured, 1 gate checks, 0 blocked`, and `pipeline-compass.js:96` prints when `captures || gateChecks` is non-zero.
   - The doc does not give the 20-lesson cap or the ordering. The code uses `limit = 20`, applied by `searchLessons` before the split into negative and positive. `searchLessons` defaults to 10 and does not split by sign, so the "Do not repeat" section can be crowded out.
   - The steering line fallback to `r.title` (`kiro-hook-gate.js:205`) is not in the doc's "fields only" list. The flat-record `summary` is `r.context || r.title`.
   - The Plan's step 4 test list omits cases the doc promises:
     - a crash exits 2 through the CLI path
     - a warning goes to stdout with exit 0
     - uninstall removes the hook and steering files
     - `--home`
     - self-protect bypasses
   - These are decisions the standard says the doc must settle, not leave to the implementer.

9. **The self-protect claim overstates what is denied.**
   - Plan: a shell command that names `.kiro` and mutates files "is denied."
   - Accepted trade-offs (line 79) say only a command that "does not name `.kiro` literally (a variable, a glob)" passes.
   - By tracing `SHELL_MUTATION_RE` (`kiro-hook-gate.js:95`), `bash -c 'rm -rf .kiro/hooks'` is not denied. It names `.kiro` literally, but the command word follows a quote and the regex needs whitespace or `;|&(` before it. The same applies to `sh -c "..."`.
   - The adversarial review's M4 reported this exact bypass. The doc's correction names only the engine's `thumbgate.json` backstop and does not record the quote bypass.
   - `.kiro/agents` is also not listed among the unprotected files.

## Adversarial review: Blocker/Major status
The adversarial review had no Blocker, and M1 to M6 were all Major (verdict GO).

- **M1 (headline goal vs mapper coverage):** Resolved. Goal 1 now reads "mapped Kiro tool." Unmapped tools and payload shapes are recorded under Accepted trade-offs (lines 76 and 83) with a reason (no real payload fixtures). The Write branch now reads `new_str`, and a test covers it. Two gaps remain: `use_aws` is not named, and no tests cover `operations[]` shapes.
- **M2 (fail-closed, exit codes):** Partly resolved.
  - Resolved: crash wrapping (Plan, `cli.js:5657-5668`), the missing binary (line 77), and the exit-1 vs exit-2 wording.
  - Not resolved: no internal watchdog and no `sh -c 'command -v thumbgate ...'` wrapper, and no reason for rejecting either. The 20 s timeout fail-open appears only in Risks (line 89), not under Accepted trade-offs with a reason.
- **M3 (unverified Kiro contract):** Accepted with a reason (lines 78 and 85: no live Kiro was reachable). The mitigation the doc cites is absent (see Major 7).
- **M4 (self-protect bypass):** Partly resolved. The doc added the best-effort wording and the engine backstop. The quote bypass is not recorded (Major 9), and the suggested pattern change to `self-protect-hooks-disable` has neither been adopted nor rejected with a reason.
- **M5 (steering as a leak and injection channel):** Partly resolved.
  - Recorded: the 200-character cap, `failedCommand` not copied, `--home` unscoped, unprotected steering file, and "treat as data."
  - Not resolved: no statement about secret scrubbing, and the gitignore entry is left to the person with no reason given. The doc says the steering file's lesson text comes "from captured last commands" (line 91) yet says the command is not copied (line 80). It does not reconcile the two.
- **M6 (capture is not "exactly as in Claude Code"):** Recorded as a known limit (line 81), but the suggested skip-attachment-without-session-id is not adopted and has no reason. Goal 2 still says "exactly as in Claude Code." The bare-thumbs-down dependence on the model calling `capture_feedback` contradicts Alternative 3's rejection rationale and is not addressed.

## Nit
- **Tool-name lists in the doc differ from the code regexes.** The code also accepts `edit_file`, `read_code`, `execute_?bash`, `run_?command`, `create_?file` and `fs_?write`.
- **Doc line 83 understates the Write mapper.** The Write branch also reads `new_str|new_string|newStr`, and the doc lists `content|file_text|text` only.
- **The steering text and comment in `cli.js` are stale.** `KIRO_STEERING` (`cli.js:974`) says "ThumbGate in Kiro is advisory: it cannot stop a command on its own." The comment at `cli.js:988` says "Advisory (no blocking hook)." Both are wrong once the hook file exists, and the doc does not say whether to change them.
- **Doc line 34 cites stdout-to-context for PreToolUse as a fact.** Line 42 cites it only for Prompt Submit.
- **Unaddressed nits from the adversarial review:**
  - `host-events.jsonl` is writable and forgeable by the agent, and the doc does not say why it is separate from `recordHookTiming`.
  - Raw forwarding of child stdout (see Major 1).
  - `thumbgate` PATH shim trust.
  - The doc's Plan still says `init` does not refuse on Windows.
  - Latency "accepted" has no number.
- **The doc lacks Alternatives for two options:** running the steering sync from a hook, and fail-open vs fail-closed on engine error.

All the hook-file, `--dry-run` and `--wire-hooks` claims match `cli.js:1306-1336` and `setupKiro`. The uninstall removal (`uninstall.js:67-80`) and the compass counts (`pipeline-compass.js:76,96`) match the doc.

VERDICT: GO
BLOCKERS: 0
