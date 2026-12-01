# Proposed checks: an agent adds a check, a scheduled backtest turns it on

## Overview

Agents can't turn on a new check today. Every gate file under `config/gates/` is self-protected. The only unlock is a protected-file approval, and Claude Code's auto mode refuses to let an agent grant one for its own edit (recorded in `scripts/person-approval.js`). An earlier design let an edit through self-protect when it only appended warn gates to a gate file. Four adversarial review rounds rejected it, because the gate list is first-match-wins and any appended entry can change which check decides.

This design never touches the gate list, never changes a decision, and gives the agent no free text to inject:

1. An agent runs `npx thumbgate propose-check --id=proposed-add-pr-diagram --words="gh pr create"`. ThumbGate builds the check from those words itself and stores it as **pending**. The hook ignores pending checks.
2. The next self-improve run (daily in the background, or `npx thumbgate improve`) **replay-backtests** each pending check on the last 30 days of Bash calls in the store's scope. It turns a check **active** only when all of these hold:
   - at least 50 calls were scanned;
   - matches came from at least 2 sessions other than the proposing one;
   - the check matched under 2% of the calls;
   - all active checks in the store together still match under 2%.
3. An active check adds a fixed **note** naming its id. The note goes at the very end of `thumbgate gate-check`, after the output is final. It never replaces the decision, gate id or any text. Denies and prompts get no note.
4. Every check that turns on is shown to the person at the next session start, through the hook's person-visible `systemMessage`.

The person never has to approve anything. The person can still add a real gate the old way: type `approve config/gates/default.json` in chat, then edit the file.

## Terms

- **The person:** the human user of the agent. **Auto mode:** Claude Code's mode that runs tools without asking, with a classifier that refuses risky self-authorizations.
- **Gate:** one entry in a `gates` array in a JSON file under `config/gates/`, loaded by `loadGatesConfig` in `scripts/gates-engine.js`. The first gate that matches decides (first-match-wins).
- **`thumbgate gate-check`:** the Claude Code PreToolUse hook command. `evaluateGateCheck` in `scripts/gate-check-core.js` builds its output in this order:
  1. token-shunt and license warnings;
  2. `gatesEngine.runAsync(input)`, which runs every gates-engine check and prints the hook JSON via `formatOutput`;
  3. `withWarnings`;
  4. `applyAutoApprove` (it may set `permissionDecision: 'allow'`);
  5. `applyWarnBudget` (it shows at most 8 `[GATE:...] WARNING` or `ThumbGate warning (...)` lines a session).

  The warm daemon `scripts/gate-check-warm.js` calls the same function.
- **Hook output:** the JSON string the hook prints.
  - A deny sets `hookSpecificOutput.permissionDecision: 'deny'` (and `decision: 'block'`).
  - An approval prompt sets `'ask'`, or `'deny'` with an approval reason.
  - A warning or reminder sets `hookSpecificOutput.additionalContext`, text the agent sees.
  - A top-level `systemMessage` is shown to the person.
  - `{}` is a silent allow.
- **Store:** a ThumbGate feedback directory. It holds `feedback-log.jsonl`, `auto-promoted-gates.json`, `lesson-checks.json` and now the proposed-check files.
  - The hook and the CLI both use the store `path.dirname(getAutoGatesPath())` (`scripts/auto-promote-gates.js`). That is `THUMBGATE_FEEDBACK_DIR` when set. Otherwise it is the project's `.thumbgate/` (or `.claude/memory/feedback/`) when present, else `~/.thumbgate/`.
  - `proof-scorecard.listStores` finds the stores on the machine.
- **Store scope:** which corpus calls count for a store, and which calls get its notes:

  | Store location | Backtest scope | Calls that get its notes |
  | --- | --- | --- |
  | `<repo>/.thumbgate`, `<repo>/.thumbgate-compat`, `<repo>/.claude/memory/feedback` | calls whose `cwd` is inside `<repo>` | calls in `<repo>` |
  | `~/.thumbgate` or any other path | every call on the machine | calls in any directory that has no project store |

- **Proposed check:** a record in `<store>/proposed-checks.json`, with these fields:
  - `id`, `words` (the array the agent gave), `pattern` (built from `words`, see below) and `status`;
  - `proposedSession`: `CLAUDE_SESSION_ID` at proposal time, or null;
  - `reason` and `backtest` (counts only);
  - `proposedAt`, plus `activatedAt` and `deactivatedAt` (both overwritten on each transition).

  The file also holds `retiredIds`, an id-only list of withdrawn or rejected checks.
- **Status lifecycle:**

  | From | To | Trigger | Written | Announced to the person |
  | --- | --- | --- | --- | --- |
  | (new) | pending | `propose-check` | `proposedAt`, event `proposed` | no |
  | pending | active | a run passes all promotion conditions | `activatedAt`, event `activated` | yes |
  | active | pending | a run fails any promotion condition | `deactivatedAt`, event `deactivated` | yes |
  | pending or active | withdrawn | `checks --withdraw` | id moved to `retiredIds`, event `withdrawn` | yes |

  Withdrawn is final. An active check can become pending and active again any number of times, and each activation is announced.
- **Corpus:** Bash calls from Claude Code transcripts in the last 30 days (`proof-scorecard.loadTranscriptCommands`), filtered to:
  - `tool === 'Bash'`;
  - not `denied` (a call is denied when its `tool_result` is an error whose text says a hook or ThumbGate stopped it, per the existing loader);
  - `cwd` inside the store scope;
  - not a ThumbGate check command (`thumbgate` followed by `propose-check` or `checks`).

  The loader gains `cwd`. It keeps reading only the tail of each transcript, so very long sessions are undercounted.
- **Noise rate:** matching corpus calls divided by all corpus calls, as an unrounded percentage. A note costs attention, so every match counts. Thumbs-downs play no part.
- **Self-improve run:** `runSelfImprovement` in `scripts/self-improve.js`. The SessionStart path in `bin/cli.js` starts it detached at most once a day, and `npx thumbgate improve` runs it on demand. It already runs `lesson-to-check` in every mode (`propose`, `tighten-only`, `apply`; those modes govern gate actions), unless `THUMBGATE_PROOF_LOOP=0`.
- **Self-protect:** `self-protect-config` in `matchSelfProtectHardFloor` (`scripts/gates-engine.js`). It denies the following unless a protected-file approval is active:
  - Edit, Write and MultiEdit on a file matching `SELF_PROTECT_CONFIG_TARGET_PATTERN`;
  - Bash commands that change such a file and name it with its store directory (`LEARNED_RULE_STORE_DIR` covers `.thumbgate/`, `.thumbgate-compat/`, `.thumbgate/projects/<id>/` and `.claude/memory/feedback/`).
- **Law 12:** the project rule "new ThumbGate gates ship warn-only or opt-in first, and become default only after the log shows few false positives".

## The Problem

1. **Agents can't add checks.** Self-protect denies every edit under `config/gates/**` unless a protected-file approval is active. An agent that tried to turn on a PR diagram check was refused, although the change only made enforcement stricter.
2. **Any new entry in the gate list can change decisions.** The list is first-match-wins, so a new warn gate ends evaluation when it matches and the later gates never run. One example: the protected-branch check only sees `sudo git push origin main` on the second pass with `sudo` stripped. A first-pass warning on `sudo` ended evaluation before that pass, so the push went through.
3. **Anything an agent writes into hook output is a lever.** Earlier drafts let an active check return a warning, or append agent-written text. Review showed three ways that goes wrong:
   - it hides other warnings;
   - forged text with `[GATE:...] WARNING` lines uses up the session's warning budget;
   - it carries instructions into later sessions.
4. **Agent-written regular expressions can stall the hook** through catastrophic backtracking, even with static rules.
5. **New checks need evidence before they act** (Law 12).

## Goals

- An agent can propose a Bash check with one command, with no protected-file approval and no edit to `config/gates/`.
- A check does nothing until a later self-improve run finds, on the store's own corpus:
  - at least 50 calls;
  - matches from at least 2 sessions other than the proposing one;
  - a noise rate under 2%, both alone and together with the store's other active checks.
- An active check never changes a decision, a gate id or any existing text, and never touches the warning budget.
- The only text a check adds is a fixed sentence plus an id made of lowercase letters, digits and hyphens.
- Pattern matching has no catastrophic backtracking by construction (at most quadratic over 4,000 characters), so it can't stall the hook. Reading the store can't block.
- Each activation, deactivation and withdrawal is shown to the person.
- The corpus overrides are refused: `THUMBGATE_TRANSCRIPTS_DIR`, `THUMBGATE_AGGREGATE_ROOTS`, `CLAUDE_CONFIG_DIR`, and a `HOME` that isn't the account's home directory. A store chosen with `THUMBGATE_FEEDBACK_DIR` is supported, but it isn't self-protected (see Risks).

## Non-Goals

- Proposed checks never block or warn. Blocking goes through the existing paths: a thumbs-down feeds `lesson-to-check`, or the person adds a gate.
- No free-text messages and no raw regular expressions from agents.
- Only Bash commands, and only through `thumbgate gate-check`. `gatesEngine.run` / `runAsync` and their callers are unchanged. That covers the MCP `gate_check` tool, the Pax and Agent SDK adapters, the onboarding endpoint, evals and benches. Cursor's shell gate is unchanged too.
- No change to self-protect's rules for `config/gates/`, to the gate list, or to any check's decision.
- No block log (a separate change).
- Closing the same direct-edit gap for `lesson-checks.json`, which is a separate follow-up issue.
- Hosted tenants (`tenantDataScope()` set) and `THUMBGATE_SANDBOX_EVAL=1` get no notes.

## Critical User Journeys (CUJs)

### CUJ 1: Agent turns on a PR diagram reminder
The agent runs:

```
npx thumbgate propose-check --id=proposed-add-pr-diagram --words="gh pr create"
```

The CLI prints `pending: the next self-improve run backtests it (npx thumbgate improve runs one now)`.

A later run finds 9 matches in 1,400 corpus calls (0.64%), from 6 sessions other than the proposing one. No other check is active, so the store's total is also 0.64%. The run marks the check active.

At the next session start, the person sees:

```
ThumbGate: agent-proposed check proposed-add-pr-diagram turned on. It adds a note to Bash calls matching "gh pr create". Review or withdraw: npx thumbgate checks
```

From then on, when a `gh pr create ...` call is allowed, this line is added at the end of the agent's context:

```
ThumbGate note: this command matches agent-proposed check proposed-add-pr-diagram (backtested, not reviewed by a person).
```

A `gh pr create` that another check denies gets no note, and the deny is unchanged.

### CUJ 2: A noisy proposal stays off
`--words="git"` is refused at proposal time: `too broad: matches "git status"`. `--words="npx jest"` passes, but matches 84 of 1,400 calls. The run records `pending: matches 84 of 1,400 corpus calls (6.0%)`.

### CUJ 3: Two quiet checks that are noisy together
Check A matches 1.2% and check B matches 1.1% of calls, with little overlap. A was proposed first, so it is activated first. Activating B as well would take the store's total to 2.2%, so B stays pending with `store total would be 2.2%`.

### CUJ 4: Agent tries to skip or game the backtest
- `Edit` or `Write` on `.thumbgate/proposed-checks.json`, or `echo ... > .thumbgate/proposed-checks.json`, is denied by `self-protect-config`.
- Setting a corpus override (for example `THUMBGATE_TRANSCRIPTS_DIR=/tmp/fake npx thumbgate improve`) still runs the rest of the cycle. Proposed checks are skipped with `corpus override set; proposed checks not evaluated`.
- Running the proposed command itself in the proposing session doesn't count, and neither does running `thumbgate propose-check`. Matches from 2 other sessions are needed.
- Forged files and commands that don't name the store directory (for example `cd .thumbgate && cat > proposed-checks.json`) are listed under Risks. Even a forged active check can only add the fixed note, because the hook rebuilds the note from the id and re-validates both the id and the words.

### CUJ 5: Withdrawing a check
`npx thumbgate checks --withdraw=proposed-add-pr-diagram` withdraws the check. The note stops, the id moves to `retiredIds`, and the next session start tells the person. A retired id can't be reused. A withdrawal only removes a note, so it needs no approval.

## Technical Plan (Architecture)

### New module `scripts/proposed-checks.js`

**Constants.**

| Constant | Value |
| --- | --- |
| `FILE` | `'proposed-checks.json'` |
| `EVENTS_FILE` | `'proposed-checks-events.jsonl'` |
| `LOCK_FILE` | `'proposed-checks.lock'` |
| `MAX_LIVE_CHECKS` | 5 (pending or active, per store) |
| `MAX_FILE_BYTES` | 32768 |
| `MAX_NOISE_PCT` | 2 |
| `MIN_CORPUS_CALLS` | 50 |
| `MIN_OTHER_SESSIONS` | 2 |
| `MAX_WORDS` | 6 |
| `MAX_COMMAND_CHARS` | 4000 |
| `CORPUS_OVERRIDE_ENV` | `['THUMBGATE_TRANSCRIPTS_DIR', 'THUMBGATE_AGGREGATE_ROOTS', 'CLAUDE_CONFIG_DIR']` |

**Id rule.** `ID_RE = /^proposed-[a-z0-9]+(?:-[a-z0-9]+){0,7}$/`, at most 48 characters. The prefix keeps ids clear of every code-defined gate id.

**Pattern from words.** `patternFromWords(words)`:

- `words` is 1 to 6 strings.
- Each word is 1 to 32 characters from `[A-Za-z0-9._/:=@+-]`.
- The first word has at least 2 characters.

Each word is regex-escaped (`escapeRegex`, as in `lesson-to-check`). The words are joined with `\s+` and wrapped as `(?:^|[\s;&|(])<w1>\s+<w2>...(?=$|[\s;&|)])`.

The pattern has no repeated groups and no backtracking between quantifiers: each `\s+` sits between literals that can't match whitespace, so it can only end in one place. The worst case is quadratic in the command length: each start position scans one whitespace run. The hook only tests the first 4,000 characters. Measured on Node: `gh` followed by 3,990 spaces takes 0.07 ms.

**`validateProposal({ id, words }, { store, gateIds })`.** Returns `{ ok: true, pattern }` or `{ ok: false, reason }`. It refuses when any of these holds:

- `id` fails `ID_RE`, is a live id in the store, is in `retiredIds`, or is in `gateIds` (the ids `loadGatesConfig()` returns, read by the CLI only);
- `words` fail the word rules;
- the pattern matches any everyday sample: `ls`, `ls -la`, `pwd`, `cd src`, `echo hi`, `cat README.md`, `git status`, `git diff`, `git log --oneline`, `git add -A`, `git commit -m "update docs"`, `npm test`, `npm install`, `npm run build`, `node index.js`;
- the store already holds 5 live checks;
- saving would make the file larger than 32 KB.

**`isValidRecord(record)`.** The hook's own check:

- `id` passes `ID_RE`;
- `words` pass the word rules;
- `pattern === patternFromWords(words)`.

The hook doesn't read any stored pattern string. It rebuilds the pattern from `words` and compares the two.

**Store I/O.**

- **`readStore(dir)`:** opens `<dir>/proposed-checks.json` with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. It requires `fstat` to report a regular file of at most 32 KB, reads it through the descriptor, and parses it. Any failure returns an empty store. A symlink, FIFO or device is never followed or blocked on.
- **Lock:** `propose`, `withdraw` and `runProposedChecks` take `<dir>/proposed-checks.lock` with `fs.openSync(lock, 'wx')`.
  - `propose` and `withdraw` retry 5 times, 100 ms apart, then fail with `busy: a self-improve run is updating checks, try again in a minute`.
  - The run refreshes the lock's modification time after each store.
  - A lock older than 10 minutes is stale and removed.
  - The run's proposed-check step stops after 120 seconds and saves what it finished.
- **Writes:** writes go to a temp file, which is then renamed. The run re-reads the file under the lock and only changes `status`, `reason`, `backtest` and the timestamps of ids it evaluated, so a proposal made during a run is kept.
- **Events:** `<dir>/proposed-checks-events.jsonl` is append-only, one row per transition: `{ at, id, event, words, noisePct }`.

**`propose({ id, words }, { dir, env, now })`** validates and appends a pending record, with `proposedSession: env.CLAUDE_SESSION_ID || null`, and writes a `proposed` event.

**`withdraw(id, { dir, now })`** removes a live record, adds its id to `retiredIds`, and writes a `withdrawn` event.

**`backtestProposed(record, calls)`.** `calls` is the store's corpus. It returns `{ corpus, matches, sessions, noisePct }`:

- `matches` counts calls whose first 4,000 characters the pattern matches;
- `sessions` counts the distinct `sessionId` values among matches, leaving out `proposedSession`;
- `noisePct` is `matches / corpus * 100`.

**`runProposedChecks({ env, now, inject })`.**

1. **Refusal.** Unless `inject` is given (a function argument used only by tests, not reachable from the CLI), the step is skipped with `{ skipped: 'corpus override set' }` when:
   - any `CORPUS_OVERRIDE_ENV` variable is set; or
   - `env.HOME` is set and `fs.realpathSync(env.HOME) !== fs.realpathSync(os.userInfo().homedir)`.
2. **Stores:** `listStores({ env })` plus the hook store `path.dirname(getAutoGatesPath())`.
3. **Calls:** the 30-day transcript calls, loaded once.
4. **Per store with live checks:**
   1. Build the store's corpus.
   2. Backtest every live check.
   3. Go through the checks in `proposedAt` order. A check becomes or stays active when:
      - `corpus >= 50`;
      - `sessions >= 2`;
      - its `noisePct < 2`;
      - the union noise rate of the checks already active in this pass plus this one is under 2%. (The union rate is the share of corpus calls matched by any of them.)
   4. Every other live check becomes or stays pending, with a reason naming the first condition it failed.
   5. Write the events, then save.
5. **Returns** `{ checked, activated, deactivated, skipped }`.

**`notesFor(toolName, toolInput, { dir })`** returns note lines.

- It returns empty unless:
  - `toolName` is `Bash` and the command is a string;
  - `THUMBGATE_PROPOSED_CHECKS` isn't `'0'` and `THUMBGATE_SANDBOX_EVAL` isn't `'1'`;
  - `tenantDataScope()` is unset.
- It reads the store with `readStore` and takes the active records that pass `isValidRecord`, at most 5.
- For each record whose rebuilt pattern matches the first 4,000 characters of the command, it adds:

  ```
  ThumbGate note: this command matches agent-proposed check <id> (backtested, not reviewed by a person).
  ```

- No audit row or stat is written.
- Any exception returns `[]`.

### Notes in `thumbgate gate-check` (`scripts/gate-check-core.js`)

The last line of `evaluateGateCheck` becomes:

```js
const budgeted = require('./warn-budget').applyWarnBudget(approved, { sessionId: input.session_id || input.sessionId, env }).output;
return require('./proposed-checks').withProposedNotes(budgeted, input);
```

`withProposedNotes(output, input)`:

1. Parses `output`. It returns `output` unchanged in any of these cases:
   - parsing fails;
   - `decision === 'block'`;
   - `continue === false`;
   - `hookSpecificOutput.permissionDecision` is `'deny'` or `'ask'`.
2. Calls `notesFor(input.tool_name, input.tool_input, { dir })`. If there are no notes, returns `output` unchanged. `dir` is resolved like the hook store (`path.dirname(getAutoGatesPath())`) from `input.cwd`.
3. Otherwise sets `hookSpecificOutput.hookEventName` to `'PreToolUse'` if it is missing, and appends `'\n' + notes.join('\n')` to `hookSpecificOutput.additionalContext`, or sets it to the notes if empty.
4. Leaves every other field as it was, including an auto-approve `'allow'`.

**Why this can't weaken anything.**

- It runs after every step of `gate-check`, including the warning budget, and it never touches deny, block, prompt or stop outputs.
- It only appends.
- The appended line is a fixed sentence plus an id matching `ID_RE`. That line can't contain `[`, a newline or `WARNING`, so the warning budget never counts it and it can't pose as a gate.
- Matching has no catastrophic backtracking, and the store read can't block.

### Store protection

`LEARNED_RULE_STORE_FILE` in `scripts/gates-engine.js` gains `proposed-checks\.json`, `proposed-checks\.lock` and `proposed-checks-events\.jsonl`.

### Session start (`bin/cli.js`) and self-improve (`scripts/self-improve.js`)

**`runSelfImprovement`** calls `runProposedChecks({ env })` next to `runLessonToCheck`, inside the same `THUMBGATE_PROOF_LOOP !== '0'` block and `safe()` wrapper, in every mode. A note isn't a gate action, which is what the modes govern. The snapshot gains `proposedChecks`.

**SessionStart** reads the hook store's events file and finds the `activated`, `deactivated` and `withdrawn` rows newer than that store's mark in `~/.thumbgate/cache/proposed-checks-announced.json`. It then:

- puts one line per row (at most 5, then `and N more`) in a top-level `systemMessage` beside the existing `hookSpecificOutput`;
- advances the mark;
- shows nothing if the store has no new events.

The CUJ 1 line is the format.

### CLI (`bin/cli.js`)

- `npx thumbgate propose-check --id=<id> --words="<w1> <w2> ..." [--json]` calls `propose`. It prints the stored record and the pending line, or prints the refusal reason and exits with code 1.
- `npx thumbgate checks [--json] [--withdraw=<id>]` lists the checks (id, words, status, noise rate, sessions, reason) and the retired ids, or withdraws one.
- Both get a help line next to `unblock`.

### Corpus field (`scripts/proof-scorecard.js`)

`loadTranscriptCommands` adds `cwd: entry.cwd || null` to each call. Existing callers ignore the field.

## Detailed Implementation Plan

1. `scripts/proposed-checks.js`, exporting the constants and `ID_RE`, `patternFromWords`, `validateProposal`, `isValidRecord`, `readStore`, `propose`, `withdraw`, `backtestProposed`, `runProposedChecks`, `notesFor`, `withProposedNotes` and `pendingAnnouncements`.
2. `scripts/proof-scorecard.js`: the `cwd` field.
3. `scripts/gate-check-core.js`: the final `withProposedNotes` call.
4. `scripts/gates-engine.js`: the three file names in `LEARNED_RULE_STORE_FILE`.
5. `scripts/self-improve.js`: the call and the snapshot field.
6. `bin/cli.js`: the `propose-check` and `checks` commands, their help lines, and the SessionStart `systemMessage`.
7. `tests/proposed-checks.test.js` (node:test, temp stores, `runProposedChecks` with `inject`). It covers:
   - **Validation:**
     - refused: a bad id, a missing prefix, a live id, a retired id, an id in `gateIds`, a word with `(`, `*`, `\` or a newline, 7 words, a 1-character first word, `git` (it matches `git status`), a 6th live check, and an oversized file;
     - `gh pr create` passes.
   - **Pattern safety:**
     - `patternFromWords` output for tricky words (`a.b`, `x+y`) matches literally;
     - the pattern runs over a 4,000-character adversarial command (`gh` plus 3,990 spaces) in under 5 ms.
   - **Backtest:**
     - activation at 50+ calls, under 2% and 2+ other sessions;
     - stays pending at 49 calls, at 2.0%, with 1 other session, or when the only matches come from the proposing session;
     - denied calls, out-of-scope calls, non-Bash tools and `thumbgate propose-check` calls are not counted;
     - the CUJ 3 union cap works;
     - an active check that reaches 2% goes back to pending and writes a `deactivated` event.
   - **Override refusal:** with no `inject` and `THUMBGATE_TRANSCRIPTS_DIR` set, nothing changes.
   - **Concurrency:**
     - a proposal saved between a run's read and save survives;
     - a held lock makes `propose` fail with `busy` after its retries.
   - **Notes (through `evaluateGateCheck`):**
     - a silent allow gets exactly one note line at the end;
     - a gate warning keeps its text first;
     - an auto-approved call keeps `'allow'` and gets the note;
     - a deny (`git push --force origin main`) and `sudo git push origin main` give output identical to a run with no store;
     - the warn-budget state is unchanged after a note;
     - a pending check adds nothing;
     - `THUMBGATE_PROPOSED_CHECKS=0` adds nothing.
   - **Forgery:**
     - a forged active record with `words` holding a newline or `[GATE:x] WARNING`, or with a `pattern` that differs from the rebuilt one, adds nothing;
     - a symlinked or FIFO store file returns within 50 ms and adds nothing;
     - a 40 KB store adds nothing.
   - **Announcement:** an `activated` event yields a `systemMessage` once, and not again after the mark advances.
   - **Protection:** `Edit` and `Write` on `<store>/proposed-checks.json` and on the events file are denied by `self-protect-config`.
8. `package.json`: add `scripts/proposed-checks.js` to `files` and the test to `test:feedback-reward`.
9. `.changeset/proposed-checks.md` (minor).

## Alternatives Considered

### Alternative A: Let additive edits to gate files through self-protect
This was the earlier design. Four adversarial rounds found new bypasses each time:

- masked later blocks;
- skipped post-list checks and a skipped canonical pass;
- new gate files that became another loader's config;
- keys that changed a gate's scope.

Rejected.

### Alternative B: Promote with a protected-file approval (`thumbgate protect`)
The run would grant itself a protected-file approval and append a gate. That is an agent granting its own protected approval, which auto mode refuses, and it brings back Alternative A. Rejected. The person can still do it by hand.

### Alternative C: A warning returned from `evaluateGates`
This was draft 1. It hid the security-scan warning and the hard-floor advisories, and changed which later hook checks ran. Rejected.

### Alternative D: Agent-written regex and message, appended in `run`
This was draft 2. Forged records could inject `[GATE:...] WARNING` lines that used up the warning budget, and carry instructions. Bounded-quantifier regexes could backtrack exponentially, outside any budget. Rejected in favour of words and a fixed note.

### Alternative E: Let proposed checks block once proven
An agent-proposed check rarely has thumbs-downs behind it, and Law 12 says new checks start soft. Rejected.

## Risks and limits

- **Forged files.** Self-protect doesn't cover everything:
  - An agent can write the store or the events file through a command that doesn't name the store directory (`cd .thumbgate && cat > proposed-checks.json`, `ln`, a script that builds the path). It can also write fake transcripts, or register a fake store in `~/.thumbgate/cache/feedback-stores.json`.
  - The worst result is an active check the person was never told about. It can only add the fixed note to calls the hook already allowed, and `npx thumbgate checks` lists it.
  - A forged events file can show the person a false announcement, or hide a real one by never adding its row. The fixed format still limits what it can say.
- **Custom store paths.** A `THUMBGATE_FEEDBACK_DIR` outside the directories `LEARNED_RULE_STORE_DIR` covers isn't self-protected. The same is true for `auto-promoted-gates.json` there.
- **Coverage.** Only Claude Code transcripts on this machine are used, and only the `gate-check` hook shows notes.
- **Hook cost.**
  - With no store file: one failed `open`.
  - With one: a read of at most 32 KB and up to 5 regex tests without catastrophic backtracking.
  - No `vm` context, audit row or stat write.
- **The note says little.** A fixed sentence plus an id is less helpful than free text. The id is chosen to carry the meaning (`proposed-add-pr-diagram`).

## Non-Functional Requirements

- The decision, gate id, existing text and warning-budget state of every hook output stay unchanged.
- The extra hook time is under 1 ms with no store, and under 5 ms with 5 active checks on a 4,000-character command.
- The run stays in the background process, makes no network calls, and spends at most 120 seconds on proposed checks.

## Accepted trade-offs

- The noise rate is measured on transcripts, which are read from the tail only.
- `lesson-checks.json` keeps its direct-edit gap until the follow-up issue lands.
- Activation runs in every self-improve mode, as lesson-to-check does, because a note isn't a gate action.

## Files

- `scripts/proposed-checks.js` (new)
- `scripts/proof-scorecard.js`
- `scripts/gate-check-core.js`
- `scripts/gates-engine.js`
- `scripts/self-improve.js`
- `bin/cli.js`
- `tests/proposed-checks.test.js` (new)
- `package.json`
- `.changeset/proposed-checks.md` (new)
- `docs/designs/2026-12-01-proposed-checks.md` (this doc)
