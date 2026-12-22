---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-22-kiro-hooks.md
doc_sha256: f893dc9e373c8354d1cb2a27dbec5a43bbf5c05b18e2cf8e10a1da84dbd10209
reviewer_run: a6635ebea013a385c
verdict: GO
blockers: 0
---

The reviewer's final message, copied as delivered. It read the doc at the hash above (revision 1b35a40).

**Review of docs/designs/2026-12-22-kiro-hooks.md**

## What this proposes
ThumbGate checks an AI agent's tool calls against its gates and stores thumbs up and down as lessons. This change adds three CLI commands that connect Kiro's command hooks to that machinery.
- `kiro-gate` runs as a PreToolUse hook. It maps Kiro tool names onto Claude-style ones, runs the gate engine, and exits 2 on a deny. It also exits 2 (fails closed) on bad input or an engine error. A self-protect check tries to stop the agent from editing `.kiro/hooks`.
- `kiro-capture` runs as a PromptSubmit hook. It detects an explicit thumb in the typed prompt and hands it to the existing `hook-auto-capture` command, then prints a short confirmation. For a bare thumbs down it asks the agent to ask "What should I do instead?".
- `kiro-sync-steering` is run by hand. It writes stored lessons to a Kiro steering file.
- `init --agent=kiro` also writes `.kiro/hooks/thumbgate.json`, and the init `--dry-run` and `--wire-hooks` detection bug is fixed.
- `compass` gains Kiro counts, taken from a new `host-events.jsonl`.

## How the existing system works, per this document
- **Gates and engine:** `scripts/gates-engine.js` (`runAsync`) evaluates a tool call and returns a verdict. A "hard gate" denies. Every other gate is warn-only and exits 0.
- **Pax adapter:** `scripts/pax-hook-gate.js` (`verdictToPax`) turns a verdict into an exit code for another agent, Pax.
- **Lessons and thumbs:** `hook-auto-capture` stores thumbs. It also attaches the last command and handles promotion and "hold" release. `scripts/auto-promote-gates.js` turns a thumbs down that carries a command and a correction into a gate.
- **Prompt classification:** `scripts/kiro-thumbs-loop.js` has `classifyPrompt`.
- **Init:** `init --agent=kiro` currently writes only an MCP entry and a steering file. Agent detection runs before the Kiro branch and fails.

## Findings

### Blocker
None. Every section can be paraphrased and the parts connect.

### Major
1. **"Hold" is never defined.** Quote: "so a thumbs-down hold can be released from Kiro".
   - A fresh reader does not know what a hold is, what creates one, or what a "hold-release phrase" releases.
   - The doc also does not say whether `kiro-gate` enforces holds. If it does not, the hold-release forwarding is unexplained. If it does, that behavior is missing from the gate path.
2. **The doc says both that Kiro documents blocking and that blocking is unverified.**
   - Quotes: Alternatives says Kiro documents "any other exit code" as blocking. Accepted trade-offs says "We did not verify this against a live Kiro".
   - The Goals promise that Kiro blocks the call. Whether a missing binary or a timeout blocks is explicitly unknown, and the doc says to treat it as possibly fail-open.
   - Decision to resolve: the headline guarantee is a security control, and a reader cannot tell which guarantees are documented and which are assumed. A short table of "documented / assumed / untested" would fix this.
3. **Undefined project-specific terms.**
   - `capture_feedback` is used as if it were a known tool and is never introduced.
   - `hook-auto-capture`, `compass`, `doctor`, `searchLessons`, `getPipelineCompass`, "the feedback directory", and the "Pro search limit" are also used without definition.
   - "1.103.0" is read as a ThumbGate version, but the doc never says so.
   - "Kiro's own review on 21 Dec 2026" does not say who reviewed or where to find the review. It could mean Kiro the product or a review of Kiro support.
4. **The `kiro-capture` paragraph is hard to follow and partly out of order.**
   - It states "prints nothing" for hold-release, then explains stdout semantics, then lists the outputs.
   - Rules for the failure message, the thumbs-up line, and "any other prompt prints nothing" are interleaved.
   - It never says what happens when the hook receives both `USER_PROMPT` and stdin. It also does not say whether a failed child counts as a capture event (it says "records no event" only in passing).
5. **Self-protect behavior has gaps that are not acknowledged.**
   - Quote: "a shell command that names `.kiro` and either mutates files..."
   - A shell command that does not name `.kiro` literally, such as one using a glob or variable, passes.
   - The doc calls it a "speed bump", which is honest. But the Goals imply blocking. The Goals should say the control is best-effort.
   - Also unclear: `thumbgate kiro-sync-steering` and `init` write `.kiro/steering`. It is not stated whether an agent running them is denied or allowed.

### Nit
1. **Wording of "fails closed" versus "other events exit 0".** Quote: "Bad or empty JSON... fails closed (exit 2)... any other event exits 0". With bad JSON the event name is unreadable, so the order of these checks should be stated.
2. **Restore versus new.** The Problem says the steering export "is absent" and the change "restores it", yet the Plan describes it as new code. Say whether any prior implementation is being recovered.
3. **Tool-mapping sentence is very dense.** "fully match (anchored, case-insensitive, no substring matching, first group wins)" could be a small table. The order of groups and which Claude tool each maps to are easy to misread.
4. **Duplicate description of the hook file.** The JSON appears in the Plan and again in prose a few lines later. The second copy adds nothing and could drift.
5. **Success criterion is weak.** "Success is a non-zero `compass` Kiro line" proves the hooks fire, not that gates block correctly.
6. **Compass counts have no stated cap.** `host-events.jsonl` is "not rotated" and `compass` "reads it whole", with no stated size threshold at which this becomes a problem.
7. **Windows is "not supported".** The doc does not say whether init refuses on Windows or silently installs a hook that will fail.
8. **The brief link is not checkable.** `concepts_brief.md` is linked but never summarized. That is fine, but the doc should not depend on it for anything not restated.

VERDICT: GO
BLOCKERS: 0
