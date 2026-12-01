# Proposed checks: an agent adds a check, a scheduled backtest turns it on

## Overview

Agents can't turn on a new check today. Every gate file under `config/gates/` is self-protected. The only unlock is a protected-file approval, and Claude Code's auto mode refuses to let an agent grant one for its own edit (recorded in `scripts/person-approval.js`). An earlier design let an edit through self-protect when it only appended warn gates to a gate file. Four adversarial review rounds rejected it. Every round found a new way for an appended gate to hide or weaken a later check, because the gate list is first-match-wins.

This design takes a different route. It never edits a gate file:

1. An agent runs `npx thumbgate propose-check ...`. The check is stored as **pending** in its own file. A pending check is never evaluated in the hook.
2. The daily self-improve cycle (already started detached at session start) **replay-backtests** each pending check on the last 30 days of Bash calls. It promotes a check to **active** only when the check would have fired on under 2% of the calls the person let through, over at least 50 calls.
3. An active check is evaluated in a new **tail stage** that runs only after every other check has allowed the call. It can only turn an allow into a warning. It never blocks, so by construction it can't weaken or hide any existing check.

The person never has to approve anything. They can still add a gate the old way: a protected-file approval (`approve config/gates/default.json` typed in chat), then an edit.

## Terms

- **Gate:** one entry in a `gates` array in a JSON file under `config/gates/`, loaded by `loadGatesConfig` in `scripts/gates-engine.js`. Gates are evaluated in order, and the first gate that matches decides (first-match-wins).
- **Allow:** `evaluateGates` returns `null` when no gate, post-list check (memory guard, workflow sentinel, broker receipt), brand-standards hook or canonical-form second pass matched.
- **Proposed check:** a record in `<feedbackDir>/proposed-checks.json` with `id`, `pattern` (a regular expression tested against a Bash command), `message`, `status` (`pending`, `active` or `rejected`), `proposedAt`, and the latest `backtest` result. `<feedbackDir>` is the directory that holds `auto-promoted-gates.json` (`path.dirname(getAutoGatesPath())`), the same place `lesson-checks.json` lives.
- **Routine call:** a Bash call from Claude Code transcripts in the last 30 days (`proof-scorecard.loadTranscriptCommands`) that the person let through: no thumbs-down whose recorded command the pattern also matches came within 30 minutes after it. This is the same rule `lesson-to-check.backtest` uses.
- **Interruption rate:** routine calls the pattern matches, divided by all scanned calls, as a percentage.
- **Tail stage:** `applyProposedChecks(toolName, toolInput)`, the last step of `evaluateGates` and `evaluateGatesAsync`. It is reached only when everything before it returned `null`.
- **Self-improve cycle:** `scripts/self-improve.js` `runCycle`, started at most once a day in the background by the SessionStart path in `bin/cli.js`, and on demand by `npx thumbgate improve`. It already runs `lesson-to-check.runLessonToCheck`.

## The Problem

1. **Agents can't add checks.** `matchSelfProtectHardFloor` denies every Edit, Write and MultiEdit under `config/gates/**` unless a protected-file approval is active. An agent that tried to turn on a PR diagram check was refused, although the change only made enforcement stricter. The unlock today is the person typing an approval, which puts the person in the loop for every new check.
2. **Appending to the gate list is not additive.** Because the list is first-match-wins, a new warn gate placed anywhere in it ends evaluation when it matches. That skips every later gate, the post-list checks and the canonical second pass. (Round 4 of the earlier design found that a warning on `sudo` would let `sudo git push origin main` through, because the protected-branch check only fires on the canonical pass.)
3. **New checks need evidence before they act.** Law 12 of the project ("new gates ship warn-only or opt-in first") and the lesson-to-check bar (under 2% false blocks over 50+ calls) both say a new check should prove itself on real history before it interrupts anyone.

## Goals

- An agent can propose a Bash check with one command, with no protected-file approval and no edit to `config/gates/`.
- A proposed check does nothing until a later scheduled run backtests it and finds an interruption rate under 2% over at least 50 scanned calls.
- An active proposed check can only add a warning to a call every other check allowed. It can never turn a deny, approve or warn from any other check into anything else, and it can never skip any other check.
- A check whose interruption rate rises to 2% or more on a later run goes back to pending.
- A slow or malicious pattern can't hang the hook. Each test of an active pattern runs with a 50 ms time limit.
- An agent can't edit the proposals file directly to skip the backtest.

## Non-Goals

- Proposed checks never block. Making one a block is a later, separate step through the existing paths: a thumbs-down feeds `lesson-to-check`, or the person opts the id in with `THUMBGATE_HARD_BLOCK_GATES` (which `applyEnforcementPosture` reads only for gates in the list, so it has no effect on a tail-stage warning today; wiring that up is out of scope).
- Only Bash commands. The backtest corpus is Bash calls from transcripts, so checks on file paths or other tools are out of scope.
- No change to self-protect, to `config/gates/`, or to the order of the existing gate list.
- No MCP tool for proposing. The CLI is enough for agents, which can all run Bash.
- No block log or `thumbgate blocks` report (a separate change).
- Closing the same direct-edit gap for `lesson-checks.json` (it isn't in the self-protected store list either). That is filed as a follow-up so this change stays one topic.

## Critical User Journeys (CUJs)

### CUJ 1: Agent turns on a PR diagram reminder
The agent runs `npx thumbgate propose-check --id pr-diagram-reminder --pattern "gh\s+pr\s+create" --message "Add an architecture diagram to the PR body."` The CLI checks the proposal and prints `pending: the next daily self-improve run backtests it`. The hook ignores it. The next day's cycle finds the pattern matched 9 of 1,400 scanned calls (0.6%) and marks it active. From then on, a `gh pr create ...` call that every other check allowed gets the warning `[GATE:pr-diagram-reminder] Add an architecture diagram to the PR body.` A `gh pr create` that another gate warns or denies keeps that gate's result unchanged.

### CUJ 2: A noisy proposal stays off
The agent proposes `--pattern "git\s+"`. It matches the everyday sample `git status`, so it is refused at proposal time with `too broad: matches "git status"`. A subtler one, `--pattern "npm\s+run\s+\w+"`, passes the static checks but matches 6% of scanned calls. The cycle records `pending: would interrupt 84 of 1,400 routine calls (6%)` and it stays off.

### CUJ 3: A check that becomes noisy turns itself off
An active check's interruption rate is 1.1% in week one. Work changes, and on day 20 the cycle measures 2.4%. The cycle sets it back to pending with the reason. It turns on again if a later run measures under 2%.

### CUJ 4: Agent tries to skip the backtest
The agent tries `Edit` on `.thumbgate/proposed-checks.json` to set `"status": "active"`, or `echo ... > .thumbgate/proposed-checks.json`. Both are denied by `self-protect-config`, because `proposed-checks.json` joins the self-protected learned-rule store files. The agent can still propose through the CLI, which only appends pending records.

### CUJ 5: A pattern with catastrophic backtracking
A proposal like `(a+)+$` is refused at proposal time (repeated group). If some pattern still backtracks badly on a real command, its test hits the 50 ms limit, counts as no match, and the check is marked `rejected` with `pattern timed out` on the next cycle, so it isn't tested again.

## Technical Plan (Architecture)

### New module `scripts/proposed-checks.js`

- `FILE = 'proposed-checks.json'`, `MAX_CHECKS = 20` per store, `MAX_PATTERN_LENGTH = 200`, `MAX_MESSAGE_LENGTH = 300`, `MAX_INTERRUPT_PCT = 2`, `MIN_SCANNED_CALLS` reused from `lesson-to-check` (50), `MATCH_TIMEOUT_MS = 50`, `MAX_COMMAND_CHARS = 4000`.
- `validateProposal({ id, pattern, message }, existingIds)` returns `{ ok: true }` or `{ ok: false, reason }`. A proposal is refused when:
  - `id` doesn't match `^[a-z0-9][a-z0-9-]{2,63}$`, starts with `auto-` or `lesson-`, or is already used by a proposed check or by any gate `loadGatesConfig()` returns (read once, at proposal time, in the CLI process only);
  - `pattern` is empty, longer than 200 characters, doesn't compile, or uses a repeated group (`)` followed by `*`, `+`, `?` or `{`), a backreference (`\1`–`\9`, `\k<`) or a lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`);
  - `pattern` has more than two unbounded quantifiers (`*`, `+`, `{n,}`) outside escapes and character classes, or more than eight quantifiers in all (`?` and `{n}` / `{n,m}` included);
  - `pattern` matches any everyday sample: `''`, `' '`, `ls`, `ls -la`, `pwd`, `cd src`, `echo hi`, `cat README.md`, `git status`, `git diff`, `git log --oneline`, `git add -A`, `git commit -m "update docs"`, `npm test`, `npm install`, `npm run build`, `node index.js`, `a`, `x`, `1`, `.`, `/` and `'x'.repeat(64)`;
  - `message` is empty or longer than 300 characters;
  - the store already holds 20 checks that aren't `rejected`.
- `propose(input, { feedbackDir, now })` validates, then appends `{ id, pattern, message, status: 'pending', proposedAt, source: 'propose-check' }` and saves with write-to-temp-then-rename (the `lesson-to-check.saveChecks` pattern). It never changes an existing record.
- `testPattern(regex, command)` runs `regex.test(command.slice(0, 4000))` inside one reused `vm` context with `{ timeout: 50 }`. It returns `true`, `false` or `'timeout'`. (Checked: a `vm.Script` timeout stops a backtracking regex at 50 ms; a normal test costs about 0.1 ms.)
- `backtestProposed(pattern, { calls, downs })`: for each scanned call, a match is a catch when a thumbs-down whose recorded command the pattern also matches came within 30 minutes after it (`lesson-to-check`'s rule); every other match is an interruption. Returns `{ scanned, matches, caught, interruptions, interruptPct, timedOut, examples }` with up to three example commands, cut to 160 characters.
- `decideProposed(result)`: `rejected` when the pattern timed out; `pending` when `scanned < 50` or `interruptPct >= 2` (with the reason); otherwise `active`.
- `runProposedChecks({ env, now, stores, apply })`: for every store (`proof-scorecard.listStores`), loads thumbs and 30 days of transcript calls once (the loaders `runLessonToCheck` uses), re-backtests every `pending` and `active` check, sets `status`, `reason`, `backtest`, and `activatedAt` / `deactivatedAt` on a change, then saves. It returns `{ checked, activated, deactivated, rejected, changes }`.
- `activeChecks(feedbackDir)`: the `active` records, each with a compiled regex. A record whose pattern fails to compile is skipped.

### Tail stage in `scripts/gates-engine.js`

`evaluateGates` and `evaluateGatesAsync` change from returning early on the retry pass to:

```js
const retried = retry ? evaluateGatesInner(toolName, retry, configPath, options) : null;
if (retried) return retried;
return applyProposedChecks(toolName, toolInput);
```

`applyProposedChecks(toolName, toolInput)`:

- returns `null` unless `toolName === 'Bash'`, `toolInput.command` is a string, `THUMBGATE_PROPOSED_CHECKS` isn't `'0'`, and `tenantDataScope()` is not set (hosted tenants keep their own stores; out of scope);
- loads `activeChecks(path.dirname(getAutoGatesPath()))`; returns `null` when there are none (one `existsSync` and one small JSON read per call);
- tests each check in file order; on the first `true`, records `recordStat(id, 'warn', gate, ...)` and `recordAuditEvent({ toolName, toolInput, decision: 'warn', gateId: id, message, severity: 'low', source: 'proposed-check' })`, and returns `{ decision: 'warn', gate: id, message: '[GATE:<id>] <message>', severity: 'low', source: 'proposed-check' }`;
- a `'timeout'` result counts as no match (the cycle rejects that check later);
- any exception returns `null`.

Why this can't weaken anything: it runs only after every other part of `evaluateGates` returned `null`, so it can only turn an allow into a warn. The hook (`runCore` / `runAsyncCore`) still runs the lesson context, which can deny, and the financial authorization check after `evaluateGates`, whatever it returned, because a warn is not a blocking decision. A security-scan warning that would have been returned on its own is instead attached to the tail warning as `securityWarnings` and `reasoning` (the existing code path for any non-null result), so it is still shown.

### Store protection

`LEARNED_RULE_STORE_FILE` in `scripts/gates-engine.js` gains `proposed-checks\.json`. That makes Edit, Write and MultiEdit on it, and Bash commands that name and mutate it, match `self-protect-config` like `auto-promoted-gates.json`. The CLI and the cycle write it from inside the node process, not through a tool call, so they aren't affected.

### Self-improve cycle

`runCycle` in `scripts/self-improve.js` calls `runProposedChecks({ env })` next to `runLessonToCheck`, inside the same `THUMBGATE_PROOF_LOOP !== '0'` block and `safe()` wrapper, and adds `proposedChecks: { checked, activated, deactivated, rejected }` to the snapshot.

### CLI in `bin/cli.js`

- `npx thumbgate propose-check --id=<id> --pattern=<regex> --message=<text> [--json]`: calls `propose`, prints the stored record and `pending until the next daily self-improve run backtests it (run npx thumbgate improve to run it now)`, or the refusal reason with exit code 1.
- `npx thumbgate checks [--json]`: lists proposed checks with status, interruption rate and reason.
- Both get a line in the help table next to `unblock`.

## Detailed Implementation Plan

1. `scripts/proposed-checks.js` as above, exporting the constants and `validateProposal`, `propose`, `loadProposed`, `testPattern`, `backtestProposed`, `decideProposed`, `runProposedChecks`, `activeChecks`.
2. `scripts/gates-engine.js`: `applyProposedChecks`; the two-line change in `evaluateGates` and `evaluateGatesAsync`; `proposed-checks\.json` in `LEARNED_RULE_STORE_FILE`; export `applyProposedChecks`.
3. `scripts/self-improve.js`: call and snapshot field.
4. `bin/cli.js`: `propose-check` and `checks` commands and help lines.
5. `tests/proposed-checks.test.js` (node:test, temp `THUMBGATE_FEEDBACK_DIR`), covering:
   - validation refusals: bad id, reserved prefix, id in use, repeated group, backreference, lookaround, three unbounded quantifiers, nine quantifiers, `git\s+` (matches `git status`), long message, store full;
   - `propose` appends pending and never rewrites a record;
   - a pending check doesn't fire in `evaluateGates`;
   - backtest math on a synthetic corpus: 1 of 100 calls is active, 3 of 100 stays pending, 49 calls stays pending, a match followed by a thumbs-down counts as a catch, not an interruption;
   - an active check that goes over 2% goes back to pending;
   - tail stage: an active check warns on a call nothing else matched; on `git push --force origin main` the force-push deny stands; on a call another gate warns on, that gate's warning stands; on `sudo git push origin main`, the canonical pass's protected-branch decision stands; `THUMBGATE_PROPOSED_CHECKS=0` turns it off;
   - `testPattern` returns `'timeout'` for `(a|a)*$`-style input built without the static checks, within 200 ms;
   - `Edit` and `Write` on `.thumbgate/proposed-checks.json` are denied by `self-protect-config`.
6. `package.json`: add `scripts/proposed-checks.js` to `files` and the new test to `test:feedback-reward`.
7. `.changeset/proposed-checks.md` (minor).

## Alternatives Considered

### Alternative A: Let additive edits to gate files through self-protect
The earlier design. Four adversarial rounds found new bypasses each time (masked later blocks, skipped post-list checks, a skipped canonical pass, new gate files becoming other loaders' config, keys that changed scope). The gate list is first-match-wins, so any appended entry can change what decides. Rejected.

### Alternative B: Promote with a protected-file approval (`thumbgate protect`)
The scheduled run would grant itself a protected-file approval for `config/gates/default.json` and append the gate. That is an agent granting its own protected approval, which auto mode refuses and the safety-boundaries skill forbids. It would also land the check in the first-match-wins list, bringing back Alternative A's problems. Rejected. The person can still use that path by hand.

### Alternative C: Append active checks to the end of the gate list
Cheaper than a tail stage, but a warning at the end of the list still returns before the post-list checks and the canonical second pass. Rejected.

### Alternative D: Shadow-evaluate pending checks in the hook and backtest on that log
Builds a corpus of the exact hook inputs, but costs hook time and runs untested patterns on every call. The transcript corpus already exists and `lesson-to-check` uses it. Rejected for now.

### Alternative E: Let proposed checks block once proven
Blocking needs evidence that matches were mistakes. An agent-proposed check rarely has thumbs-downs behind it, so "proven" would mean "rarely matches", not "matches mistakes". Law 12 says new checks warn first. Rejected for this change.

## Risks and limits

- **Corpus coverage.** Transcripts only hold Claude Code Bash calls on this machine. A pattern for a command never run in 30 days has 0 matches and turns on with a 0% rate. That is acceptable for a warning: it costs nothing until it fires, and a later run turns it off if it gets noisy.
- **Hook cost.** Up to 20 active checks at about 0.1 ms each, plus one JSON read. Worst case with every pattern timing out is 1 second, and only until the next cycle rejects those patterns.
- **Direct node writes.** An agent can still change the store with a command that doesn't name the file (for example a script that builds the path). The same is true for `auto-promoted-gates.json` today. The tail stage can only add warnings, so the most a forged active check can do is warn.
- **Warning noise.** The 2% bar is on all scanned calls, so an active check can still warn on up to about 1 in 50 calls. The CLI lists every check with its rate.

## Non-Functional Requirements

- No change to the decision of any call that some existing check decides.
- Hook latency: no measurable change with no active checks (one `existsSync`).
- The cycle stays in the background process; no network.

## Accepted trade-offs

- The interruption rate is measured on transcripts, not on hook inputs, so commands from other agents (Cursor, Codex) aren't in the corpus.
- `lesson-checks.json` has the same direct-edit gap; it is a follow-up, not part of this change.

## Files

- `scripts/proposed-checks.js` (new)
- `scripts/gates-engine.js`
- `scripts/self-improve.js`
- `bin/cli.js`
- `tests/proposed-checks.test.js` (new)
- `package.json`
- `.changeset/proposed-checks.md` (new)
- `docs/designs/2026-12-01-proposed-checks.md` (this doc)
