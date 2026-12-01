# Proposed checks: an agent adds a check, a scheduled backtest turns it on

## Overview

Agents can't turn on a new check today. Every gate file under `config/gates/` is self-protected. The only unlock is a protected-file approval, and Claude Code's auto mode refuses to let an agent grant one for its own edit (recorded in `scripts/person-approval.js`). An earlier design let an edit through self-protect when it only appended warn gates to a gate file. Four adversarial review rounds rejected it, because the gate list is first-match-wins and any appended entry can change which check decides.

This design never touches the gate list and never changes a decision:

1. An agent runs `npx thumbgate propose-check ...`. The check is stored as **pending** in its own file. The hook ignores pending checks.
2. The next self-improve run (daily in the background, or `npx thumbgate improve`) **replay-backtests** each pending check on the last 30 days of the project's Bash calls. It turns a check **active** only when the check matched at least one call, at least 50 calls were scanned, and the check would have fired on under 2% of the scanned calls (matches followed by a thumbs-down don't count, see Terms).
3. An active check adds a **note**. After the hook has built its complete output, any matching active check appends one line to the agent-visible context. The hook's decision, gate id and message are never replaced. Denies and approval prompts get no note at all.

The person never has to approve anything. Each run that turns checks on says so in the next session-start line, and `npx thumbgate checks` lists every check with its numbers. The person can still add a real gate the old way: type `approve config/gates/default.json` in chat, then edit the file.

## Terms

- **Gate:** one entry in a `gates` array in a JSON file under `config/gates/`, loaded by `loadGatesConfig` in `scripts/gates-engine.js`. The first gate that matches decides (first-match-wins).
- **Hook output:** the JSON string the PreToolUse hook prints, built by `formatOutput` in `scripts/gates-engine.js`. A deny or an approval prompt sets `hookSpecificOutput.permissionDecision`. A warning or reminder sets `hookSpecificOutput.additionalContext`, text the agent sees. `{}` means a silent allow.
- **`run` / `runAsync`:** the outer hook entry points in `scripts/gates-engine.js`. They call `runCore` / `runAsyncCore`, which run every check (the hard floor, the gate list via `evaluateGates`, the security scan, lesson context, financial authorization and the advisories) and return the hook output. They then record denied calls.
- **Store:** a ThumbGate feedback directory, holding `feedback-log.jsonl`, `auto-promoted-gates.json`, `lesson-checks.json` and now `proposed-checks.json`. The hook reads the store `path.dirname(getAutoGatesPath())` (`scripts/auto-promote-gates.js`). By default that is the project's `.thumbgate/` directory when it exists, otherwise `~/.thumbgate/`. `THUMBGATE_FEEDBACK_DIR` replaces it. `proof-scorecard.listStores` finds every store on the machine: `~/.thumbgate`, its `projects/*` and the `.thumbgate` folders of repos under the home directory.
- **Store scope:** for a store at `<repo>/.thumbgate`, `<repo>/.thumbgate-compat` or `<repo>/.claude/memory/feedback`, the scope is `<repo>`. For `~/.thumbgate` and any other store, the scope is the whole machine.
- **Proposed check:** a record in `<store>/proposed-checks.json`, with these fields:
  - `id`: always starts with `proposed-`.
  - `pattern`: a regular expression tested against a Bash command.
  - `message`: the note text.
  - `status`: one of `pending`, `active`, `rejected` or `withdrawn`.
  - `source`: `propose-check`.
  - `reason`: why the status is what it is.
  - `backtest`: the latest result.
  - `proposedAt`, `activatedAt`, `deactivatedAt`, `rejectedAt` and `withdrawnAt`: timestamps.
- **Corpus:** Bash calls from Claude Code transcripts in the last 30 days (`proof-scorecard.loadTranscriptCommands`, extended to keep each call's `cwd`). Two filters apply: calls a hook denied (`denied: true`) are dropped, and only calls whose `cwd` is inside the store scope are kept.
- **Catch:** a corpus call the pattern matches that was followed within 30 minutes by one of the person's thumbs-downs whose recorded command the pattern also matches. This is the rule `lesson-to-check.backtest` uses.
- **Noise rate:** matches that are not catches, divided by all corpus calls, as a percentage. This is a noise bar, not an accuracy bar: a note costs attention, not a blocked call. It is a different measure from lesson-to-check's false-block rate, which divides by matches because a lesson check blocks.
- **Self-improve run:** `runSelfImprovement` in `scripts/self-improve.js`. The SessionStart path in `bin/cli.js` starts it detached at most once a day, and `npx thumbgate improve` runs it on demand. It already runs `lesson-to-check.runLessonToCheck` in every mode (`propose`, `tighten-only`, `apply`), unless `THUMBGATE_PROOF_LOOP=0`.
- **Self-protect:** `matchSelfProtectHardFloor` in `scripts/gates-engine.js`. Its `self-protect-config` gate denies Edit, Write and MultiEdit on files matching `SELF_PROTECT_CONFIG_TARGET_PATTERN`, and Bash commands that name and change such a file, unless a protected-file approval is active. The learned-rule store files are listed in `LEARNED_RULE_STORE_FILE`.
- **Law 12:** the project rule "new ThumbGate gates ship warn-only or opt-in first, and become default only after the log shows few false positives".

## The Problem

1. **Agents can't add checks.** Self-protect denies every edit under `config/gates/**` unless a protected-file approval is active. An agent that tried to turn on a PR diagram check was refused, although the change only made enforcement stricter. Today the unlock is the person typing an approval, which puts the person in the loop for every new check.
2. **Any new entry in the gate list can change decisions.** The list is first-match-wins. A new warn gate ends evaluation when it matches, so every later gate, the post-list checks and the canonical second pass are skipped. Round 4 of the earlier design showed that a warning on `sudo` let `sudo git push origin main` through.
3. **A result returned from the gate engine can still change what the hook shows.** This design's first draft added an active check as a warning returned from `evaluateGates`. Review showed that this hides the security-scan warning and the hard-floor advisories (they become attachments, or are clipped at 300 characters), and that it changes which later hook checks run. So a new check must not be a result at all.
4. **New checks need evidence before they act.** Law 12 says a new check should prove itself before it interrupts anyone.

## Goals

- An agent can propose a Bash check with one command, with no protected-file approval and no edit to `config/gates/`.
- A proposed check does nothing until a later self-improve run finds, on the store's own corpus, at least 1 match, at least 50 calls and a noise rate under 2%.
- An active check never changes any call's decision, gate id or existing message. It only appends a line to the context of a call the hook already allowed (silently or with a warning).
- A check whose noise rate reaches 2% on a later run goes back to pending.
- A slow or hostile pattern can't stall the hook. All notes together get at most 100 ms per call.
- The supported paths can't skip the backtest: Edit, Write and MultiEdit on the store file, Bash commands that name it, and the corpus and store overrides are all refused (see Store protection). What remains is bounded (see Risks).
- Each check that turns on is shown to the person.

## Non-Goals

- Proposed checks never block or warn. A blocking version goes through the existing paths: a thumbs-down feeds `lesson-to-check`, or the person adds a gate under a protected-file approval.
- Only Bash commands, because the corpus is Bash calls.
- No change to self-protect's rules for `config/gates/`, to the gate list, to `evaluateGates`, or to any check's decision.
- No MCP tool for proposing. Every agent can run the CLI.
- No block log or `thumbgate blocks` report (a separate change).
- Closing the same direct-edit gap for `lesson-checks.json`, which isn't in `LEARNED_RULE_STORE_FILE` either. That is a separate follow-up issue.
- Hosted tenants (`tenantDataScope()` set) and sandboxed evaluation (`THUMBGATE_SANDBOX_EVAL=1`) get no notes.

## Critical User Journeys (CUJs)

### CUJ 1: Agent turns on a PR diagram reminder
The agent runs:

```
npx thumbgate propose-check --id=proposed-pr-diagram --pattern="gh\s+pr\s+create" --message="Add an architecture diagram to the PR body."
```

The CLI prints `pending: the next self-improve run backtests it (npx thumbgate improve runs one now)`. The hook ignores the check.

The next run finds that the check matched 9 of the project's 1,400 corpus calls (0.6%) and marks it active. The following session-start line says `1 agent-proposed check turned on (thumbgate checks)`.

From then on, for a `gh pr create ...` call the hook allows, the agent sees this line appended after anything else the hook said:

```
ThumbGate note from agent-proposed check proposed-pr-diagram (backtested, not reviewed by a person): Add an architecture diagram to the PR body.
```

A `gh pr create` that another check denies gets no note, and the deny is unchanged.

### CUJ 2: A noisy proposal stays off
`--pattern="git\s+"` is refused at proposal time with `too broad: matches "git status"`. A subtler one, `--pattern="npx\s+jest\b"`, passes the static checks but matches 84 of 1,400 corpus calls. The run records `pending: would add a note to 84 of 1,400 calls (6%)`, and the check stays off.

### CUJ 3: A check that becomes noisy turns itself off
An active check measures 1.1% in week one. On day 20 it measures 2.4%, so the run sets it back to pending and records the reason. If a later run measures under 2% again, it turns back on.

### CUJ 4: Agent tries to skip the backtest
Each of these attempts fails:

- `Edit` or `Write` on `.thumbgate/proposed-checks.json`, or `echo ... > .thumbgate/proposed-checks.json`, is denied by `self-protect-config`.
- `THUMBGATE_TRANSCRIPTS_DIR=/tmp/fake npx thumbgate improve` (or a changed `HOME`, `CLAUDE_CONFIG_DIR` or `THUMBGATE_AGGREGATE_ROOTS`) runs the rest of the cycle, but proposed checks are skipped with `corpus override set; proposed checks not evaluated`.

The remaining paths are listed under Risks.

### CUJ 5: A slow pattern
`(a+)+$` is refused at proposal time (a quantified group that contains a quantifier). If a pattern still runs past its time limit on a live command:

- the note is skipped;
- the hook writes an audit row (`decision: 'log'`, `source: 'proposed-check'`, `message: 'pattern timed out'`);
- the next run marks the check `rejected`.

### CUJ 6: Withdrawing a check
`npx thumbgate checks --withdraw=proposed-pr-diagram` sets the status to `withdrawn`, and the note stops. A withdrawn or rejected id can't be reused. Neither counts toward the 20-check limit. A withdrawal only removes a note, so it needs no approval.

## Technical Plan (Architecture)

### New module `scripts/proposed-checks.js`

**Constants.**

| Constant | Value |
| --- | --- |
| `FILE` | `'proposed-checks.json'` |
| `MAX_CHECKS` | 20 (pending or active, per store) |
| `MAX_FILE_BYTES` | 65536 |
| `MAX_PATTERN_LENGTH` | 200 |
| `MAX_MESSAGE_LENGTH` | 200 |
| `MAX_NOISE_PCT` | 2 |
| `MIN_CORPUS_CALLS` | 50 |
| `MATCH_TIMEOUT_MS` | 50 |
| `NOTE_BUDGET_MS` | 100 |
| `MAX_COMMAND_CHARS` | 4000 |
| `CORPUS_OVERRIDE_ENV` | `['THUMBGATE_TRANSCRIPTS_DIR', 'THUMBGATE_AGGREGATE_ROOTS', 'CLAUDE_CONFIG_DIR']` |

**`validateProposal({ id, pattern, message }, { existing, gateIds })`.** Returns `{ ok: true }` or `{ ok: false, reason }`. It refuses when any of these holds:

- **id:**
  - it doesn't match `^proposed-[a-z0-9][a-z0-9-]{1,55}$`;
  - it is used by any record in the store (any status);
  - it is one of `gateIds`. The CLI passes the ids `loadGatesConfig()` returns. Code-defined ids such as `self-protect-config` or `force-push` can't collide, because of the prefix.
- **pattern:**
  - it is empty, longer than 200 characters, or doesn't compile with `compileGatePattern`.
  - It uses a backreference (`\1`–`\9`, `\k<`) or a lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`).
  - It uses a group followed by `*`, `+` or `{` (`?` on a group is allowed only when the group contains no quantifier, so `(?:--force)?` is fine).
  - It has more than two unbounded quantifiers, or more than eight quantifiers in all. Unbounded means `*`, `+`, `{n,}`, or `{n,m}` with `m > 16`. The total counts every `*`, `+`, `?` and `{...}`.
  - These token rules ignore escaped characters (`\)`, `\*`) and the inside of character classes.
  - It matches any everyday sample: `''`, `' '`, `ls`, `ls -la`, `pwd`, `cd src`, `echo hi`, `cat README.md`, `git status`, `git diff`, `git log --oneline`, `git add -A`, `git commit -m "update docs"`, `npm test`, `npm install`, `npm run build`, `node index.js`, `a`, `x`, `1`, `.`, `/` or `'x'.repeat(64)`.
- **message:**
  - it is empty or longer than 200 characters;
  - it holds any character outside letters, digits, spaces and `. , : ; ' " ( ) / - _ ? !`;
  - it contains `://` or `www.`.

  So a note can't carry a URL or a shell command line.
- **store:** it already holds 20 pending or active checks.

**`propose(input, { feedbackDir, now })`.** Validates, then under the store lock (below) re-reads the file, appends `{ id, pattern, message, status: 'pending', source: 'propose-check', proposedAt }` and saves. It never changes an existing record.

**`withdraw(id, { feedbackDir, now })`.** Under the lock, sets a pending or active record to `withdrawn`.

**Store lock.** `propose`, `withdraw` and `runProposedChecks` take `<store>/proposed-checks.lock` with an exclusive create (`fs.openSync(lock, 'wx')`). A lock older than 30 seconds is stale and is removed. Writes go to a temp file, which is then renamed. The run re-reads the file under the lock and only changes status fields of ids it backtested, so a proposal made during a run is kept.

**`testPattern(regex, command, timeoutMs)`.** Runs `regex.test(command.slice(0, 4000))` in one reused `vm` context with `{ timeout: timeoutMs }`. It returns `true`, `false` or `'timeout'`. (Checked on Node: a `vm.Script` timeout stops `^(a+)+$` on a 41-character input at 50 ms, and a normal test costs about 0.1 ms.)

**`backtestProposed(pattern, { calls, downs })`.** `calls` is the corpus. Returns:

- `{ corpus, matches, caught, noise, noisePct, timeouts, examples }`, where `noise = matches - caught`, `noisePct = noise / corpus * 100` (rounded to 0.1), and `examples` holds up to three noisy commands, each cut to 160 characters.
- A test that times out counts in `timeouts`, not in `matches`.

**`decideProposed(result, hookTimeouts)`.**

- `rejected` when `timeouts > 0` or `hookTimeouts > 0`.
- `pending` when `corpus < 50`, when `matches === 0` ("no corpus call matches yet, so there is no evidence"), or when `noisePct >= 2`. Each case records its reason.
- Otherwise `active`.

**`runProposedChecks({ env, now })`.**

1. If any `CORPUS_OVERRIDE_ENV` variable is set, or `env.HOME` differs from `os.userInfo().homedir`, it returns `{ skipped: 'corpus override set' }` and changes nothing.
2. Stores are `proof-scorecard.listStores({ env })` plus the hook's store `path.dirname(getAutoGatesPath())`. The second covers a `THUMBGATE_FEEDBACK_DIR` store that the list doesn't find.
3. It loads thumbs (`loadThumbs`), the 30-day transcript calls (once, for all stores), and 30 days of audit rows (`loadAudit`).
4. For every store with pending or active checks, it filters the calls to the store scope, drops denied calls, backtests each pending or active check, counts that check's `pattern timed out` audit rows, and applies `decideProposed`.
5. It saves under the lock and returns `{ checked, activated, deactivated, rejected, changes }`.

**`notesFor(toolName, toolInput, { feedbackDir, now })`.** Returns an array of note lines.

1. Empty unless all of these hold: `toolName` is `Bash`, the command is a string, `THUMBGATE_PROPOSED_CHECKS` isn't `'0'`, `THUMBGATE_SANDBOX_EVAL` isn't `'1'`, and `tenantDataScope()` is unset.
2. It reads the store file only if it exists and is at most 64 KB.
3. It takes the first 20 `active` records and re-runs the pattern rules of `validateProposal` on each, skipping any that fail.
4. It tests each record with `testPattern(regex, command, min(50, budget left))`, stopping when the 100 ms budget is spent.
5. Each match adds the line `ThumbGate note from agent-proposed check <id> (backtested, not reviewed by a person): <message>` and an audit row `{ decision: 'log', gateId: id, source: 'proposed-check', message: 'note shown' }`. Each timeout adds an audit row with `message: 'pattern timed out'`.
6. Any exception returns `[]`.

### Notes in the hook (`scripts/gates-engine.js`)

New `withProposedNotes(output, rawInput)`:

- Parses `output` (the hook output string). Returns it unchanged if parsing fails, or if `hookSpecificOutput.permissionDecision` is set (deny, approval prompt or ask).
- Otherwise calls `notesFor` with the canonical tool name and input (`canonicalizeHookInput`). If there are no notes, returns `output` unchanged.
- Otherwise sets `hookSpecificOutput.hookEventName = 'PreToolUse'` and appends `'\n' + notes.join('\n')` to `hookSpecificOutput.additionalContext`, or sets it to the notes if it was empty. It leaves every other field alone and returns the new JSON string.
- The note text is added after `formatOutput` already clipped the warning, so a note never pushes out an existing warning or advisory.

`run` becomes:

```js
const output = withProposedNotes(runCore(rawInput), rawInput);
```

The async entry wraps `runAsyncCore` the same way. Both still call `rememberDeniedCall` on the same output. Nothing else changes: `evaluateGates`, `evaluateGatesAsync`, `runCore`, `runAsyncCore` and `formatOutput` are untouched. Callers that use the gate engine without the hook (the onboarding endpoint in `src/api/server.js`, `eval-baseline`, `eval-holdout`, `thumbgate-bench`, the MCP server's `evaluateGatesAsync(...) || evaluateSecretGuard(...)`) never see a note.

**Why this can't weaken anything.** The function runs after the hook's output is final. It returns that output unchanged for every deny or prompt. For anything else it only appends text to `additionalContext`. The decision, the gate id and every existing word stay as they were. All notes together are capped at 100 ms. A Claude Code hook times out after 60 s by default, so the notes can't stall the hook into a timeout that runs the call.

### Store protection

`LEARNED_RULE_STORE_FILE` in `scripts/gates-engine.js` gains `proposed-checks\.json` and `proposed-checks\.lock`. Edit, Write and MultiEdit on those files, and Bash commands that name and change them, then match `self-protect-config` in every default store location (`LEARNED_RULE_STORE_DIR`). The CLI and the run write the files from inside node, not through a tool call.

### Self-improve run

`runSelfImprovement` in `scripts/self-improve.js` calls `runProposedChecks({ env })` next to `runLessonToCheck`, in the same `THUMBGATE_PROOF_LOOP !== '0'` block and `safe()` wrapper, in every mode. Activation only adds notes and never changes a gate's action, so it isn't a tightening or loosening that `--apply` governs. The snapshot gains `proposedChecks: { checked, activated, deactivated, rejected }`. `sessionReminder` adds `N agent-proposed check(s) turned on (thumbgate checks)` when `activated > 0`.

### CLI in `bin/cli.js`

- `npx thumbgate propose-check --id=<id> --pattern=<regex> --message=<text> [--json]` calls `propose`. It prints the stored record and the pending line, or prints the refusal reason and exits with code 1.
- `npx thumbgate checks [--json] [--withdraw=<id>]` lists checks with status, noise rate and reason, or withdraws one.
- Both get a help line next to `unblock`.

### Corpus fields (`scripts/proof-scorecard.js`)

`loadTranscriptCommands` adds `cwd: entry.cwd || null` to each call. Existing callers ignore the field.

## Detailed Implementation Plan

1. `scripts/proposed-checks.js`, exporting the constants and `validateProposal`, `propose`, `withdraw`, `loadProposed`, `testPattern`, `backtestProposed`, `decideProposed`, `runProposedChecks` and `notesFor`.
2. `scripts/proof-scorecard.js`: the `cwd` field.
3. `scripts/gates-engine.js`:
   - `withProposedNotes`;
   - wrap the `run` and async run entry points;
   - add the two file names to `LEARNED_RULE_STORE_FILE`;
   - export `withProposedNotes`.
4. `scripts/self-improve.js`: the call, the snapshot field and the session line.
5. `bin/cli.js`: the `propose-check` and `checks` commands and their help lines.
6. `tests/proposed-checks.test.js` (node:test). Tests can't point `HOME` at a temp directory without tripping the override refusal. So `runProposedChecks` accepts injected `{ stores, calls, downs, audit }` inputs. When they are given, the corpus isn't loaded from disk and the refusal doesn't apply. Injection is a function argument, not an environment variable, so it isn't reachable from the CLI. The refusal itself is tested without injection, with `THUMBGATE_TRANSCRIPTS_DIR` set. The file covers:
   - **Validation refusals:**
     - a bad id, a missing `proposed-` prefix, an id in use, or an id in `gateIds`;
     - a backreference, a lookaround, `(a+)+`, three unbounded quantifiers, `.{0,4000}` counted as unbounded, or nine quantifiers;
     - `git\s+` (it matches `git status`);
     - a message with `|`, `$(`, `://` or 201 characters;
     - a full store.
   - **Validation passes:** `(?:--force)?` passes.
   - **Store writes:**
     - `propose` appends a pending record and never rewrites one;
     - `withdraw`;
     - a proposal made between a run's read and save is kept.
   - **Backtest math:**
     - 1 match in 100 calls activates;
     - 3 in 100 stays pending;
     - 0 matches stays pending;
     - 49 calls stays pending;
     - a match followed by a thumbs-down is a catch;
     - denied calls and calls outside the store scope are not counted;
     - an active check that reaches 2% goes back to pending;
     - a corpus timeout or a hook timeout audit row rejects it.
   - **Override refusal:** `runProposedChecks` with `THUMBGATE_TRANSCRIPTS_DIR` set changes nothing.
   - **Notes in the hook (through `run`):**
     - a silent allow with a match gets exactly one note line;
     - a gate warning with a match keeps its `[GATE:<id>] WARNING:` text first, with the note appended;
     - a hard-floor advisory keeps its gate id and text;
     - `git push --force origin main` and `sudo git push origin main` give exactly the output they give with no store;
     - a pending check adds nothing;
     - `THUMBGATE_PROPOSED_CHECKS=0` adds nothing;
     - a store over 64 KB adds nothing;
     - 30 active records test at most 20.
   - **Time limits:**
     - `testPattern` returns `'timeout'` for a slow regex built without the static rules, in under 200 ms;
     - with 20 forged slow records, `withProposedNotes` returns in under 500 ms.
   - **Store protection:** `Edit` and `Write` on `<store>/proposed-checks.json` are denied by `self-protect-config`.
7. `package.json`: add `scripts/proposed-checks.js` to `files` and the test to `test:feedback-reward`.
8. `.changeset/proposed-checks.md` (minor).

## Alternatives Considered

### Alternative A: Let additive edits to gate files through self-protect
This was the earlier design. Four adversarial rounds each found a new bypass:

- masked later blocks;
- skipped post-list checks and a skipped canonical pass;
- new gate files that became another loader's config;
- keys that changed a gate's scope.

Rejected.

### Alternative B: Promote with a protected-file approval (`thumbgate protect`)
The run would grant itself a protected-file approval for `config/gates/default.json` and append the gate. That is an agent granting its own protected approval, which auto mode refuses and the project's safety rules forbid. It would also put the check in the first-match-wins list, which brings back Alternative A. Rejected. The person can still use that path by hand.

### Alternative C: A warning returned from `evaluateGates` after everything else allowed
This was draft 1. Review found three problems: it hides the security-scan warning and hard-floor advisories, it changes which later hook checks run, and it leaks the machine's checks into the onboarding endpoint, evals and benches. Rejected in favour of an appended note.

### Alternative D: Shadow-evaluate pending checks in the hook and backtest on that log
This would build a corpus of real hook inputs, but it costs hook time and runs untested patterns on every call. Rejected for now.

### Alternative E: Let proposed checks block once proven
An agent-proposed check rarely has thumbs-downs behind it, so "proven" would mean "rarely matches", not "matches mistakes". Law 12 also says new checks start soft. Rejected.

## Risks and limits

- **Forged evidence.** An agent that can write arbitrary files can write fake transcripts into `~/.claude/projects/` with matching calls, or write the store through a path it builds at run time (the same is true for `auto-promoted-gates.json` today). Neither path is covered by self-protect. The worst result is a note: at most 200 characters, with no URL and no shell metacharacters, labelled as agent-proposed and unreviewed, and announced to the person in the session-start line and in `thumbgate checks`. Even a forged note can't change any decision.
- **Prompt injection through notes.** Notes reach the agent's context on every matching call, which is the reason for the character limits, the label and the announcement above.
- **Custom store paths.** A `THUMBGATE_FEEDBACK_DIR` outside the default store locations isn't covered by `LEARNED_RULE_STORE_DIR`, so its file isn't self-protected. This is the same as `auto-promoted-gates.json` there.
- **Corpus coverage.** Transcripts only hold Claude Code calls on this machine. Cursor and Codex calls aren't in the corpus, and those hosts' adapters may not show `additionalContext`.
- **Hook cost.** With no store file, one `existsSync`. With a file, one read of at most 64 KB plus up to 20 tests at about 0.1 ms each, and never more than 100 ms in total.
- **Audit volume.** A matched call gets its usual audit row plus one `log` row per note.

## Non-Functional Requirements

- The decision, gate id and existing text of every hook output stay unchanged.
- The extra hook time is under 1 ms with no active checks, and at most 100 ms in the worst case.
- The run stays in the background process and makes no network calls.

## Accepted trade-offs

- The noise rate is measured on transcripts, not on hook inputs.
- `lesson-checks.json` keeps its direct-edit gap until the follow-up issue lands.
- Activation runs in every self-improve mode, as lesson-to-check does, because a note isn't a gate change.

## Files

- `scripts/proposed-checks.js` (new)
- `scripts/proof-scorecard.js`
- `scripts/gates-engine.js`
- `scripts/self-improve.js`
- `bin/cli.js`
- `tests/proposed-checks.test.js` (new)
- `package.json`
- `.changeset/proposed-checks.md` (new)
- `docs/designs/2026-12-01-proposed-checks.md` (this doc)
